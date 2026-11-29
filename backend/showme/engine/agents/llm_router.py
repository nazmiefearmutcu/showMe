"""LLM Router — cheapest model that meets the reliability bar.

Provider chain (chosen per request by ``pick_model``; skip if no API key):
    Anthropic Haiku → Sonnet → Opus
    OpenAI    GPT-4o-mini → GPT-4o
Mistral is not offered: no client is implemented.

Keys come from the environment or the OS vault (``showme.secret_store``), the
same lookup ``showme.llm`` uses. Prices come from ``showme.llm.PRICING`` via
``cost_for``, so both paths price a call the same way.

Budget cap: env ``LLM_DAILY_BUDGET_USD`` when set, otherwise the daily cap saved
in Preferences (``showme.llm.daily_cap_usd``). Logs every call to
``runtime/llm_calls.jsonl``. This router keeps its own JSONL spend ledger; the
planner's ledger (``llm_costs.json``) is separate.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from showme.app_paths import runtime_path

LOG = logging.getLogger("showme.engine.agents.llm_router")

# Router model names -> the provider model ids sent on the wire. The same ids
# key ``showme.llm.PRICING``, so cost lookups agree with the planner.
ANTHROPIC_MODEL_IDS: dict[str, str] = {
    "claude-haiku": "claude-haiku-4-5-20251001",
    "claude-sonnet": "claude-sonnet-4-6",
    "claude-opus": "claude-opus-4-7",
}


def _router_budget() -> float:
    """Daily USD cap: env ``LLM_DAILY_BUDGET_USD`` wins, else the Preferences cap."""
    raw = os.environ.get("LLM_DAILY_BUDGET_USD")
    if raw is not None and raw.strip() != "":
        try:
            value = float(raw)
        except ValueError:
            value = float("nan")
        # NaN or infinity would make every spend comparison false and disable the cap.
        if math.isfinite(value) and value >= 0:
            return value
    from showme.llm import daily_cap_usd

    return daily_cap_usd()

# HNT-16: module-singleton SDK clients. Every complete() call used to
# construct a fresh AsyncAnthropic/AsyncOpenAI (a new httpx AsyncClient
# with its own socket pool) and never close it — fd accumulation over a
# long-lived sidecar. Keyed by api_key so a rotation rebuilds the client.
_ANTHROPIC_CLIENT: tuple[str, Any] | None = None
_OPENAI_CLIENT: tuple[str, Any] | None = None


async def _aclose_quietly(client: Any) -> None:
    try:
        closer = getattr(client, "close", None) or getattr(client, "aclose", None)
        if closer is not None:
            result = closer()
            if asyncio.iscoroutine(result):
                await result
    except Exception:  # noqa: BLE001 — close is best-effort
        pass


def _retire_client(entry: tuple[str, Any] | None) -> None:
    """Best-effort close of a superseded cached client (key rotation)."""
    if entry is None:
        return
    try:
        loop = asyncio.get_running_loop()
        loop.create_task(_aclose_quietly(entry[1]))
    except RuntimeError:
        pass  # no running loop — the GC reclaims the socket pool


def _get_anthropic_client(anthropic_module: Any, api_key: str | None) -> Any:
    global _ANTHROPIC_CLIENT
    if _ANTHROPIC_CLIENT is None or _ANTHROPIC_CLIENT[0] != api_key:
        new_client = anthropic_module.AsyncAnthropic(api_key=api_key)
        _retire_client(_ANTHROPIC_CLIENT)
        _ANTHROPIC_CLIENT = (api_key, new_client)
    return _ANTHROPIC_CLIENT[1]


def _get_openai_client(openai_module: Any, api_key: str | None) -> Any:
    global _OPENAI_CLIENT
    if _OPENAI_CLIENT is None or _OPENAI_CLIENT[0] != api_key:
        new_client = openai_module.AsyncOpenAI(api_key=api_key)
        _retire_client(_OPENAI_CLIENT)
        _OPENAI_CLIENT = (api_key, new_client)
    return _OPENAI_CLIENT[1]


async def aclose_clients() -> None:
    """Close the cached SDK clients — wire into app lifespan shutdown."""
    global _ANTHROPIC_CLIENT, _OPENAI_CLIENT
    for entry in (_ANTHROPIC_CLIENT, _OPENAI_CLIENT):
        if entry is not None:
            await _aclose_quietly(entry[1])
    _ANTHROPIC_CLIENT = None
    _OPENAI_CLIENT = None


def _log_path():
    return runtime_path("llm_calls.jsonl")


@dataclass
class LLMRequest:
    role: str                       # "summarize", "plan", "search", "code", ...
    system: str = ""
    user: str = ""
    max_tokens: int = 1024
    temperature: float = 0.3
    risk_critical: bool = False
    expected_complexity: str = "low"  # "low"|"med"|"high"


@dataclass
class LLMResult:
    text: str
    model: str
    tokens_in: int = 0
    tokens_out: int = 0
    cost_usd: float = 0.0
    elapsed_ms: float = 0.0
    error: str | None = None


class LLMRouter:
    """Provider abstraction with cheapest-first routing."""

    def __init__(self) -> None:
        self.daily_budget = _router_budget()
        self.spent_today = self._load_today_spend()
        self._anthropic_override: str | None = None
        self._openai_override: str | None = None

    # Keys resolve on every use: environment variable first, then the OS vault
    # entry saved from Preferences (showme.secret_store). Assigning overrides.
    @property
    def anthropic_key(self) -> str | None:
        if self._anthropic_override is not None:
            return self._anthropic_override
        from showme.secret_store import resolve_key

        return resolve_key("anthropic")[0]

    @anthropic_key.setter
    def anthropic_key(self, value: str | None) -> None:
        self._anthropic_override = value

    @property
    def openai_key(self) -> str | None:
        if self._openai_override is not None:
            return self._openai_override
        from showme.secret_store import resolve_key

        return resolve_key("openai")[0]

    @openai_key.setter
    def openai_key(self, value: str | None) -> None:
        self._openai_override = value

    def _load_today_spend(self) -> float:
        """Sum today's per-call USD cost from the JSONL ledger.

        QA-fix (LLM budget bypass): previously the bare ``except Exception:
        return 0.0`` outer + ``except Exception: continue`` per-line meant a
        single corrupt line silently zeroed-out the daily spend, defeating the
        ``LLM_DAILY_BUDGET_USD`` cap entirely. Now:

        * Per-line parse failures are logged at WARNING with the line index
          so they surface in the rotating log.
        * Any unrecoverable read failure (IOError, permission denied, …) is
          treated as **fail-closed**: we publish a defensive sentinel equal
          to the daily budget so the next ``complete()`` call short-circuits
          with ``error="budget-exceeded"`` rather than potentially burning
          unlimited tokens.
        * The ``_load_error`` attribute is set so callers and tests can
          assert the fail-closed path was taken.
        """
        self._load_error: str | None = None
        if not _log_path().exists():
            return 0.0
        today = datetime.now(timezone.utc).date().isoformat()
        total = 0.0
        try:
            text = _log_path().read_text()
        except Exception as exc:  # noqa: BLE001
            LOG.exception("LLM ledger read failed; failing closed on budget")
            self._load_error = f"ledger_read_failed: {exc.__class__.__name__}: {str(exc) or type(exc).__name__}"
            # Fail-closed: pretend we already hit the budget so no LLM call
            # goes out until an operator investigates.
            return _router_budget()
        bad_lines = 0
        for idx, line in enumerate(text.splitlines(), start=1):
            stripped = line.strip()
            if not stripped:
                continue
            try:
                entry = json.loads(stripped)
            except Exception as exc:  # noqa: BLE001
                bad_lines += 1
                LOG.warning(
                    "LLM ledger line %d unparseable, skipped: %s", idx, exc
                )
                continue
            if entry.get("date") == today:
                try:
                    total += float(entry.get("cost_usd", 0))
                except (TypeError, ValueError) as exc:
                    bad_lines += 1
                    LOG.warning(
                        "LLM ledger line %d cost_usd not numeric: %s", idx, exc
                    )
        if bad_lines:
            self._load_error = f"{bad_lines} unparseable ledger line(s)"
        return total

    def pick_model(self, req: LLMRequest) -> str:
        """Cheapest-first heuristic."""
        if req.risk_critical:
            if self.anthropic_key:
                return "claude-opus"
            if self.openai_key:
                return "gpt-4o"
        if req.expected_complexity == "high":
            if self.anthropic_key:
                return "claude-sonnet"
            if self.openai_key:
                return "gpt-4o"
        if self.anthropic_key:
            return "claude-haiku"
        if self.openai_key:
            return "gpt-4o-mini"
        return "no-llm"

    async def complete(self, req: LLMRequest) -> LLMResult:
        if self.spent_today >= self.daily_budget:
            return LLMResult(text="", model="budget-exceeded",
                             error=f"daily budget {self.daily_budget} USD exceeded")
        model = self.pick_model(req)
        if model == "no-llm":
            return LLMResult(text="", model="none", error="no LLM provider configured")
        t0 = time.monotonic()
        try:
            if model.startswith("claude"):
                text, in_t, out_t = await self._call_anthropic(model, req)
            elif model.startswith("gpt"):
                text, in_t, out_t = await self._call_openai(model, req)
            else:
                return LLMResult(text="", model=model, error="unknown model")
        except Exception as e:
            return LLMResult(text="", model=model, error=str(e),
                             elapsed_ms=(time.monotonic() - t0) * 1000)
        from showme.llm import cost_for

        if model.startswith("claude"):
            cost = cost_for("anthropic", ANTHROPIC_MODEL_IDS[model], in_t, out_t)
        else:
            cost = cost_for("openai", model, in_t, out_t)
        self.spent_today += cost
        result = LLMResult(text=text, model=model, tokens_in=in_t, tokens_out=out_t,
                            cost_usd=cost, elapsed_ms=(time.monotonic() - t0) * 1000)
        self._log(req, result)
        return result

    async def _call_anthropic(self, model: str, req: LLMRequest) -> tuple[str, int, int]:
        try:
            import anthropic  # type: ignore
        except Exception as e:
            raise RuntimeError(f"anthropic SDK missing: {str(e) or type(e).__name__}")
        model_map = ANTHROPIC_MODEL_IDS
        client = _get_anthropic_client(anthropic, self.anthropic_key)
        msg = await client.messages.create(
            model=model_map[model], max_tokens=req.max_tokens,
            system=req.system or "You are a precise financial assistant.",
            messages=[{"role": "user", "content": req.user}],
            temperature=req.temperature,
        )
        text = "".join(b.text for b in msg.content if hasattr(b, "text"))
        return text, msg.usage.input_tokens, msg.usage.output_tokens

    async def _call_openai(self, model: str, req: LLMRequest) -> tuple[str, int, int]:
        try:
            import openai  # type: ignore
        except Exception as e:
            raise RuntimeError(f"openai SDK missing: {str(e) or type(e).__name__}")
        client = _get_openai_client(openai, self.openai_key)
        r = await client.chat.completions.create(
            model=model, max_tokens=req.max_tokens, temperature=req.temperature,
            messages=[
                {"role": "system", "content": req.system or "You are a precise financial assistant."},
                {"role": "user", "content": req.user},
            ],
        )
        text = r.choices[0].message.content or ""
        return text, r.usage.prompt_tokens, r.usage.completion_tokens

    def _log(self, req: LLMRequest, res: LLMResult) -> None:
        _log_path().parent.mkdir(parents=True, exist_ok=True)
        entry = {
            "ts": datetime.now(timezone.utc).isoformat(),
            "date": datetime.now(timezone.utc).date().isoformat(),
            "role": req.role, "model": res.model,
            "tokens_in": res.tokens_in, "tokens_out": res.tokens_out,
            "cost_usd": res.cost_usd, "elapsed_ms": res.elapsed_ms,
            "error": res.error,
        }
        with _log_path().open("a") as f:
            f.write(json.dumps(entry) + "\n")
