"""Coupon schedules, day counts, accrued interest and price/yield for YAS.

Pure functions, no I/O. A schedule holds the cash-flow times in coupon periods
measured from settlement and the amounts paid at them. The dirty price is the
discounted sum at a yield; the clean price is the dirty price less the accrued
interest the buyer owes the seller. Without dates the bond is a regular one
whose first coupon is a full period away (accrued interest is zero).

Day counts: ``act/act`` (ICMA regular period), ``30/360`` (US bond basis),
``act/360`` and ``act/365`` (accrued = coupon x days / basis). Dates use the
end-of-month rule: a bond maturing on the last day of a month pays on the last
day of each month. No issue date is taken, so the first period is treated as a
regular one.
"""

from __future__ import annotations

import calendar
import datetime as dt
import math
from dataclasses import dataclass

DAY_COUNTS: tuple[str, ...] = ("act/act", "30/360", "act/360", "act/365")
_DAY_COUNT_ALIASES: dict[str, str] = {
    "act/act": "act/act",
    "actual/actual": "act/act",
    "act_act": "act/act",
    "actact": "act/act",
    "30/360": "30/360",
    "30_360": "30/360",
    "30e/360": "30/360",
    "act/360": "act/360",
    "actual/360": "act/360",
    "act_360": "act/360",
    "act/365": "act/365",
    "actual/365": "act/365",
    "act_365": "act/365",
}


def normalize_day_count(value: object) -> str | None:
    """Canonical day-count id, or None when the name is not one this build knows."""
    key = str(value or "").strip().lower().replace(" ", "")
    return _DAY_COUNT_ALIASES.get(key)


def parse_date(value: object) -> dt.date | None:
    """ISO date (YYYY-MM-DD) or None."""
    if isinstance(value, dt.date):
        return value
    text = str(value or "").strip()
    if not text:
        return None
    try:
        return dt.date.fromisoformat(text[:10])
    except ValueError:
        return None


def add_months(day: dt.date, months: int) -> dt.date:
    """Add whole months, with the end-of-month rule for month-end dates."""
    index = day.month - 1 + months
    year = day.year + index // 12
    month = index % 12 + 1
    last = calendar.monthrange(year, month)[1]
    if day.day == calendar.monthrange(day.year, day.month)[1]:
        return dt.date(year, month, last)
    return dt.date(year, month, min(day.day, last))


def _days_30360(a: dt.date, b: dt.date) -> int:
    d1 = min(a.day, 30)
    d2 = b.day
    if d2 == 31 and d1 >= 30:
        d2 = 30
    return 360 * (b.year - a.year) + 30 * (b.month - a.month) + (d2 - d1)


@dataclass(frozen=True)
class Schedule:
    face: float
    coupon_rate: float
    freq: int
    times: tuple[float, ...]
    cashflows: tuple[float, ...]
    accrued_amount: float
    accrued_fraction: float
    day_count: str | None
    settlement: dt.date | None
    maturity: dt.date | None
    last_coupon: dt.date | None
    next_coupon: dt.date | None
    accrued_days: int | None
    days_to_next_coupon: int | None


def regular_schedule(face: float, coupon_rate: float, freq: int, n_periods: int) -> Schedule:
    """Undated bond: ``n_periods`` coupons, the first one a full period away."""
    coupon = face * coupon_rate / freq
    times = tuple(float(k) for k in range(1, n_periods + 1))
    cashflows = tuple(coupon + (face if k == n_periods else 0.0) for k in range(1, n_periods + 1))
    return Schedule(face=face, coupon_rate=coupon_rate, freq=freq, times=times, cashflows=cashflows,
                    accrued_amount=0.0, accrued_fraction=0.0, day_count=None, settlement=None,
                    maturity=None, last_coupon=None, next_coupon=None, accrued_days=None,
                    days_to_next_coupon=None)


def dated_schedule(settlement: dt.date, maturity: dt.date, freq: int, day_count: str,
                   face: float, coupon_rate: float) -> Schedule:
    """Dated bond: cash-flow times, accrued interest and next coupon from the dates.

    Raises ValueError when the maturity is not after settlement or the day count
    is unknown.
    """
    if day_count not in DAY_COUNTS:
        raise ValueError(f"unknown day count {day_count!r}")
    if maturity <= settlement:
        raise ValueError("maturity must be after settlement")
    months = 12 // freq
    candidates = {maturity}
    k = 1
    while True:
        prior = add_months(maturity, -months * k)
        candidates.add(prior)
        if prior <= settlement or k > 2000:
            break
        k += 1
    dates = sorted(candidates)
    last = max(d for d in dates if d <= settlement)
    future = [d for d in dates if d > settlement]
    nxt = future[0]
    period_days = (nxt - last).days
    if day_count == "30/360":
        period_basis = _days_30360(last, nxt)
        accrued_days = _days_30360(last, settlement)
        alpha = accrued_days / period_basis
        w = _days_30360(settlement, nxt) / period_basis
    elif day_count == "act/act":
        accrued_days = (settlement - last).days
        alpha = accrued_days / period_days
        w = (nxt - settlement).days / period_days
    else:
        basis = 360.0 if day_count == "act/360" else 365.0
        accrued_days = (settlement - last).days
        alpha = accrued_days * freq / basis
        w = (nxt - settlement).days * freq / basis
    if day_count in ("act/360", "act/365"):
        # Simple-interest conventions accrue face x coupon x days / basis with no
        # cap at one coupon: a 183-day accrual on a 182.5-day basis is 1.003 coupons.
        # The discount time to the next coupon is not capped either.
        alpha = max(alpha, 0.0)
    else:
        alpha = min(max(alpha, 0.0), 1.0)
        w = min(max(w, 0.0), 1.0) if w > 0 else w
    coupon = face * coupon_rate / freq
    times = tuple(w + j for j in range(len(future)))
    cashflows = tuple(coupon + (face if j == len(future) - 1 else 0.0) for j in range(len(future)))
    return Schedule(
        face=face, coupon_rate=coupon_rate, freq=freq, times=times, cashflows=cashflows,
        accrued_amount=coupon * alpha, accrued_fraction=alpha, day_count=day_count,
        settlement=settlement, maturity=maturity, last_coupon=last, next_coupon=nxt,
        accrued_days=accrued_days, days_to_next_coupon=(nxt - settlement).days,
    )


def dirty_price(schedule: Schedule, yield_annual: float) -> float:
    """Dirty (full) price at an annual yield compounded ``freq`` times a year."""
    per_period = yield_annual / schedule.freq
    if per_period <= -1.0:
        return float("inf")
    return sum(cf / (1.0 + per_period) ** t for t, cf in zip(schedule.times, schedule.cashflows))


def metrics_at(schedule: Schedule, yield_annual: float) -> dict[str, float]:
    """Dirty price, Macaulay and modified duration (years) and convexity (years^2)."""
    per_period = yield_annual / schedule.freq
    pv = 0.0
    weighted_t = 0.0
    weighted_conv = 0.0
    for t, cf in zip(schedule.times, schedule.cashflows):
        disc = (1.0 + per_period) ** t
        pv += cf / disc
        weighted_t += t * cf / disc
        weighted_conv += t * (t + 1.0) * cf / ((1.0 + per_period) ** (t + 2.0))
    macaulay = weighted_t / pv / schedule.freq
    modified = macaulay / (1.0 + per_period)
    convexity = weighted_conv / pv / (schedule.freq ** 2)
    return {"dirty": pv, "macaulay_duration": macaulay, "modified_duration": modified, "convexity": convexity}


def solve_yield(schedule: Schedule, dirty_target: float, *, tol: float = 1e-13,
                max_iter: int = 300) -> float | None:
    """Annual yield at which the dirty price equals ``dirty_target``.

    Bisection on the per-period yield over [-0.99, 20]; the price falls as the
    yield rises, so the bracket is the whole solvable range. None when the target
    lies outside the prices that range can produce.
    """
    if not math.isfinite(dirty_target) or dirty_target <= 0:
        return None
    lo, hi = -0.99, 20.0
    f_lo = dirty_price(schedule, lo * schedule.freq) - dirty_target
    f_hi = dirty_price(schedule, hi * schedule.freq) - dirty_target
    if not (math.isfinite(f_lo) and f_lo > 0 > f_hi):
        return None
    for _ in range(max_iter):
        mid = 0.5 * (lo + hi)
        f_mid = dirty_price(schedule, mid * schedule.freq) - dirty_target
        if abs(f_mid) < tol or (hi - lo) < tol:
            return mid * schedule.freq
        if f_mid > 0:
            lo = mid
        else:
            hi = mid
    return 0.5 * (lo + hi) * schedule.freq


def price_yield_curve(schedule: Schedule, center_yield: float, *, half_range_bp: float = 300.0,
                      step_bp: float = 25.0) -> list[dict[str, float]]:
    """Clean price per 100 face across a yield grid centred on ``center_yield``."""
    rows: list[dict[str, float]] = []
    steps = int(round(half_range_bp / step_bp))
    for k in range(-steps, steps + 1):
        y = center_yield + k * step_bp / 10_000.0
        if y <= -schedule.freq * 0.99:
            continue
        dirty = dirty_price(schedule, y)
        clean = dirty - schedule.accrued_amount
        rows.append({
            "shift_bps": k * step_bp,
            "ytm_pct": y * 100.0,
            "clean_price": clean * 100.0 / schedule.face,
            "dirty_price": dirty * 100.0 / schedule.face,
        })
    return rows
