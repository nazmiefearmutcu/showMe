"""Destructive-tool gate for LLM-callable showMe functions.

The ASK assistant may let a model call showMe data functions by code. That
capability is only safe when order placement, broker, account-changing and
alert-creating functions are unreachable from model output. This module is the
single place that decides which codes a model may call:

1. Explicit deny list (``DENIED_CODES``) always wins.
2. Functions filed under a destructive category (``trade``, ``misc``,
   ``litigation``, ``comm``, ``api``) are denied by default.
3. Portfolio functions are denied by default; only codes reviewed as read-only
   views are listed in ``READ_ONLY_PORTFOLIO_CODES``.
4. Everything else must sit in a read-only data category (``READ_ONLY_CATEGORIES``).

No trade can be placed from model output: order placement lives in the
``trade`` category, which is never callable through this gate.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable

# Categories whose functions only read market or reference data.
READ_ONLY_CATEGORIES: frozenset[str] = frozenset({
    "bond",
    "chart",
    "commodity",
    "derivative",
    "equity",
    "fx",
    "macro",
    "news",
    "screen",
})

# Categories that may change state (orders, accounts, alerts, messages) or
# are not market data. Denied unless a code is named explicitly on an allow list.
DESTRUCTIVE_CATEGORIES: frozenset[str] = frozenset({
    "trade",
    "misc",
    "litigation",
    "comm",
    "api",
})

# Portfolio functions are denied by default. These codes were reviewed as
# read-only views of the user's book.
READ_ONLY_PORTFOLIO_CODES: frozenset[str] = frozenset({"PORT", "PNAV"})

# Explicit deny list: order placement, execution and account mutation. Checked
# first, so it holds even if a category is later re-filed.
DENIED_CODES: frozenset[str] = frozenset({
    "EMSX",
    "AIM",
    "TSOX",
    "FXGO",
    "BBGT",
    "EXEC",
    "ACCT",
    "LOTS",
    "PORT_WHATIF",
})


@dataclass(frozen=True)
class GateDecision:
    code: str
    allowed: bool
    reason: str

    def to_dict(self) -> dict[str, Any]:
        return {"code": self.code, "allowed": self.allowed, "reason": self.reason}


def _norm(code: str) -> str:
    return (code or "").strip().upper()


def decide(code: str, category: str | None) -> GateDecision:
    """Return whether an LLM may call ``code`` filed under ``category``."""
    upper = _norm(code)
    if not upper:
        return GateDecision(code="", allowed=False, reason="empty code")
    if upper in DENIED_CODES:
        return GateDecision(upper, False, "explicit deny list (order, execution or account change)")
    cat = (category or "").strip().lower()
    if cat == "portfolio":
        if upper in READ_ONLY_PORTFOLIO_CODES:
            return GateDecision(upper, True, "reviewed read-only portfolio view")
        return GateDecision(upper, False, "portfolio function not on the read-only allow list")
    if cat in DESTRUCTIVE_CATEGORIES:
        return GateDecision(upper, False, f"category '{cat}' is not callable by the assistant")
    if cat in READ_ONLY_CATEGORIES:
        return GateDecision(upper, True, f"read-only category '{cat}'")
    return GateDecision(upper, False, f"category '{cat or 'unknown'}' is not on the read-only allow list")


def is_llm_callable(code: str, category: str | None) -> bool:
    return decide(code, category).allowed


def callable_entries(entries: Iterable[Any]) -> list[Any]:
    """Filter function-index entries (objects with ``code`` and ``category``)."""
    out: list[Any] = []
    for entry in entries:
        code = getattr(entry, "code", None)
        category = getattr(entry, "category", None)
        if code and is_llm_callable(code, category):
            out.append(entry)
    return out


__all__ = [
    "DENIED_CODES",
    "DESTRUCTIVE_CATEGORIES",
    "GateDecision",
    "READ_ONLY_CATEGORIES",
    "READ_ONLY_PORTFOLIO_CODES",
    "callable_entries",
    "decide",
    "is_llm_callable",
]
