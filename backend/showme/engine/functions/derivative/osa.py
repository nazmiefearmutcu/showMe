"""OSA helpers: strategy analytics on top of the Black-Scholes-Merton pricer.

Pure functions only (no I/O, no network). ``_stubs.OSAFunction`` calls them to
add the strategy ribbon fields (net Greeks, probability of profit, margin
estimate) and the target-day P&L curve. Every value here is a model output:
callers must label it as such and must receive ``None`` (never a zero) when a
figure cannot be computed honestly.

Units: all per-share figures are per one unit of the underlying. Theta is per
calendar day, vega is per 1 vol point, matching ``ovme._bs_price``. A listed
contract covers 100 shares; the UI states that multiplier where it matters.
"""

from __future__ import annotations

import math
from typing import Any, Callable, Sequence

from showme.engine.functions.derivative.ovme import _bs_price

# Share multiplier of a listed equity option contract (stated, not assumed silently).
CONTRACT_MULTIPLIER = 100


def _norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def zero_crossings(spots: Sequence[float], pnls: Sequence[float]) -> list[float]:
    """Breakevens: one point per sign change of a P&L curve.

    A strict sign change between two adjacent non-zero points is linearly
    interpolated. A run of exact zeros between two opposite-signed non-zero
    points is one breakeven at the first zero of the run (never one per zero
    point). A curve that only touches zero, or stays on one side, has none.
    """
    out: list[float] = []
    n = min(len(spots), len(pnls))
    last: tuple[float, float] | None = None  # last finite non-zero (x, y)
    zero_start: float | None = None  # x of the first zero after ``last``
    for i in range(n):
        x, y = spots[i], pnls[i]
        if not (math.isfinite(x) and math.isfinite(y)):
            last, zero_start = None, None
            continue
        if y == 0:
            if last is not None and zero_start is None:
                zero_start = x
            continue
        if last is not None and (last[1] < 0) != (y < 0):
            if zero_start is not None:
                out.append(zero_start)
            else:
                x1, y1 = last
                t = abs(y1) / (abs(y1) + abs(y))
                out.append(x1 + (x - x1) * t)
        last, zero_start = (x, y), None
    return out


def weighted_vol(legs: Sequence[dict[str, Any]]) -> float | None:
    """Quantity-weighted average of the leg implied vols (the POP sigma).

    Returns None when no leg carries a finite positive vol or total quantity is 0.
    """
    total_qty = 0.0
    acc = 0.0
    for leg in legs:
        qty = abs(float(leg.get("qty") or 0.0))
        vol = leg.get("vol")
        if not isinstance(vol, (int, float)) or not math.isfinite(float(vol)) or float(vol) <= 0:
            return None
        total_qty += qty
        acc += qty * float(vol)
    if total_qty <= 0:
        return None
    return acc / total_qty


def probability_of_profit(
    spot: float,
    breakevens: Sequence[float],
    pnl_at: Callable[[float], float],
    *,
    sigma: float,
    horizon_years: float,
    rate: float,
    div_yield: float,
) -> float | None:
    """Risk-neutral lognormal probability that the expiry P&L is positive.

    The terminal price is lognormal: ln(S_T / S) ~ N((r - q - sigma^2/2) T, sigma^2 T).
    The profit set is the union of intervals between breakevens where the
    expiry P&L is positive. Returns None when the inputs are not finite or the
    model cannot be evaluated (no lognormal mass information without sigma).
    """
    if not (math.isfinite(spot) and spot > 0 and math.isfinite(sigma) and sigma > 0):
        return None
    if not (math.isfinite(horizon_years) and horizon_years > 0):
        return None
    s_total = sigma * math.sqrt(horizon_years)
    drift = (rate - div_yield - 0.5 * sigma * sigma) * horizon_years

    def cdf_price(x: float) -> float:
        if x <= 0:
            return 0.0
        return _norm_cdf((math.log(x / spot) - drift) / s_total)

    edges = sorted({b for b in breakevens if math.isfinite(b) and b > 0})
    bounds = [0.0, *edges, math.inf]
    prob = 0.0
    for lo, hi in zip(bounds, bounds[1:]):
        if hi == math.inf:
            mid = max(lo * 1.5, spot * 1.5)
        elif lo == 0.0:
            mid = hi * 0.5
        else:
            mid = (lo + hi) / 2.0
        pnl_mid = pnl_at(mid)
        if not math.isfinite(pnl_mid):
            return None
        if pnl_mid > 0:
            prob += cdf_price(hi) - cdf_price(lo)
    return min(max(prob, 0.0), 1.0)


def net_greeks(legs: Sequence[dict[str, Any]], spot: float, rate: float, div_yield: float) -> dict[str, float | None]:
    """Net delta, gamma, theta (per day) and vega (per vol point) per share.

    Each leg is priced at its own strike, expiry and vol at the current spot,
    then weighted by its signed quantity. Returns None for every Greek when a
    leg cannot be priced (the gap is shown, never a zero).
    """
    totals = {"delta": 0.0, "gamma": 0.0, "theta": 0.0, "vega": 0.0}
    for leg in legs:
        res = _bs_price(
            spot,
            float(leg["strike"]),
            float(leg["expiry_years"]),
            rate,
            float(leg["vol"]),
            div_yield,
            leg["type"] == "CALL",
        )
        if res.get("error") or not float(leg["vol"]) > 0 or not float(leg["expiry_years"]) > 0:
            # _bs_price returns intrinsic values (no error) for sigma <= 0 or T <= 0;
            # those are not Black-Scholes Greeks, so the honest answer is a gap.
            return {k: None for k in totals}
        qty = float(leg["qty"])
        for key in totals:
            value = float(res[key])
            if not math.isfinite(value):
                return {k: None for k in totals}
            totals[key] += qty * value
    return totals


def target_day_curve(
    spots: Sequence[float],
    leg_terms: Sequence[tuple[float, float, float, str, float]],
    *,
    days_ahead: float,
    net_debit: float,
    rate: float,
    div_yield: float,
) -> list[float]:
    """P&L at ``days_ahead`` calendar days from now, for each spot.

    ``leg_terms`` are (strike, signed qty, expiry years, type, vol). Each leg is
    marked by Black-Scholes at its remaining time (T - days_ahead); a leg that
    has expired by then is valued at intrinsic. The debit is compounded to the
    target day exactly as the expiry curve compounds it to the first expiry.
    """
    tau = days_ahead / 365.0
    fv_debit = net_debit * math.exp(rate * tau)
    out: list[float] = []
    for s in spots:
        value = 0.0
        for strike, qty, t_leg, opt_type, vol in leg_terms:
            remaining = t_leg - tau
            if remaining <= 1e-12:
                intrinsic = max(s - strike, 0.0) if opt_type == "CALL" else max(strike - s, 0.0)
                value += qty * intrinsic
            else:
                price = _bs_price(s, strike, remaining, rate, vol, div_yield, opt_type == "CALL")["price"]
                value += qty * price
        out.append(value - fv_debit)
    return out


def parse_target_days(raw: Any, horizon_years: float) -> tuple[float | None, str]:
    """A target-day offset in [0, first-expiry days]: ``(days, reason)``.

    Returns ``(None, reason)`` for a missing, non-numeric or out-of-range value.
    A missing value is not an error: the target curve is simply not requested.
    """
    if raw is None:
        return None, "target day not requested"
    if isinstance(raw, bool):
        return None, "target_days must be a number of days"
    try:
        days = float(raw)
    except (TypeError, ValueError):
        return None, f"target_days must be a number of days, got {raw!r}"
    if not math.isfinite(days) or days < 0:
        return None, "target_days must be a finite number >= 0"
    max_days = horizon_years * 365.0
    if days > max_days + 1e-9:
        return None, f"target_days {days:g} is past the first expiry ({max_days:.1f} days)"
    return days, ""


def margin_estimate(
    legs: Sequence[dict[str, Any]],
    *,
    net_debit: float,
    max_loss: float | None,
    max_loss_bounded: bool,
) -> dict[str, Any]:
    """Margin estimate with its method stated. Never a broker figure.

    * All long legs: the premium paid is the cash requirement (``net_debit``).
    * Every short option covered by a long option of the same type (a defined-risk
      spread or condor): the maximum loss on the visible grid, when it is bounded.
    * Anything else (a naked short option, or an unbounded loss): no estimate,
      with the reason. The broker's own margin rules apply and are not replicated.
    """
    if all(float(leg["qty"]) > 0 for leg in legs):
        return {
            "value": max(net_debit, 0.0),
            "method": "premium paid (all legs long)",
            "reason": None,
        }
    if not max_loss_bounded or max_loss is None or not math.isfinite(max_loss):
        return {
            "value": None,
            "method": None,
            "reason": "loss is not bounded on the visible grid; no defined-risk margin estimate",
        }
    if _shorts_covered(legs):
        return {
            "value": abs(min(max_loss, 0.0)),
            "method": "defined-risk: maximum loss on the visible grid (each short option type has at least as much long quantity of that type)",
            "reason": None,
        }
    return {
        "value": None,
        "method": None,
        "reason": "a short option is not covered by a long option of the same type (naked); broker margin rules apply and are not estimated",
    }


def _shorts_covered(legs: Sequence[dict[str, Any]]) -> bool:
    """Quantity cover check: for each type, the long quantity must be at least
    the short quantity. A long option of the same type bounds the loss from a
    short one (for example a short 100 call with a long 110 call is a bear
    call spread), so the grid maximum loss is the defined-risk figure."""
    for opt_type in ("CALL", "PUT"):
        long_qty = sum(float(leg["qty"]) for leg in legs if leg["type"] == opt_type and float(leg["qty"]) > 0)
        short_qty = -sum(float(leg["qty"]) for leg in legs if leg["type"] == opt_type and float(leg["qty"]) < 0)
        if short_qty > long_qty + 1e-12:
            return False
    return True
