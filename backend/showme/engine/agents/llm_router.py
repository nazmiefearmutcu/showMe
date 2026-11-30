"""LLM Router — cheapest model that meets the reliability bar.

Provider list: the same one the planner uses, ``showme.llm.provider_choices``
(the Preferences provider first, then the other keyed providers). Each routing
tier maps onto that provider:
    Anthropic Haiku -> Sonnet -> Opus (by complexity)
    OpenAI    GPT-4o-mini -> GPT-4o (by complexity)
    openai_compatible (Ollama, LM Studio) with its saved model
When the user named a model in Preferences, every tier uses that model.
Mistral is not offered: no client is implemented.

Keys come from the environment or the OS vault (``showme.secret_store``), the
same lookup ``showme.llm`` uses. Prices come from ``showme.llm.PRICING`` via
``cost_for``, so both paths price a call the same way.

Budget cap and spend: both come from the one LLM cost ledger and cap in
``showme.llm`` (``CostLedger`` / ``llm_costs.json`` and ``daily_cap_usd``), the
same figures the Preferences pane shows. Each successful call is appended to that
ledger. The legacy ``runtime/llm_calls.jsonl`` is read only, to count spend
recorded before the merge, and is never written to again.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import Awaitable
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
# Routing token for the OpenAI-compatible endpoint (its model comes from Preferences).
COMPATIBLE_TOKEN = "openai_compatible"


def _is_local_endpoint(base_url: str) -> bool:
    from showme.llm import is_local_endpoint

    return is_local_endpoint(base_url)


def _call_cost(provider: str, wire: str, base_url: str, in_tokens: int, out_tokens: int) -> float:
    """USD for one call, priced by the shared rule ``showme.llm.call_cost_usd`` (the planner and every
    other ledger writer use it too). A compatible endpoint on this machine is free; a remote one keeps
    the conservative estimate."""
    from showme.llm import call_cost_usd

    return call_cost_usd(provider, wire, base_url, in_tokens, out_tokens)


def _ledger_failed_call(provider: str, wire: str, base_url: str, est: float) -> None:
    """A call that was sent and then failed may still have been billed: ledger its reserved estimate.

    Best effort: a failed ledger write is logged and never masks the call's own error.
    """
    from showme import llm

    if est <= 0 or provider == "openai_compatible" and llm.is_local_endpoint(base_url):
        return
    try:
        ledger = llm.CostLedger.load(llm.default_ledger_path())
        llm.ledger_estimated_spend(ledger, provider, wire, est, "engine_router")
    except Exception:  # noqa: BLE001 - bookkeeping must not replace the call's error
        LOG.warning("LLM router: could not ledger a failed call's estimate", exc_info=True)


def _router_budget() -> float:
    """Daily USD cap: the same figure the planner and Preferences use (``showme.llm.daily_cap_usd``)."""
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


def _get_openai_client(openai_module: Any, api_key: str | None, base_url: str | None = None) -> Any:
    global _OPENAI_CLIENT
    identity = (api_key, base_url or "")
    if _OPENAI_CLIENT is None or _OPENAI_CLIENT[0] != identity:
        kwargs: dict[str, Any] = {"api_key": api_key}
        if base_url:
            kwargs["base_url"] = base_url
        new_client = openai_module.AsyncOpenAI(**kwargs)
        _retire_client(_OPENAI_CLIENT)
        _OPENAI_CLIENT = (identity, new_client)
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
    """Legacy router log. Read during migration only; new spend goes to the shared ledger."""
    return runtime_path("llm_calls.jsonl")


def _shared_ledger_today_spend() -> float | None:
    """Today's USD in the shared ``llm_costs.json`` ledger (the planner's and the router's).

    Returns None when the file exists but cannot be parsed: the caller fails closed.
    ``CostLedger.load`` alone would treat such a file as empty and the next save would overwrite it.
    """
    from showme import llm

    path = llm.default_ledger_path()
    source = llm.ledger_read_source(path)  # legacy planner ledger until the first save moves it
    if not source.exists():
        return 0.0
    try:
        json.loads(source.read_text())
    except Exception:  # noqa: BLE001 - corrupt or unreadable: fail closed
        LOG.exception("shared LLM ledger %s unreadable", source)
        return None
    return llm.CostLedger.load(path).today_spend()


def _with_shared_ledger(legacy_total: float, router: LLMRouter) -> float:
    """Today's total: migration rows from the legacy log plus the shared ledger. Fails closed on a corrupt ledger."""
    shared = _shared_ledger_today_spend()
    if shared is None:
        router._load_error = "shared_ledger_unreadable: llm_costs.json could not be parsed"
        return router.daily_budget
    return legacy_total + shared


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


@dataclass
class LLMToolCall:
    id: str
    name: str
    arguments: dict[str, Any]


@dataclass
class LLMToolResult:
    text: str
    model: str
    tool_calls: list[LLMToolCall]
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
            return _with_shared_ledger(0.0, self)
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
        # Today's spend recorded in the shared ledger counts too: one total for the cap.
        return _with_shared_ledger(total, self)

    @staticmethod
    async def _sent_or_ledgered(provider: str, wire: str, base_url: str, est: float, call: Awaitable[Any]) -> Any:
        """Await one provider call. If it fails after it was sent, its reserved estimate is ledgered as the cost."""
        try:
            return await call
        except (Exception, asyncio.CancelledError):
            _ledger_failed_call(provider, wire, base_url, est)
            raise

    def _choices(self) -> list[Any]:
        """The shared provider list (``showme.llm.provider_choices``) with this router's key overrides."""
        from showme import llm

        def key_for(name: str) -> str | None:
            if name == "anthropic":
                return self.anthropic_key
            if name == "openai":
                return self.openai_key
            return llm._env_or_vault(name)

        return llm.provider_choices(key_for=key_for)

    def _choice_named(self, name: str) -> Any | None:
        return next((choice for choice in self._choices() if choice.name == name), None)

    @staticmethod
    def _token_for(choice: Any, req: LLMRequest) -> str:
        """Routing tier for one provider: cheapest by default, stronger for risky or complex requests."""
        if choice.name == "anthropic":
            if req.risk_critical:
                return "claude-opus"
            if req.expected_complexity == "high":
                return "claude-sonnet"
            return "claude-haiku"
        if choice.name == "openai":
            strong = req.risk_critical or req.expected_complexity == "high"
            return "gpt-4o" if strong else "gpt-4o-mini"
        return COMPATIBLE_TOKEN

    def _wire_model(self, token: str) -> tuple[str, str, str]:
        """(provider, model id sent on the wire, base URL) for a routing token.

        A model the user named in Preferences (or via env) is used for every tier; otherwise the
        tier's built-in model id is used.
        """
        if token == COMPATIBLE_TOKEN:
            choice = self._choice_named("openai_compatible")
            if choice is None:
                return "openai_compatible", "", ""
            return "openai_compatible", choice.model, choice.base_url
        provider = "anthropic" if token.startswith("claude") else "openai"
        choice = self._choice_named(provider)
        if choice is not None and choice.explicit:
            return provider, choice.model, ""
        if provider == "anthropic":
            return provider, ANTHROPIC_MODEL_IDS[token], ""
        return provider, token, ""

    def _openai_target(self, token: str) -> tuple[str, str | None, str | None]:
        """(wire model, base URL or None, API key) for an OpenAI or compatible-endpoint call."""
        provider, wire, base_url = self._wire_model(token)
        if provider == "openai_compatible":
            choice = self._choice_named("openai_compatible")
            return wire, base_url, (choice.key if choice else None) or ""
        return wire, None, self.openai_key

    def pick_model(self, req: LLMRequest) -> str:
        """Routing token for the first usable provider in the shared list (``no-llm`` when none)."""
        choices = self._choices()
        if not choices:
            return "no-llm"
        return self._token_for(choices[0], req)

    async def complete(self, req: LLMRequest) -> LLMResult:
        if self.spent_today >= self.daily_budget:
            return LLMResult(text="", model="budget-exceeded",
                             error=f"daily budget {self.daily_budget} USD exceeded")
        model = self.pick_model(req)
        if model == "no-llm":
            return LLMResult(text="", model="none", error="no LLM provider configured")
        t0 = time.monotonic()
        provider, wire, base_url = self._wire_model(model)
        try:
            from showme.llm import estimate_call_usd
            from showme.run_budget import reserve_call

            est = estimate_call_usd(
                provider, wire, len(req.system or "") + len(req.user or ""), req.max_tokens, base_url=base_url)
            if model.startswith("claude"):
                with reserve_call(est):
                    text, in_t, out_t = await self._sent_or_ledgered(
                        provider, wire, base_url, est, self._call_anthropic(model, req))
            elif model.startswith("gpt") or model == COMPATIBLE_TOKEN:
                with reserve_call(est):
                    text, in_t, out_t = await self._sent_or_ledgered(
                        provider, wire, base_url, est, self._call_openai(model, req))
            else:
                return LLMResult(text="", model=model, error="unknown model")
        except Exception as e:
            return LLMResult(text="", model=model, error=str(e),
                             elapsed_ms=(time.monotonic() - t0) * 1000)

        cost = _call_cost(provider, wire, base_url, in_t, out_t)
        self.spent_today += cost
        result = LLMResult(text=text, model=model, tokens_in=in_t, tokens_out=out_t,
                            cost_usd=cost, elapsed_ms=(time.monotonic() - t0) * 1000)
        self._log(req, result)
        return result

    async def complete_tools(self, req: LLMRequest, tools: list[dict[str, Any]]) -> LLMToolResult:
        """One model turn offering ``tools`` (neutral ``{name, description, input_schema}``).

        Same budget gate, routing and spend ledger as ``complete``. The model may
        answer with text, with tool calls, or both; the caller decides what a tool
        call means. Tool arguments are returned as parsed dicts; a call whose
        arguments are not a JSON object is dropped rather than guessed at.
        """
        if self.spent_today >= self.daily_budget:
            return LLMToolResult(text="", model="budget-exceeded", tool_calls=[],
                                 error=f"daily budget {self.daily_budget} USD exceeded")
        model = self.pick_model(req)
        if model == "no-llm":
            return LLMToolResult(text="", model="none", tool_calls=[], error="no LLM provider configured")
        t0 = time.monotonic()
        provider, wire, base_url = self._wire_model(model)
        try:
            from showme.llm import estimate_call_usd
            from showme.run_budget import reserve_call

            est = estimate_call_usd(
                provider, wire, len(req.system or "") + len(req.user or "") + len(str(tools)), req.max_tokens,
                base_url=base_url)
            if model.startswith("claude"):
                with reserve_call(est):
                    text, calls, in_t, out_t = await self._sent_or_ledgered(
                        provider, wire, base_url, est, self._call_anthropic_tools(model, req, tools))
            elif model.startswith("gpt") or model == COMPATIBLE_TOKEN:
                with reserve_call(est):
                    text, calls, in_t, out_t = await self._sent_or_ledgered(
                        provider, wire, base_url, est, self._call_openai_tools(model, req, tools))
            else:
                return LLMToolResult(text="", model=model, tool_calls=[], error="unknown model")
        except Exception as e:
            return LLMToolResult(text="", model=model, tool_calls=[], error=str(e) or type(e).__name__,
                                 elapsed_ms=(time.monotonic() - t0) * 1000)

        cost = _call_cost(provider, wire, base_url, in_t, out_t)
        self.spent_today += cost
        result = LLMToolResult(text=text, model=model, tool_calls=calls, tokens_in=in_t, tokens_out=out_t,
                               cost_usd=cost, elapsed_ms=(time.monotonic() - t0) * 1000)
        self._log(req, LLMResult(text=text, model=model, tokens_in=in_t, tokens_out=out_t, cost_usd=cost,
                                 elapsed_ms=result.elapsed_ms))
        return result

    async def _call_anthropic_tools(
        self, model: str, req: LLMRequest, tools: list[dict[str, Any]]
    ) -> tuple[str, list[LLMToolCall], int, int]:
        try:
            import anthropic  # type: ignore
        except Exception as e:
            raise RuntimeError(f"anthropic SDK missing: {str(e) or type(e).__name__}")
        from showme.mcp.provider_tools import to_anthropic

        client = _get_anthropic_client(anthropic, self.anthropic_key)
        msg = await client.messages.create(
            model=self._wire_model(model)[1], max_tokens=req.max_tokens,
            system=req.system or "You are a precise financial assistant.",
            messages=[{"role": "user", "content": req.user}],
            tools=[to_anthropic(t) for t in tools],
            temperature=req.temperature,
        )
        text = "".join(b.text for b in msg.content if getattr(b, "type", "") == "text")
        calls: list[LLMToolCall] = []
        for block in msg.content:
            if getattr(block, "type", "") != "tool_use":
                continue
            args = block.input if isinstance(block.input, dict) else None
            if args is not None:
                calls.append(LLMToolCall(id=str(block.id), name=str(block.name), arguments=args))
        return text, calls, msg.usage.input_tokens, msg.usage.output_tokens

    async def _call_openai_tools(
        self, model: str, req: LLMRequest, tools: list[dict[str, Any]]
    ) -> tuple[str, list[LLMToolCall], int, int]:
        try:
            import openai  # type: ignore
        except Exception as e:
            raise RuntimeError(f"openai SDK missing: {str(e) or type(e).__name__}")
        from showme.mcp.provider_tools import to_openai

        wire, base_url, key = self._openai_target(model)
        client = _get_openai_client(openai, key, base_url)
        r = await client.chat.completions.create(
            model=wire, max_tokens=req.max_tokens, temperature=req.temperature,
            tools=[to_openai(t) for t in tools],
            messages=[
                {"role": "system", "content": req.system or "You are a precise financial assistant."},
                {"role": "user", "content": req.user},
            ],
        )
        message = r.choices[0].message
        calls: list[LLMToolCall] = []
        for call in message.tool_calls or []:
            try:
                args = json.loads(call.function.arguments or "{}")
            except (TypeError, ValueError):
                continue
            if isinstance(args, dict):
                calls.append(LLMToolCall(id=str(call.id), name=str(call.function.name), arguments=args))
        return message.content or "", calls, r.usage.prompt_tokens, r.usage.completion_tokens

    async def _call_anthropic(self, model: str, req: LLMRequest) -> tuple[str, int, int]:
        try:
            import anthropic  # type: ignore
        except Exception as e:
            raise RuntimeError(f"anthropic SDK missing: {str(e) or type(e).__name__}")
        client = _get_anthropic_client(anthropic, self.anthropic_key)
        msg = await client.messages.create(
            model=self._wire_model(model)[1], max_tokens=req.max_tokens,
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
        wire, base_url, key = self._openai_target(model)
        client = _get_openai_client(openai, key, base_url)
        r = await client.chat.completions.create(
            model=wire, max_tokens=req.max_tokens, temperature=req.temperature,
            messages=[
                {"role": "system", "content": req.system or "You are a precise financial assistant."},
                {"role": "user", "content": req.user},
            ],
        )
        text = r.choices[0].message.content or ""
        return text, r.usage.prompt_tokens, r.usage.completion_tokens

    def _log(self, req: LLMRequest, res: LLMResult) -> None:
        """Record a successful call in the shared cost ledger (the one the Preferences pane reads)."""
        from showme import llm

        if res.cost_usd <= 0 and res.tokens_in == 0 and res.tokens_out == 0:
            return
        provider, model_id, _ = self._wire_model(res.model)
        try:
            ledger = llm.CostLedger.load(llm.default_ledger_path())
            ledger.append(llm.CostEntry(
                ts=datetime.now(timezone.utc).isoformat(),
                provider=provider,
                model=model_id,
                input_tokens=res.tokens_in,
                output_tokens=res.tokens_out,
                usd=res.cost_usd,
                purpose=f"router:{req.role}",
            ))
            ledger.save()
        except OSError as exc:  # the answer still stands; the spend is counted in memory this process
            LOG.warning("shared LLM ledger not saved: %s", exc)
