"""Prompt optimiser: a checklist without a key, an LLM rewrite with one.

``checklist`` is deterministic and always available. It reports what the
draft already says (a ticker, a time range, an output format, a direct
question) and what is missing, so the user can fix it by hand.

``optimize_with_llm`` asks the configured provider for a clearer rewrite. It
goes through the same daily cost cap and ledger as the planner. It never
sends the rewrite as a query: the caller shows it beside the original and the
user accepts or keeps the original.
"""
from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

_log = logging.getLogger(__name__)

MAX_DRAFT_CHARS = 2_000
MAX_REWRITE_CHARS = 1_000

_TICKER = re.compile(r"(?:\$[A-Za-z]{1,6}\b|\b[A-Z]{2,5}(?:[./-][A-Z]{1,3})?\b)")
_NOT_TICKERS = {
    "I", "A", "AN", "AND", "OR", "THE", "FOR", "WITH", "VS", "OF", "TO", "IN", "ON",
    "US", "USA", "EU", "UK", "CSV", "PDF", "JSON", "API", "LLM", "ETF", "IPO", "YTD",
    "TLDR", "AI", "OK", "NOT", "IS", "IT", "ME", "MY", "DES", "FA", "GP", "PORT", "SCAN",
    "WHAT", "WHY", "HOW", "WHEN", "WHERE", "WHICH", "WHO", "SHOW", "GIVE", "LIST", "ALL",
    "NEW", "TOP", "BUY", "SELL", "PLEASE", "ABOUT", "FROM", "BY", "AT", "AS", "BE", "DO",
    "ARE", "CAN", "WILL", "LAST", "PAST", "TIME", "RANGE", "TABLE", "CHART", "GDP", "CPI",
}
_TIME_RANGE = re.compile(
    r"\b(today|yesterday|this (week|month|quarter|year)|"
    r"last (\d+\s*)?(day|week|month|quarter|year)s?|ytd|since\b|"
    r"\d+\s*(d|day|days|w|week|weeks|m|mo|month|months|y|yr|year|years)\b|"
    r"q[1-4]\b|1d|5d|1m|3m|6m|1y|5y|max|past (\d+\s*)?(day|week|month|quarter|year)s?|"
    r"between\b|from \d{4}|\b(19|20)\d{2}\b)",
    re.IGNORECASE,
)
_FORMAT = re.compile(
    r"\b(table|bullet|bullets|list|chart|graph|csv|json|markdown|short|brief|one[- ]line|"
    r"summary|summarise|summarize|words|sentences|steps|compare)\b",
    re.IGNORECASE,
)
_QUESTION_START = re.compile(
    r"^\s*(what|which|how|why|when|where|who|show|compare|find|list|explain|summari[sz]e|"
    r"give|get|plot|rank|calculate|estimate|does|is|are|can)\b",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class ChecklistItem:
    id: str
    label: str
    ok: bool
    hint: str

    def to_dict(self) -> dict[str, Any]:
        return {"id": self.id, "label": self.label, "ok": self.ok, "hint": self.hint}


@dataclass(frozen=True)
class OptimizeResult:
    method: str  # "deterministic" or "llm"
    optimized: str | None
    checklist: list[ChecklistItem] = field(default_factory=list)
    reason: str | None = None
    cost_usd: float = 0.0

    def to_dict(self) -> dict[str, Any]:
        return {
            "method": self.method,
            "optimized": self.optimized,
            "checklist": [c.to_dict() for c in self.checklist],
            "reason": self.reason,
            "cost_usd": round(self.cost_usd, 6),
        }


def _has_ticker(text: str) -> bool:
    for match in _TICKER.finditer(text):
        token = match.group(0).lstrip("$")
        if token.upper() not in _NOT_TICKERS:
            return True
    return False


def checklist(draft: str) -> list[ChecklistItem]:
    """Deterministic review of a draft question. Never calls a model."""
    text = (draft or "").strip()
    has_question = text.endswith("?") or bool(_QUESTION_START.search(text))
    return [
        ChecklistItem(
            id="symbol",
            label="Names a symbol or ticker",
            ok=_has_ticker(text),
            hint="Add the ticker, for example AAPL or $MSFT, so the lookup is exact.",
        ),
        ChecklistItem(
            id="time_range",
            label="States a time range",
            ok=bool(_TIME_RANGE.search(text)),
            hint="Add a period such as 1y, last quarter or since 2024.",
        ),
        ChecklistItem(
            id="output",
            label="Says what output to return",
            ok=bool(_FORMAT.search(text)),
            hint="Add the shape you want: a short summary, a table or a comparison.",
        ),
        ChecklistItem(
            id="question",
            label="Is a clear question or command",
            ok=has_question and len(text) >= 8,
            hint="Start with the action, for example Compare or What drove.",
        ),
    ]


REWRITE_SYSTEM_PROMPT = (
    "You rewrite a user's draft question for a financial data assistant. "
    "Keep every ticker, number, date and currency exactly as written. "
    "Make the question specific. If the draft has no time range or output shape, "
    "add a sensible one in brackets, marked as a suggestion. "
    "Never add investment advice, never add a recommendation and never invent data. "
    "Return only the rewritten question, on one line, with no preface."
)


def _clean_rewrite(raw: str, draft: str) -> str | None:
    lines = [line for line in (raw or "").strip().splitlines() if line.strip()]
    if not lines:
        return None
    text = lines[0].strip().strip('"').strip()[:MAX_REWRITE_CHARS]
    if len(text) < 4 or text.lower() == draft.strip().lower():
        return None
    return text


async def optimize_with_llm(
    draft: str,
    *,
    providers: Iterable[Any],
    ledger: Any,
    cap_usd: float,
) -> tuple[str, float]:
    """Ask the first working provider for a rewrite. Raises when none succeeds.

    ``providers`` are ``showme.llm.Provider`` objects; each ``call`` takes an
    envelope and returns ``{"plan_json": text, "input_tokens", "output_tokens"}``.
    The cap is checked before the call and the cost is recorded in the ledger.
    """
    from showme.llm import call_cost_usd

    spent = ledger.today_spend()
    if spent >= cap_usd:
        raise RuntimeError(f"daily cap exhausted: {spent:.4f} of {cap_usd:.2f}")
    last_error: Exception | None = None
    for prov in providers:
        # Only the provider call and the rewrite check decide whether to fall
        # through to the next provider. A failed ledger write must never make
        # us call another paid provider for the same answer.
        # A call that was sent and then raised may still have been billed: its
        # reserved estimate is ledgered before the next provider is tried.
        try:
            res = await prov.call(
                {"system": REWRITE_SYSTEM_PROMPT, "user": draft, "model": prov.model}
            )
        except (Exception, asyncio.CancelledError) as exc:  # noqa: BLE001 - try the next provider
            _ledger_sent_call(ledger, prov, draft)
            if isinstance(exc, asyncio.CancelledError):
                raise
            last_error = exc
            continue
        # A billed reply is recorded before the rewrite is checked, so an unusable
        # paid reply still counts. A bookkeeping error never triggers another paid call.
        in_tokens = _as_tokens(res.get("input_tokens"))
        out_tokens = _as_tokens(res.get("output_tokens"))
        usd = call_cost_usd(prov.name, prov.model, getattr(prov, "base_url", ""), in_tokens, out_tokens)
        _record_spend(ledger, prov, in_tokens, out_tokens, usd)
        rewrite = _clean_rewrite(str(res.get("plan_json") or ""), draft)
        if rewrite is None:
            last_error = RuntimeError("the model returned no usable rewrite")
            continue
        return rewrite, usd
    if last_error is not None:
        raise RuntimeError(f"no provider produced a rewrite: {last_error}")
    raise RuntimeError("no provider configured")


def _ledger_sent_call(ledger: Any, prov: Any, draft: str) -> None:
    """A rewrite call that was sent and then raised: ledger its reserved estimate (zero for a local endpoint)."""
    from showme.llm import EST_OUTPUT_TOKENS, estimate_call_usd, ledger_estimated_spend

    try:
        est = estimate_call_usd(
            prov.name, prov.model, len(REWRITE_SYSTEM_PROMPT) + len(draft),
            getattr(prov, "max_output_tokens", 0) or EST_OUTPUT_TOKENS,
            base_url=getattr(prov, "base_url", ""))
        ledger_estimated_spend(ledger, prov.name, prov.model, est, "prompt_optimizer")
    except Exception:  # noqa: BLE001 - bookkeeping must not replace the provider's own failure
        _log.warning("prompt optimizer: could not ledger a failed call's estimate", exc_info=True)


def _as_tokens(value: Any) -> int:
    """Token count from a provider reply. Malformed values count as 0 and are logged, never raised."""
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError):
        _log.warning("prompt optimizer: provider returned a non-numeric token count: %r", value)
        return 0


def _record_spend(ledger: Any, prov: Any, in_tokens: int, out_tokens: int, usd: float) -> None:
    """Write the call to the cost ledger. A failure is logged, never raised."""
    from showme.llm import CostEntry

    try:
        ledger.append(
            CostEntry(
                ts=datetime.now(tz=timezone.utc).isoformat(),
                provider=prov.name,
                model=prov.model,
                input_tokens=in_tokens,
                output_tokens=out_tokens,
                usd=usd,
                purpose="prompt_optimizer",
            )
        )
        ledger.save()
    except Exception:  # noqa: BLE001 - the rewrite is already paid for; keep it
        _log.warning("prompt optimizer: could not record the LLM cost in the ledger", exc_info=True)


async def optimize(draft: str, *, mode: str = "lite") -> OptimizeResult:
    """Lite: checklist only. Deep: checklist plus an LLM rewrite when a key is set."""
    text = (draft or "").strip()[:MAX_DRAFT_CHARS]
    items = checklist(text)
    if not text:
        return OptimizeResult(method="deterministic", optimized=None, checklist=items, reason="empty draft")
    if mode != "deep":
        return OptimizeResult(method="deterministic", optimized=None, checklist=items, reason="lite mode")
    from showme import llm

    providers = llm.build_default_providers()
    if not providers:
        return OptimizeResult(
            method="deterministic",
            optimized=None,
            checklist=items,
            reason="no LLM key configured; showing the checklist instead",
        )
    ledger = llm.CostLedger.load()
    try:
        rewrite, usd = await optimize_with_llm(
            text, providers=providers, ledger=ledger, cap_usd=llm.daily_cap_usd()
        )
    except Exception as exc:  # noqa: BLE001 - the checklist is the honest fallback
        return OptimizeResult(
            method="deterministic",
            optimized=None,
            checklist=items,
            reason=f"LLM rewrite unavailable: {exc}",
        )
    return OptimizeResult(method="llm", optimized=rewrite, checklist=items, cost_usd=usd)
