"""LLM planner — natural language → Plan, with cost ledger.

Round 26 wires Anthropic Haiku (primary) + OpenAI GPT-4o-mini (fallback)
into the planner pipeline. The provider HTTP transport is injected so
unit tests can drive the contract without an API key.

Cost protection:
    * Per-call charges are computed from the published per-million-token
      prices and recorded in a JSON ledger under
      ``<app_home>/data/llm_costs.json`` (see ``default_ledger_path``).
    * Before each call we read the ledger; if today's tally has already
      met or exceeded the cap (default $1.00, override via
      ``SHOWME_LLM_DAILY_USD``) the call short-circuits.
    * The deterministic planner remains the safety net: any LLM error or
      cap hit triggers ``plan_for_smart`` to fall back to ``plan_for``.
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
import os
from dataclasses import dataclass, field
from functools import partial
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any
from collections.abc import Awaitable, Callable, Iterable
from urllib.parse import urlparse

from .agents.planner import Plan, plan_for
from .run_budget import note_spend, reserve_call

LOG = logging.getLogger("showme.llm")

# ── Pricing (per 1M tokens, USD) — kept local so we don't hit a network ──
PRICING: dict[str, tuple[float, float]] = {
    # provider:model → (input, output)
    "anthropic:claude-haiku-4-5": (1.00, 5.00),
    "anthropic:claude-haiku-4-5-20251001": (1.00, 5.00),
    "anthropic:claude-sonnet-4-6": (3.00, 15.00),
    "anthropic:claude-opus-4-7": (15.00, 75.00),
    "openai:gpt-4o-mini": (0.15, 0.60),
    "openai:gpt-4o": (2.50, 10.00),
}

DEFAULT_DAILY_CAP_USD = 1.00


# ── Errors ────────────────────────────────────────────────────────────────


class LlmPlannerError(RuntimeError):
    """All providers failed (or none configured)."""


class CostCapExceeded(RuntimeError):
    """Today's spend already met the cap; callers should fall back."""


# ── Cost ledger ───────────────────────────────────────────────────────────

@dataclass
class CostEntry:
    ts: str
    provider: str
    model: str
    input_tokens: int
    output_tokens: int
    usd: float
    purpose: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "ts": self.ts,
            "provider": self.provider,
            "model": self.model,
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "usd": round(self.usd, 6),
            "purpose": self.purpose,
        }


@dataclass
class CostLedger:
    path: Path
    entries: list[CostEntry] = field(default_factory=list)

    @classmethod
    def load(cls, path: Path | None = None) -> "CostLedger":
        target = path or default_ledger_path()
        source = ledger_read_source(target)
        if not source.exists():
            return cls(path=target)
        try:
            blob = json.loads(source.read_text())
            entries = [
                CostEntry(
                    ts=e.get("ts", ""),
                    provider=e.get("provider", ""),
                    model=e.get("model", ""),
                    input_tokens=int(e.get("input_tokens") or 0),
                    output_tokens=int(e.get("output_tokens") or 0),
                    usd=float(e.get("usd") or 0.0),
                    purpose=e.get("purpose") or "",
                )
                for e in blob.get("entries", [])
            ]
            return cls(path=target, entries=entries)
        except Exception as exc:  # noqa: BLE001 — corrupt ledger should not crash planner
            LOG.warning("ledger %s unreadable, starting fresh: %s", source, exc)
            return cls(path=target)

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(
            {"entries": [e.to_dict() for e in self.entries]},
            indent=2,
        ))

    def append(self, entry: CostEntry) -> None:
        self.entries.append(entry)
        # A background task run counts its own spend here (see showme.run_budget).
        note_spend(entry.usd)

    def today_spend(self) -> float:
        # ASOF-7: ts is written in UTC, so compare each entry's LOCAL calendar
        # day (the cap is a per-user daily budget) instead of a string prefix
        # against the local date, which dropped spend made after local midnight.
        today = date.today().isoformat()
        return sum(e.usd for e in self.entries if _entry_local_day(e.ts) == today)


def _entry_local_day(ts: str) -> str | None:
    """Local calendar day (ISO date) of a ledger stamp, or None if unparseable.

    Ledger stamps are UTC ISO strings; a naive stamp is read as UTC.
    """
    try:
        parsed = datetime.fromisoformat(ts)
    except (TypeError, ValueError):
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone().date().isoformat()


def default_ledger_path() -> Path:
    """The one LLM cost ledger: ``<app_home>/data/llm_costs.json`` (macOS: the historical location).

    Every LLM caller, planner and engine router alike, writes here, so there is one spend total.
    """
    from .app_paths import app_home

    return app_home() / "data" / "llm_costs.json"


def _legacy_ledger_path() -> Path:
    """Where the planner wrote its ledger before the single-ledger move (Library path on every OS)."""
    return Path.home() / "Library/Application Support/showMe/data/llm_costs.json"


def ledger_read_source(target: Path) -> Path:
    """The file to read spend from for ``target``.

    When the default ledger does not exist yet but the legacy planner ledger does, the legacy
    file is read so today's spend still counts toward the cap after the move. The first save
    writes everything to ``target``; the legacy file is never written again.
    """
    if target == default_ledger_path() and not target.exists():
        legacy = _legacy_ledger_path()
        if legacy != target and legacy.exists():
            return legacy
    return target


# Env names that set the daily cap. The first is the planner's; the second is the
# engine router's legacy name. Both feed the same ``daily_cap_usd`` so the pane and
# every LLM caller read one figure.
DAILY_CAP_ENV_NAMES = ("SHOWME_LLM_DAILY_USD", "LLM_DAILY_BUDGET_USD")


def _finite_cap(raw: str | None) -> float | None:
    """A usable cap from an env string: finite and non-negative, else None (NaN/inf would disable the cap)."""
    if raw is None or not raw.strip():
        return None
    try:
        value = float(raw)
    except ValueError:
        return None
    return value if math.isfinite(value) and value >= 0 else None


def daily_cap_usd() -> float:
    """Env cap (``SHOWME_LLM_DAILY_USD``, then legacy ``LLM_DAILY_BUDGET_USD``) wins; otherwise the cap saved in Preferences."""
    for name in DAILY_CAP_ENV_NAMES:
        value = _finite_cap(os.environ.get(name))
        if value is not None:
            return value
    from . import llm_settings

    return llm_settings.load().daily_cap_usd


def cost_for(provider: str, model: str, in_tokens: int, out_tokens: int) -> float:
    key = f"{provider}:{model}".lower()
    pricing = PRICING.get(key)
    if pricing is None:
        # Unknown model → conservative high estimate so we don't undercharge.
        pricing = (3.0, 15.0)
    in_p, out_p = pricing
    return (in_tokens / 1_000_000.0) * in_p + (out_tokens / 1_000_000.0) * out_p


def is_local_endpoint(base_url: str) -> bool:
    """True for a compatible endpoint on this machine (Ollama, LM Studio): it has no per-token price."""
    host = (urlparse(base_url or "").hostname or "").lower()
    return host in {"localhost", "127.0.0.1", "::1"} or host.endswith(".localhost")


def call_cost_usd(provider: str, model: str, base_url: str, in_tokens: int, out_tokens: int) -> float:
    """USD for one finished call. The one pricing rule every ledger writer uses (planner, router, ASK, schedules).

    A local compatible endpoint is free and is not charged against the daily cap; a remote one keeps
    the conservative ``cost_for`` figure.
    """
    if provider == "openai_compatible" and is_local_endpoint(base_url):
        return 0.0
    return cost_for(provider, model, in_tokens, out_tokens)


def ledger_estimated_spend(ledger: "CostLedger", provider: str, model: str, usd: float, purpose: str) -> float:
    """Ledger a sent call at its reserved estimate when its real usage never arrived.

    Used when the call timed out or raised after it was sent: it may have been billed, so the
    reservation stands in as the cost (an upper bound, with zero tokens recorded). Without it the
    daily cap and the task ceiling would under-count a billed call. Returns the amount ledgered.
    """
    amount = max(0.0, float(usd or 0.0))
    if amount <= 0.0:
        return 0.0
    ledger.append(CostEntry(
        ts=datetime.now(tz=timezone.utc).isoformat(),
        provider=provider,
        model=model,
        input_tokens=0,
        output_tokens=0,
        usd=amount,
        purpose=purpose,
    ))
    try:
        ledger.save()
    except OSError as exc:  # the spend is already counted in memory; a failed write is logged, never raised
        LOG.warning("cost ledger not saved after an estimated call: %s", exc)
    return amount


EST_OUTPUT_TOKENS = 1024
"""Output-token bound used to estimate a call's cost before it is sent (the reservation)."""


def estimate_call_usd(provider: str, model: str, payload_chars: int, max_output_tokens: int = EST_OUTPUT_TOKENS,
                      base_url: str = "") -> float:
    """Conservative pre-call cost: about two characters per input token, plus the full output bound.

    Real tokenisers yield fewer input tokens than characters / 2 for prose and JSON, so the
    estimate normally exceeds the billed cost; a run budget reserves this amount while a call is in flight.
    A local compatible endpoint reserves nothing, matching what ``call_cost_usd`` will charge.
    """
    in_tokens = max(0, int(payload_chars)) // 2 + 64
    return call_cost_usd(provider, model, base_url, in_tokens, max(0, int(max_output_tokens)))


# ── Provider transports (injectable) ──────────────────────────────────────

ProviderCall = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]
"""Coroutine taking the prompt envelope, returning {plan_json, in_tokens, out_tokens}."""


@dataclass
class Provider:
    name: str            # "anthropic", "openai" or "openai_compatible"
    model: str           # e.g. "claude-haiku-4-5"
    call: ProviderCall   # coroutine implementation
    # Extra instructions appended to the planner system prompt (from Preferences).
    system_suffix: str = ""
    # The output-token limit the transport sends; the run-budget reservation is priced from it.
    max_output_tokens: int = 0
    # The compatible endpoint's base URL ("" for hosted providers). A local one is priced at zero.
    base_url: str = ""


# ── Planner contract ──────────────────────────────────────────────────────

PLANNER_SCHEMA: dict[str, Any] = {
    "type": "object",
    "required": ["intent", "action", "agents", "args"],
    "properties": {
        "intent": {"type": "string"},
        "action": {"type": "string"},
        "rationale": {"type": "string"},
        "agents": {"type": "array", "items": {"type": "string"}},
        "args": {"type": "object"},
    },
}


def _system_prompt(function_codes: Iterable[str] | None) -> str:
    codes = sorted(function_codes or [])
    code_hint = ", ".join(codes[:30]) if codes else "(none)"
    return (
        "You are showMe's plan dispatcher. Translate the user's natural-"
        "language request into a JSON object that conforms to the showMe "
        "Plan schema:\n\n"
        '{"intent": str, "action": str, "rationale": str, '
        '"agents": [str], "args": {str: any}}\n\n'
        "Allowed intents: scan, portfolio_overview, function, lookup, "
        "compare, news, briefing, unknown.\n"
        "Allowed agents: search, summarizer, viz, fanout.\n"
        f"Available function codes: {code_hint}.\n\n"
        "Return ONLY the JSON object, no surrounding prose."
    )


def parse_plan_response(payload: str) -> dict[str, Any]:
    """Strip markdown code fences, parse JSON, validate required keys."""
    raw = payload.strip()
    if raw.startswith("```"):
        # Optional language tag, e.g. ```json
        first_newline = raw.find("\n")
        if first_newline != -1:
            raw = raw[first_newline + 1:]
        if raw.endswith("```"):
            raw = raw[: -3]
    raw = raw.strip()
    obj = json.loads(raw)
    if not isinstance(obj, dict):
        raise LlmPlannerError(f"plan response not an object: {type(obj).__name__}")
    for key in ("intent", "action", "agents", "args"):
        if key not in obj:
            raise LlmPlannerError(f"plan response missing key: {key}")
    if not isinstance(obj["agents"], list):
        raise LlmPlannerError("plan.agents must be a list")
    if not isinstance(obj["args"], dict):
        raise LlmPlannerError("plan.args must be an object")
    return obj


# ── High-level entry points ───────────────────────────────────────────────

async def llm_plan_for(
    query: str,
    *,
    function_codes: Iterable[str] | None = None,
    providers: list[Provider] | None = None,
    ledger: CostLedger | None = None,
    purpose: str = "planner",
) -> tuple[Plan, CostEntry]:
    """Run the LLM planner; raise on failure (caller falls back)."""
    text = (query or "").strip()
    if not text:
        raise LlmPlannerError("empty query")
    ledger = ledger or CostLedger.load()
    cap = daily_cap_usd()
    spent = ledger.today_spend()
    if spent >= cap:
        raise CostCapExceeded(f"daily cap exhausted: {spent:.4f} ≥ {cap:.2f}")
    if not providers:
        raise LlmPlannerError("no providers configured")
    last_err: Exception | None = None
    for prov in providers:
        try:
            envelope = {
                "system": _system_prompt(function_codes)
                + (f"\n\nAdditional instructions from the user:\n{prov.system_suffix}" if prov.system_suffix else ""),
                "user": text,
                "model": prov.model,
            }
            est = estimate_call_usd(prov.name, prov.model, len(json.dumps(envelope, ensure_ascii=False)),
                                    prov.max_output_tokens or EST_OUTPUT_TOKENS, base_url=prov.base_url)
            with reserve_call(est):
                try:
                    res = await prov.call(envelope)
                except (Exception, asyncio.CancelledError):
                    # The call may have been billed before it failed: ledger the reservation as its cost.
                    ledger_estimated_spend(ledger, prov.name, prov.model, est, purpose)
                    raise
            # Ledger the billed usage before the reply is parsed: a reply that does not parse is still paid for.
            in_tokens = int(res.get("input_tokens") or 0)
            out_tokens = int(res.get("output_tokens") or 0)
            usd = call_cost_usd(prov.name, prov.model, prov.base_url, in_tokens, out_tokens)
            entry = CostEntry(
                ts=datetime.now(tz=timezone.utc).isoformat(),
                provider=prov.name,
                model=prov.model,
                input_tokens=in_tokens,
                output_tokens=out_tokens,
                usd=usd,
                purpose=purpose,
            )
            ledger.append(entry)
            try:
                ledger.save()
            except OSError as exc:  # a failed write must not make the planner fall through to another paid provider
                LOG.warning("cost ledger not saved: %s", exc)
            plan_dict = parse_plan_response(res["plan_json"])
            return Plan(
                intent=str(plan_dict["intent"]),
                action=str(plan_dict["action"]),
                rationale=str(plan_dict.get("rationale", "")),
                args=dict(plan_dict["args"]),
                agents=list(plan_dict["agents"]),
            ), entry
        except Exception as exc:  # noqa: BLE001
            LOG.warning("provider %s failed: %s", prov.name, exc)
            last_err = exc
            continue
    raise LlmPlannerError(f"all providers failed: {last_err}")


async def plan_for_smart(
    query: str,
    *,
    function_codes: Iterable[str] | None = None,
    providers: list[Provider] | None = None,
    ledger: CostLedger | None = None,
) -> tuple[Plan, CostEntry | None]:
    """Try LLM, fall back to deterministic planner on any error/cap hit.

    Returns ``(plan, entry)`` where ``entry`` is the CostEntry recorded by the
    provider that actually succeeded (carrying the REAL provider/model/usd), or
    ``None`` on the deterministic / fallback path. Threading the entry up lets
    callers report honest provenance without re-deriving it from a ledger delta.
    """
    if providers:
        try:
            plan, entry = await llm_plan_for(
                query,
                function_codes=function_codes,
                providers=providers,
                ledger=ledger,
            )
            return plan, entry
        except (LlmPlannerError, CostCapExceeded) as exc:
            LOG.info("LLM planner skipped (%s); using deterministic fallback", exc)
        except Exception as exc:  # noqa: BLE001 — never let LLM faults break /api/ask
            LOG.warning("LLM planner crashed (%s); falling back", exc)
    return plan_for(query, function_codes=set(function_codes or [])), None


# ── Provider builders (real network) ─────────────────────────────────────

_ANTHROPIC_URL = "https://api.anthropic.com/v1/messages"
_OPENAI_URL = "https://api.openai.com/v1/chat/completions"


def _env_or_vault(provider: str) -> str | None:
    from . import secret_store

    key, _source = secret_store.resolve_key(provider)
    return key


@dataclass(frozen=True)
class ProviderChoice:
    """One usable provider in the single list the planner and the engine router both read.

    ``explicit`` means the user named a model (Preferences, or an env override), so every
    routing tier uses that model. Otherwise the router keeps its built-in cheap/strong tiers.
    """

    name: str  # anthropic | openai | openai_compatible
    model: str
    key: str | None = None
    base_url: str = ""
    active: bool = False  # the provider chosen in Preferences
    explicit: bool = False


def provider_choices(
    settings: Any = None, key_for: Callable[[str], str | None] | None = None
) -> list[ProviderChoice]:
    """The one ordered provider list: the Preferences choice first, then the other keyed providers.

    Keys come from ``key_for`` (the engine router passes its own resolver) or the env/OS vault.
    ``openai_compatible`` is listed only when it is the chosen provider with a base URL and
    model; it needs no key (Ollama, LM Studio). An empty list means no provider is usable.
    """
    from . import llm_settings

    current = settings or llm_settings.load()
    lookup = key_for or _env_or_vault
    out: list[ProviderChoice] = []
    if current.provider == "openai_compatible":
        if current.base_url and current.model:
            out.append(
                ProviderChoice(
                    name="openai_compatible",
                    model=current.model,
                    key=lookup("openai_compatible") or "",
                    base_url=current.base_url.rstrip("/"),
                    active=True,
                    explicit=True,
                )
            )
    order = [current.provider] + [p for p in ("anthropic", "openai") if p != current.provider]
    for name in order:
        if name == "openai_compatible":
            continue
        key = lookup(name)
        if not key:
            continue
        env_name = "SHOWME_LLM_HAIKU_MODEL" if name == "anthropic" else "SHOWME_LLM_OPENAI_MODEL"
        env_model = os.environ.get(env_name)
        active = current.provider == name
        model = env_model or (current.model if active else llm_settings.DEFAULT_MODELS[name])
        explicit = bool(env_model) or (active and model != llm_settings.DEFAULT_MODELS[name])
        out.append(ProviderChoice(name=name, model=model, key=key, active=active, explicit=explicit))
    return out


def build_default_providers() -> list[Provider]:
    """Planner providers, built from ``provider_choices`` (the same list the engine router uses).

    Keys: the environment variable (``ANTHROPIC_API_KEY`` / ``OPENAI_API_KEY``)
    wins, then the key saved from Preferences (``secret_store``).

    Order: the provider chosen in Preferences comes first, the others follow
    as fallbacks. ``openai_compatible`` is included only with a base URL and
    needs no key (Ollama, LM Studio). Returns an empty list when nothing is
    usable, and the planner falls back to the deterministic path.
    """
    from . import llm_settings

    settings = llm_settings.load()
    system_suffix = settings.system_prompt.strip()
    out: list[Provider] = []
    for choice in provider_choices(settings):
        if choice.name == "anthropic":
            prov = Provider(
                name="anthropic",
                model=choice.model,
                call=partial(_anthropic_call, api_key=choice.key, temperature=settings.temperature,
                             max_tokens=settings.max_tokens),
                system_suffix=system_suffix,
                max_output_tokens=settings.max_tokens,
            )
        elif choice.name == "openai":
            prov = Provider(
                name="openai",
                model=choice.model,
                call=partial(_openai_call, api_key=choice.key, base_url=_OPENAI_URL, json_mode=True,
                             temperature=settings.temperature, max_tokens=settings.max_tokens),
                system_suffix=system_suffix,
                max_output_tokens=settings.max_tokens,
            )
        else:
            prov = Provider(
                name="openai_compatible",
                model=choice.model,
                call=partial(_openai_call, api_key=choice.key or "", base_url=f"{choice.base_url}/chat/completions",
                             json_mode=False, temperature=settings.temperature, max_tokens=settings.max_tokens),
                system_suffix=system_suffix,
                max_output_tokens=settings.max_tokens,
                base_url=choice.base_url,
            )
        out.append(prov)
    return out


async def _anthropic_call(
    envelope: dict[str, Any],
    *,
    api_key: str | None = None,
    temperature: float = 0.0,
    max_tokens: int = 512,
) -> dict[str, Any]:
    """Anthropic Messages API. Imports kept lazy so tests don't need httpx."""
    import httpx  # type: ignore
    key = api_key or os.environ.get("ANTHROPIC_API_KEY", "")
    if not key:
        raise LlmPlannerError("ANTHROPIC_API_KEY missing")
    headers = {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
    }
    body = {
        "model": envelope["model"],
        "max_tokens": max_tokens,
        "temperature": temperature,
        "system": envelope["system"],
        "messages": [{"role": "user", "content": envelope["user"]}],
    }
    async with httpx.AsyncClient(timeout=30) as client:
        res = await client.post(_ANTHROPIC_URL, headers=headers, json=body)
        res.raise_for_status()
        data = res.json()
    text = "".join(p.get("text", "") for p in data.get("content", []))
    usage = data.get("usage", {}) or {}
    return {
        "plan_json": text,
        "input_tokens": int(usage.get("input_tokens") or 0),
        "output_tokens": int(usage.get("output_tokens") or 0),
    }


async def _openai_call(
    envelope: dict[str, Any],
    *,
    api_key: str | None = None,
    base_url: str = _OPENAI_URL,
    json_mode: bool = True,
    temperature: float = 0.0,
    max_tokens: int = 512,
) -> dict[str, Any]:
    """OpenAI chat-completions wire format; also used for OpenAI-compatible servers."""
    import httpx  # type: ignore
    key = api_key if api_key is not None else os.environ.get("OPENAI_API_KEY", "")
    headers = {"content-type": "application/json"}
    if key:
        headers["authorization"] = f"Bearer {key}"
    elif base_url == _OPENAI_URL:
        raise LlmPlannerError("OPENAI_API_KEY missing")
    body: dict[str, Any] = {
        "model": envelope["model"],
        "messages": [
            {"role": "system", "content": envelope["system"]},
            {"role": "user", "content": envelope["user"]},
        ],
        "temperature": temperature,
        # api.openai.com rejects max_tokens for newer models; compatible servers keep it.
        ("max_completion_tokens" if base_url == _OPENAI_URL else "max_tokens"): max_tokens,
    }
    if json_mode:
        body["response_format"] = {"type": "json_object"}
    async with httpx.AsyncClient(timeout=30) as client:
        res = await client.post(base_url, headers=headers, json=body)
        res.raise_for_status()
        data = res.json()
    text = data["choices"][0]["message"]["content"]
    usage = data.get("usage", {}) or {}
    return {
        "plan_json": text,
        "input_tokens": int(usage.get("prompt_tokens") or 0),
        "output_tokens": int(usage.get("completion_tokens") or 0),
    }


# ── Time-helper exposed for unit tests / orchestrator instrumentation ──

def now_iso() -> str:
    return datetime.now(tz=timezone.utc).isoformat()


__all__ = [
    "CostCapExceeded",
    "CostEntry",
    "CostLedger",
    "DEFAULT_DAILY_CAP_USD",
    "LlmPlannerError",
    "PRICING",
    "Provider",
    "ProviderCall",
    "build_default_providers",
    "cost_for",
    "daily_cap_usd",
    "default_ledger_path",
    "llm_plan_for",
    "now_iso",
    "parse_plan_response",
    "plan_for_smart",
]
