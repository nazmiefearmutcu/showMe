"""LLM summary for a scheduled agent run, behind the daily LLM cost cap.

A schedule in ``mode="llm"`` runs its agent's allowed functions first (the same
evidence the deterministic run uses), then asks the user's own Anthropic or
OpenAI key to write a short answer that cites that evidence. The rules:

* No Anthropic or OpenAI key: the run is ``blocked`` with reason ``no_llm_key``
  and no function runs. Nothing is guessed in the key's place.
* Daily cap reached (``showme.llm.daily_cap_usd`` against today's ledger spend):
  the run is ``blocked`` with reason ``cost_cap`` and no function runs.
* The model call is charged to the same ``CostLedger`` ASK uses, with purpose
  ``schedule_narration``. A failed call is an ``error`` run that keeps the
  function trace; it is never silently replaced by model text.
* Every sentence of the model text must cite figures that appear in the
  evidence (``validate_narrative``). When none survives, the run falls back to
  the deterministic evidence summary and says why (``ungrounded``).

The model call is injectable (``narrator``) so tests never touch the network.
"""
from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

LOG = logging.getLogger("showme.agents.schedule_llm")

MODE_DETERMINISTIC = "deterministic"
MODE_LLM = "llm"
MODES = (MODE_DETERMINISTIC, MODE_LLM)
SUPPORTED_PROVIDERS = ("anthropic", "openai")
NARRATION_TIMEOUT_S = 60.0
NARRATION_MAX_TOKENS = 500
PURPOSE = "schedule_narration"

# (system, user, provider) -> (text, input_tokens, output_tokens)
Narrator = Callable[[str, str, Any], Awaitable[tuple[str, int, int]]]


@dataclass(frozen=True)
class LlmGate:
    """Whether an LLM schedule may run now, and the visible reason when it may not."""

    blocked: bool
    reason: str = ""
    message: str = ""
    provider: Any = None
    spent_usd: float = 0.0
    cap_usd: float = 0.0


@dataclass
class Narration:
    """Outcome of the LLM step. ``method`` is ``llm`` only when the text is model output."""

    status: str  # "ok" or "error"
    method: str  # "llm" or "deterministic"
    text: str = ""
    model: str | None = None
    provider: str | None = None
    cost_usd: float = 0.0
    dropped_sentences: int = 0
    reason: str = ""


def check_gate(providers: Sequence[Any], ledger: Any, cap_usd: float) -> LlmGate:
    """Decide whether an LLM schedule may run. Key first, then the daily cap."""
    usable = [p for p in providers if getattr(p, "name", "") in SUPPORTED_PROVIDERS]
    if not usable:
        return LlmGate(
            blocked=True,
            reason="no_llm_key",
            message="No Anthropic or OpenAI key is configured. Add one in Preferences; this LLM schedule did not run.",
            cap_usd=cap_usd,
        )
    spent = float(ledger.today_spend())
    if spent >= cap_usd:
        return LlmGate(
            blocked=True,
            reason="cost_cap",
            message=(
                f"Daily LLM cap reached: {spent:.4f} of {cap_usd:.2f} USD spent today. "
                "This LLM schedule did not run."
            ),
            spent_usd=spent,
            cap_usd=cap_usd,
        )
    return LlmGate(blocked=False, provider=usable[0], spent_usd=spent, cap_usd=cap_usd)


def _key_for(provider_name: str) -> str | None:
    from showme import secret_store

    key, _source = secret_store.resolve_key(provider_name)
    return key


async def default_narrator(system: str, user: str, provider: Any) -> tuple[str, int, int]:
    """Stream one answer from the provider and return its text and token counts."""
    from showme.assistant.streaming import stream_anthropic_text, stream_openai_text

    key = _key_for(provider.name)
    factory = stream_anthropic_text if provider.name == "anthropic" else stream_openai_text
    parts: list[str] = []
    tokens = {"input_tokens": 0, "output_tokens": 0}
    async for kind, value in factory(
        api_key=key or "",
        model=provider.model,
        system=system,
        user=user,
        timeout_s=NARRATION_TIMEOUT_S,
        max_tokens=NARRATION_MAX_TOKENS,
    ):
        if kind == "delta":
            parts.append(str(value))
        elif kind == "usage" and isinstance(value, dict):
            tokens["input_tokens"] += int(value.get("input_tokens") or 0)
            tokens["output_tokens"] += int(value.get("output_tokens") or 0)
        elif kind == "error":
            # A provider error must surface as a failed run, never as an empty answer.
            raise RuntimeError(str(value) or "provider error")
    return "".join(parts).strip(), tokens["input_tokens"], tokens["output_tokens"]


_CITE_RE = re.compile(r"\[(\d{1,4})\]")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+|\n+")


def cited_grounded_text(text: str, payload: str, evidence_numbers: set[int]) -> tuple[str, int]:
    """Keep only sentences that cite evidence and whose figures appear in it.

    A sentence needs at least one ``[n]`` marker, every marker must name an
    evidence item this run has, and every figure in the sentence must be in the
    grounding payload (``validate_narrative``). A sentence with no marker, or a
    marker that names nothing, is dropped even when it carries no figures.
    Returns (clean_text, dropped_count).
    """
    from showme.assistant.grounding import validate_narrative

    kept: list[str] = []
    dropped = 0
    for raw in _SENTENCE_SPLIT_RE.split(text or ""):
        sentence = raw.strip()
        if not sentence:
            continue
        cites = [int(c) for c in _CITE_RE.findall(sentence)]
        if not cites or any(c not in evidence_numbers for c in cites):
            dropped += 1
            continue
        clean, _ = validate_narrative(sentence, payload)
        if clean:
            kept.append(clean)
        else:
            dropped += 1
    return " ".join(kept), dropped


def _as_tokens(value: Any) -> int:
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError):
        return 0


def _record_cost(ledger: Any, provider: Any, in_tokens: int, out_tokens: int) -> float:
    """Charge the call to the ledger. Bookkeeping failures are logged, never raised."""
    from showme.llm import CostEntry, call_cost_usd

    usd = call_cost_usd(provider.name, provider.model, getattr(provider, "base_url", ""), in_tokens, out_tokens)
    try:
        ledger.append(CostEntry(
            ts=datetime.now(tz=timezone.utc).isoformat(),
            provider=provider.name,
            model=provider.model,
            input_tokens=in_tokens,
            output_tokens=out_tokens,
            usd=usd,
            purpose=PURPOSE,
        ))
        ledger.save()
    except Exception:  # noqa: BLE001 - the model call is already paid for; keep the run
        LOG.warning("schedule narration: could not record the LLM cost", exc_info=True)
    return usd


def _ledger_sent_narration(ledger: Any, provider: Any, user: str) -> None:
    """A narration call that was sent and then failed: ledger its reserved estimate (zero for a local endpoint).

    Best effort: a bookkeeping failure is logged and never replaces the provider's own error.
    """
    from showme.assistant.grounding import NARRATION_SYSTEM_PROMPT
    from showme.llm import estimate_call_usd, ledger_estimated_spend

    try:
        est = estimate_call_usd(
            provider.name, provider.model, len(NARRATION_SYSTEM_PROMPT) + len(user),
            getattr(provider, "max_output_tokens", 0) or 700,
            base_url=getattr(provider, "base_url", ""))
        ledger_estimated_spend(ledger, provider.name, provider.model, est, PURPOSE)
    except Exception:  # noqa: BLE001 - bookkeeping must not replace the provider's failure
        LOG.warning("schedule narration: could not ledger a failed call's estimate", exc_info=True)


async def narrate(
    query: str,
    evidence: Sequence[Any],
    *,
    provider: Any,
    ledger: Any,
    narrator: Narrator | None = None,
) -> Narration:
    """Ask the model for a cited answer over ``evidence``; fall back to the evidence summary.

    ``evidence`` is a list of ``showme.assistant.grounding.Evidence``. The
    caller has already passed ``check_gate``.
    """
    from showme.assistant.grounding import (
        NARRATION_SYSTEM_PROMPT,
        deterministic_narrative,
        grounding_payload,
    )

    items = list(evidence)
    if not items:
        return Narration(status="ok", method="deterministic", text=deterministic_narrative([]),
                         reason="no_evidence")
    payload = grounding_payload(items)
    user = f"Question: {query}\n\nEvidence JSON:\n{payload}"
    call = narrator or default_narrator
    try:
        text, in_tokens, out_tokens = await call(NARRATION_SYSTEM_PROMPT, user, provider)
    except (Exception, asyncio.CancelledError) as exc:  # noqa: BLE001 - a provider fault is a visible error run
        # The request was sent and may have been billed before it failed: ledger its estimate.
        _ledger_sent_narration(ledger, provider, user)
        if isinstance(exc, asyncio.CancelledError):
            raise
        LOG.warning("schedule narration failed: %s", exc)
        return Narration(status="error", method="llm", provider=provider.name, model=provider.model,
                         reason=f"LLM call failed: {(str(exc) or type(exc).__name__)[:200]}")
    cost = _record_cost(ledger, provider, _as_tokens(in_tokens), _as_tokens(out_tokens))
    clean, dropped = cited_grounded_text(text or "", payload, {int(item.n) for item in items})
    if not clean:
        return Narration(status="ok", method="deterministic", text=deterministic_narrative(items),
                         cost_usd=cost, provider=provider.name, model=provider.model,
                         dropped_sentences=dropped, reason="ungrounded")
    return Narration(status="ok", method="llm", text=clean, model=provider.model, provider=provider.name,
                     cost_usd=cost, dropped_sentences=dropped)


__all__ = [
    "MODES",
    "MODE_DETERMINISTIC",
    "cited_grounded_text",
    "MODE_LLM",
    "LlmGate",
    "Narration",
    "check_gate",
    "default_narrator",
    "narrate",
]
