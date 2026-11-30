"""Per-run spend meter for background ASK tasks.

A task owns one ``RunBudget``. While a task run is executing, the run binds its
budget to a context variable; every ``CostLedger.append`` made in that context
(planner, tool loop, narration, router calls) adds its USD to the budget. The
pipeline asks the budget before each model call, so a ``deep`` task stops
calling models once its own ceiling is reached, mid-run and not only when the
run starts. The budget has no import from the rest of showme, so the ledger can
use it without an import cycle.

The meter is cumulative: it starts at the spend the task already recorded, so
the ceiling covers the whole task across pause, resume and reply.
"""
from __future__ import annotations

import threading
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar


class RunBudget:
    """Thread-safe cumulative spend for one task against a fixed USD ceiling."""

    def __init__(self, cap_usd: float, *, spent: float = 0.0) -> None:
        self.cap_usd = float(cap_usd)
        self._spent = max(0.0, float(spent or 0.0))
        self._lock = threading.Lock()

    @property
    def spent(self) -> float:
        with self._lock:
            return self._spent

    def add(self, usd: float) -> None:
        value = float(usd or 0.0)
        if value <= 0:
            return
        with self._lock:
            self._spent += value

    def allows_llm(self) -> bool:
        """False once the task has spent its ceiling; no further model call may start."""
        return self.spent < self.cap_usd


_CURRENT: ContextVar[RunBudget | None] = ContextVar("showme_run_budget", default=None)


def current_budget() -> RunBudget | None:
    return _CURRENT.get()


@contextmanager
def bound_budget(budget: RunBudget) -> Iterator[RunBudget]:
    """Bind ``budget`` for the code inside the block (and tasks created inside it)."""
    token = _CURRENT.set(budget)
    try:
        yield budget
    finally:
        _CURRENT.reset(token)


def note_spend(usd: float) -> None:
    """Count a model call's cost against the run that is executing now, if any."""
    budget = _CURRENT.get()
    if budget is not None:
        budget.add(usd)


def run_allows_llm() -> bool:
    """True when no run budget is bound, or the bound run still has headroom."""
    budget = _CURRENT.get()
    return budget is None or budget.allows_llm()


__all__ = ["RunBudget", "bound_budget", "current_budget", "note_spend", "run_allows_llm"]
