"""Public market equivalent (PME) maths for PNAV.

Kaplan-Schoar PME compares the future value of a private (or any cash-flow
driven) book with the future value of the same dated flows invested in an index.
Direct alpha (Gredil, Griffiths and Stucke) is the constant annual excess return
over the index that makes the discounted index-equivalent flows net to zero.

Conventions:

* Cash flows are from the investor's side: contributions are negative,
  distributions positive. The terminal NAV is a positive flow on the end date.
* Each flow is valued at the index close on or before its date (as-of). A flow
  before the index history has no index value; the metric is then None and the
  reason is named, never filled with an invented level.
* PME > 1 means the flows out-earned the index; direct alpha > 0 is the same
  statement expressed as an annual spread.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Any, Iterable

import pandas as pd

DAYS_PER_YEAR = 365.25


class PmeInputError(ValueError):
    """Raised for flows that cannot be valued (no contributions, flows after the end date)."""


@dataclass(frozen=True)
class Flow:
    day: date
    amount: float  # contributions negative, distributions positive


@dataclass
class PmeResult:
    pme: float | None
    direct_alpha: float | None
    contributions: float
    distributions: float
    warnings: list[str] = field(default_factory=list)
    n_flows: int = 0
    unvalued_flows: int = 0


def _as_day(value: Any) -> date:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    return datetime.fromisoformat(str(value)[:10]).date()


def index_on_or_before(index: pd.Series, day: date) -> float | None:
    """Close on the last trading day on or before ``day``; None when history starts later."""
    if index is None or index.empty:
        return None
    ts = pd.Timestamp(day)
    head = index.loc[:ts]
    if head.empty:
        return None
    value = head.iloc[-1]
    return float(value) if pd.notna(value) and float(value) > 0 else None


def _ks_pme(valued: list[tuple[float, float]], index_end: float) -> float | None:
    """Kaplan-Schoar ratio from (amount, index_at_flow) pairs (contributions < 0)."""
    fv_dist = sum(a * index_end / i for a, i in valued if a > 0)
    fv_contrib = sum(-a * index_end / i for a, i in valued if a < 0)
    if fv_contrib <= 0:
        return None
    return fv_dist / fv_contrib


def _npv_at(valued: list[tuple[float, float, float]], alpha: float) -> float:
    """Index-scaled flows, each carried forward at ``alpha`` to the end date.

    A contribution grown at the index plus alpha must equal the fund's terminal
    value, so the sum of (amount x index ratio x (1+alpha)^tenor) nets to zero at
    the direct alpha. ``tenor`` is years from the flow to the end date.
    """
    return sum(a * ratio * (1.0 + alpha) ** tenor for a, ratio, tenor in valued)


def _direct_alpha(valued: list[tuple[float, float, float]]) -> float | None:
    lo, hi = -0.95, 10.0
    f_lo, f_hi = _npv_at(valued, lo), _npv_at(valued, hi)
    if not (math.isfinite(f_lo) and math.isfinite(f_hi)) or f_lo * f_hi > 0:
        return None
    for _ in range(200):
        mid = 0.5 * (lo + hi)
        f_mid = _npv_at(valued, mid)
        if abs(f_mid) < 1e-12 or (hi - lo) < 1e-12:
            return mid
        if f_lo * f_mid <= 0:
            hi, f_hi = mid, f_mid
        else:
            lo, f_lo = mid, f_mid
    return 0.5 * (lo + hi)


def compute_pme(
    flows: Iterable[tuple[Any, float]],
    index: pd.Series,
    *,
    end_day: Any,
    nav_end: float,
) -> PmeResult:
    """PME and direct alpha for dated flows against an index close series.

    ``flows`` are (date, amount) pairs; ``nav_end`` is the residual value on
    ``end_day`` and is added as a positive flow there.
    """
    end = _as_day(end_day)
    rows: list[Flow] = []
    for day, amount in flows:
        d = _as_day(day)
        if d > end:
            raise PmeInputError(f"cash flow on {d.isoformat()} is after the end date {end.isoformat()}")
        if not math.isfinite(float(amount)):
            raise PmeInputError("cash flow amounts must be finite")
        if float(amount) != 0.0:
            rows.append(Flow(d, float(amount)))
    contributions = sum(-f.amount for f in rows if f.amount < 0)
    distributions = sum(f.amount for f in rows if f.amount > 0)
    if contributions <= 0:
        raise PmeInputError("PME needs at least one contribution (negative cash flow)")
    if not math.isfinite(nav_end) or nav_end < 0:
        raise PmeInputError("nav_end must be zero or more")
    if nav_end > 0:
        rows.append(Flow(end, float(nav_end)))

    index_end = index_on_or_before(index, end)
    warnings: list[str] = []
    if index_end is None:
        return PmeResult(None, None, contributions, distributions,
                         ["No index close on or before the end date; PME is unavailable."], len(rows), len(rows))

    valued_ks: list[tuple[float, float]] = []
    valued_da: list[tuple[float, float, float]] = []
    unvalued = 0
    for f in rows:
        i = index_on_or_before(index, f.day)
        if i is None:
            unvalued += 1
            continue
        valued_ks.append((f.amount, i))
        tenor = (end - f.day).days / DAYS_PER_YEAR
        valued_da.append((f.amount, index_end / i, tenor))

    if unvalued:
        warnings.append(
            f"{unvalued} cash flow(s) fall before the index history and are excluded; PME uses the rest."
        )
        if not valued_ks:
            return PmeResult(None, None, contributions, distributions,
                             warnings + ["No cash flow could be valued against the index."], len(rows), unvalued)

    pme = _ks_pme(valued_ks, index_end)
    alpha = _direct_alpha(valued_da)
    if alpha is None:
        warnings.append("Direct alpha has no sign change in the search range; it is shown as unavailable.")
    warnings.append(
        "Cash-flow timing: flows are valued at the index close on or before their date; "
        "the terminal NAV is treated as a distribution on the end date."
    )
    return PmeResult(pme, alpha, contributions, distributions, warnings, len(rows), unvalued)


__all__ = ["Flow", "PmeInputError", "PmeResult", "compute_pme", "index_on_or_before"]
