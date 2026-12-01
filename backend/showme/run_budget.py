"""Per-run spend meter for background ASK tasks.

A task owns one ``RunBudget``. While a task run is executing, the run binds its
budget to a context variable. Two things count against it:

* spend that is already known: every ``CostLedger.append`` made in that context
  (planner, tool loop, narration, router calls) adds its USD to the budget;
* spend that is reserved for a call in flight: each model call is wrapped in
  :func:`reserve_call` with a conservative estimate of its cost. A call whose
  estimate does not fit under the ceiling is refused before it is sent, so one
  call cannot overshoot the ceiling by more than the estimate's error. The
  reservation is released when the call returns, and its real cost is then
  recorded through the ledger.

The meter is cumulative: it starts at the spend the task already recorded, so
the ceiling covers the whole task across pause, resume and reply. ``on_change``
receives the new cumulative total after every addition, including spend that
arrives after the run was cancelled (a worker thread may still be finishing a
call); the task store keeps the largest total it was told.

The module has no import from the rest of showme, so the ledger and the
transports can use it without an import cycle.
"""
from __future__ import annotations

import logging
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar

LOG = logging.getLogger("showme.run_budget")


class BudgetExhausted(RuntimeError):
    """A model call was refused because the bound run has no headroom left for it."""


class RunBudget:
    """Thread-safe cumulative spend and reservations for one task against a fixed USD ceiling."""

    def __init__(
        self,
        cap_usd: float,
        *,
        spent: float = 0.0,
        on_change: Callable[[float], None] | None = None,
    ) -> None:
        self.cap_usd = float(cap_usd)
        self._spent = max(0.0, float(spent or 0.0))
        self._reserved = 0.0
        self._on_change = on_change
        self._lock = threading.Lock()

    @property
    def spent(self) -> float:
        with self._lock:
            return self._spent

    @property
    def reserved(self) -> float:
        with self._lock:
            return self._reserved

    def headroom(self) -> float:
        with self._lock:
            return self.cap_usd - self._spent - self._reserved

    def add(self, usd: float) -> None:
        value = float(usd or 0.0)
        if value <= 0:
            return
        with self._lock:
            self._spent += value
            total = self._spent
        if self._on_change is not None:
            try:
                self._on_change(total)
            except Exception as exc:  # noqa: BLE001 - persisting the meter must never break a model call
                LOG.warning("run budget could not persist spend: %s", exc)

    def allows_llm(self) -> bool:
        """False once the task has spent (or reserved) its ceiling; no further model call may start."""
        with self._lock:
            return self._spent + self._reserved < self.cap_usd

    def reserve(self, estimate_usd: float) -> bool:
        """Hold ``estimate_usd`` for a call about to start. False when it does not fit."""
        estimate = max(0.0, float(estimate_usd or 0.0))
        with self._lock:
            if self._spent + self._reserved + estimate > self.cap_usd:
                return False
            self._reserved += estimate
            return True

    def release(self, estimate_usd: float) -> None:
        estimate = max(0.0, float(estimate_usd or 0.0))
        with self._lock:
            self._reserved = max(0.0, self._reserved - estimate)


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


@contextmanager
def reserve_call(estimate_usd: float) -> Iterator[None]:
    """Hold ``estimate_usd`` of the bound run's ceiling while one model call is in flight.

    Raises :class:`BudgetExhausted` before the block runs if the estimate does not
    fit. Outside a bound run nothing is reserved. The reservation is released on
    exit; the real cost of the call is recorded separately through the ledger.
    """
    budget = _CURRENT.get()
    if budget is None:
        yield
        return
    estimate = max(0.0, float(estimate_usd or 0.0))
    if not budget.reserve(estimate):
        raise BudgetExhausted(
            f"task LLM cap of ${budget.cap_usd:.2f} would be exceeded by this model call"
        )
    try:
        yield
    finally:
        budget.release(estimate)


__all__ = [
    "BudgetExhausted",
    "RunBudget",
    "bound_budget",
    "current_budget",
    "note_spend",
    "reserve_call",
    "run_allows_llm",
]
