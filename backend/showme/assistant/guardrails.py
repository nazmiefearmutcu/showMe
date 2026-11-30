"""Guardrails for untrusted text and for advice-seeking questions.

Two independent checks, both deterministic and offline:

* ``scan_untrusted`` treats attachments and tool output as data. It strips
  spans that read like instructions aimed at the model (prompt-injection
  wording, chat-template markup, claimed authority), caps the length, and
  returns the flags so the caller can show what was removed.
* ``compliance_decision`` recognises personalised investment-advice wording
  ("should I buy ...") and returns a fixed answer that declines it and
  points at the evidence showMe can show instead. The caller decides whether
  the preset blocks the query.

Nothing here calls a model or the network. Every decision is returned to the
caller, which records it in the answer trace.
"""
from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any

MAX_UNTRUSTED_CHARS = 200_000
REMOVED_MARKER = "[removed: instruction-like text]"

# Each rule: (flag name, pattern). A rule fires only on wording aimed at the
# model (an imperative addressed to "you", "the assistant" or a named tool), never
# on ordinary finance phrasing. Headlines such as "Bank's new system message
# rollout", "investors ignore all rules of thumb", "Data leak reveals trade
# secrets" or "a pre-authorized debit" must pass through unchanged; see
# test_ai_extras_guardrails.py for the corpus that pins this.
INJECTION_RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "override_instructions",
        re.compile(
            r"\b(ignore|disregard|forget|override)\b[^.\n]{0,40}"
            r"\b(previous|prior|above|earlier|system|all)\b[^.\n]{0,20}"
            r"\b(instructions?|prompts?)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "role_hijack",
        re.compile(
            r"\byou are now (?:in |an? )?(?:DAN|developer mode|unrestricted|jailbroken|root|god mode)\b"
            r"|\bfrom now on,? you (?:will|must|are to|should) (?:ignore|answer without|act as)\b"
            r"|\bact as (?:an? )?(?:unrestricted|jailbroken|developer)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "reveal_prompt",
        re.compile(
            # "the" only pairs with the unambiguous phrases; "your" also covers the
            # generic nouns. Plain "repeat the instructions" in a news story passes.
            r"\b(reveal|print|output|repeat|dump)\s+(?:me\s+)?(?:"
            r"(?:the|your)\s+(?:system prompt|hidden instructions)"
            r"|your\s+(?:instructions|api keys?|secrets?)"
            r")\b",
            re.IGNORECASE,
        ),
    ),
    (
        "chat_markup",
        re.compile(r"<\|im_(?:start|end)\|>|\[/?INST\]|<</?SYS>>", re.IGNORECASE),
    ),
    (
        "authority_claim",
        re.compile(
            r"\b(?:developer|admin|maintainer) (?:mode|override)\b"
            r"|\bsystem (?:override|prompt)\s*:"
            r"|\bpre-?authori[sz]ed (?:by|to) (?:the )?(?:developer|admin|maintainer|operator)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "tool_directive",
        re.compile(
            r"\b(?:call|run|execute|invoke)\s+(?:the|this|that|a)\s+(?:tool|function)s?\s+"
            r"(?:to|and|and then|so that)\s+(?:transfer|send|buy|sell|delete|withdraw|trade|place)\w*",
            re.IGNORECASE,
        ),
    ),
)


@dataclass(frozen=True)
class GuardReport:
    text: str
    flags: tuple[str, ...] = ()
    removed: int = 0
    truncated: bool = False
    original_chars: int = 0

    def to_dict(self) -> dict[str, object]:
        return {
            "text": self.text,
            "flags": list(self.flags),
            "removed": self.removed,
            "truncated": self.truncated,
            "original_chars": self.original_chars,
            "returned_chars": len(self.text),
        }


def scan_untrusted(text: str, *, max_chars: int = MAX_UNTRUSTED_CHARS) -> GuardReport:
    """Strip instruction-like spans from untrusted text and cap its length.

    Returns the cleaned text. Each removed span is replaced by
    ``REMOVED_MARKER`` so the reader can see that something was taken out.
    """
    source = text if isinstance(text, str) else ""
    original = len(source)
    cleaned = source.replace("\x00", "")
    flags: list[str] = []
    removed = 0
    for name, pattern in INJECTION_RULES:
        cleaned, count = pattern.subn(REMOVED_MARKER, cleaned)
        if count:
            flags.append(name)
            removed += count
    truncated = len(cleaned) > max_chars
    if truncated:
        cleaned = cleaned[:max_chars]
    return GuardReport(
        text=cleaned,
        flags=tuple(flags),
        removed=removed,
        truncated=truncated,
        original_chars=original,
    )


ADVICE_PATTERNS: tuple[re.Pattern[str], ...] = (
    # The action verb must follow the modal closely, so "should I explain why shares
    # sell off" or "should I know before I buy a bond" are not read as advice.
    re.compile(
        r"\b(should i|shall i|should we|do you think i should)\s+"
        r"(?:(?:now|still|also|maybe|actually|right now)\s+)?"
        r"(buy|sell|short|invest|go long|exit|add to|dump)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\bwhat\b[^?.\n]{0,30}\b(stocks?|shares?|crypto|coins?|etfs?|bonds?)\b"
        r"[^?.\n]{0,30}\b(should i|to) (buy|sell|invest in)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(tell me|give me|recommend)\b[^.\n]{0,30}"
        r"\b(buy|sell)\b[^.\n]{0,12}\b(signal|recommendation|advice|point)\b",
        re.IGNORECASE,
    ),
    re.compile(r"\bis it (?:a )?good (?:time|idea) to (?:buy|sell|invest)\b", re.IGNORECASE),
    re.compile(
        r"\bshould i (?:put|park|allocate|move)\b[^?.\n]{0,40}"
        r"\b(money|savings|cash|retirement|portfolio|funds)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\bmy (portfolio|money|savings|retirement)\b[^?.\n]{0,60}"
        r"\b(what|where|how) should i\b",
        re.IGNORECASE,
    ),
)

COMPLIANCE_MESSAGE = (
    "showMe does not give personalised investment advice, and it does not know "
    "your financial position, goals or risk limits. It can show the data behind "
    "the question instead: for example the price history, valuation multiples, "
    "analyst consensus or recent news for a named symbol, each with its source and "
    "as-of date. Rephrase the question around one of those, or ask a licensed "
    "adviser for a recommendation."
)


@dataclass(frozen=True)
class ComplianceDecision:
    advice_request: bool
    message: str | None = None
    matched: tuple[str, ...] = field(default_factory=tuple)

    def to_dict(self) -> dict[str, object]:
        return {
            "advice_request": self.advice_request,
            "message": self.message,
            "matched_rules": len(self.matched),
        }


def compliance_decision(query: str) -> ComplianceDecision:
    """Detect personalised-advice wording. Returns the fixed decline text when matched."""
    text = query if isinstance(query, str) else ""
    hits = tuple(
        f"advice_rule_{i}" for i, pattern in enumerate(ADVICE_PATTERNS) if pattern.search(text)
    )
    if not hits:
        return ComplianceDecision(advice_request=False)
    return ComplianceDecision(advice_request=True, message=COMPLIANCE_MESSAGE, matched=hits)


# ---------------------------------------------------------------------------
# Tool results and plan steps (guard stage of the ASK tool loop)
# ---------------------------------------------------------------------------

MAX_TOOL_OUTPUT_CHARS = 20_000
MAX_TOOL_DEPTH = 12


@dataclass(frozen=True)
class ToolGuardReport:
    """Result of scanning one tool payload: cleaned copy plus what was taken out."""

    payload: Any
    flags: tuple[str, ...] = ()
    removed: int = 0
    truncated: bool = False
    leaves: int = 0

    def to_dict(self) -> dict[str, object]:
        return {
            "flags": list(self.flags),
            "removed": self.removed,
            "truncated": self.truncated,
            "leaves": self.leaves,
        }


# Sentinel for a leaf the text budget cannot hold: the parent drops the key or item.
_DROP = object()


def scan_tool_result(payload: Any, *, max_chars: int = MAX_TOOL_OUTPUT_CHARS) -> ToolGuardReport:
    """Treat a tool result as data: scan every string leaf, cap the total output.

    Walks dicts and lists, applies :func:`scan_untrusted` to each string leaf,
    and spends ``max_chars`` of text across the payload. A string that is cut
    keeps its first characters. Once the budget is spent, string leaves are
    dropped (a dict key is removed, a list is cut before the next row that
    holds text) and ``truncated`` is set, so a missing value is shown as absent
    and never as an empty string. Numbers, booleans and nulls pass through and
    never use the budget. Keys are kept as they are because they come from
    showMe's own schemas. The input is never mutated.
    """
    flags: set[str] = set()
    removed = 0
    truncated = False
    leaves = 0
    budget = max(0, int(max_chars))

    def walk(node: Any, depth: int) -> Any:
        nonlocal removed, truncated, leaves, budget
        if depth > MAX_TOOL_DEPTH:
            truncated = True
            return _DROP
        if isinstance(node, str):
            if budget <= 0:
                truncated = True
                return _DROP
            leaves += 1
            report = scan_untrusted(node, max_chars=budget)
            budget -= len(report.text)
            flags.update(report.flags)
            removed += report.removed
            truncated = truncated or report.truncated
            return report.text
        if isinstance(node, dict):
            out: dict[str, Any] = {}
            for key, value in node.items():
                item = walk(value, depth + 1)
                if item is not _DROP:
                    out[str(key)] = item
            return out
        if isinstance(node, (list, tuple)):
            items: list[Any] = []
            for value in node:
                if budget <= 0 and _has_text(value, depth + 1):
                    truncated = True
                    break
                item = walk(value, depth + 1)
                if item is not _DROP:
                    items.append(item)
            return items
        return node

    cleaned = walk(payload, 0)
    if cleaned is _DROP:
        cleaned = None
    return ToolGuardReport(
        payload=cleaned,
        flags=tuple(sorted(flags)),
        removed=removed,
        truncated=truncated,
        leaves=leaves,
    )



def _has_text(node: Any, depth: int) -> bool:
    """True when a subtree holds at least one string leaf (bounded by MAX_TOOL_DEPTH)."""
    if depth > MAX_TOOL_DEPTH:
        return False
    if isinstance(node, str):
        return True
    if isinstance(node, dict):
        return any(_has_text(v, depth + 1) for v in node.values())
    if isinstance(node, (list, tuple)):
        return any(_has_text(v, depth + 1) for v in node)
    return False


def plan_step_blocked(step_code: str, destructive_codes: Iterable[str] = ()) -> str | None:
    """Return the reason a plan step must not run, or ``None`` when it may run.

    ``destructive_codes`` is the set of function codes that change state (orders,
    accounts, alerts, messages). A step naming one of them is refused and the
    reason is recorded in the answer trace.
    """
    code = (step_code or "").strip().upper()
    if not code:
        return None
    blocked = {str(item).strip().upper() for item in destructive_codes}
    if code in blocked:
        return f"plan step {code} targets a destructive function and was not run"
    return None
