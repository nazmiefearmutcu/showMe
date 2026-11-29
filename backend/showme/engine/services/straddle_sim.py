"""Short ATM straddle simulator with spot-threshold re-centring (model, not execution).

Pure function, no I/O. The caller supplies real underlying bars (close prices,
ascending) and the real current implied vol from the option chain. Option
values are Black-Scholes prices at that single vol. Because no free provider
gives historical intraday option prices, every P&L figure here is a MODEL
simulation and the result says so; it is never presented as traded prices.

Mechanics (short straddle):
* Open at the first valid bar: sell one call and one put struck at that spot.
* Re-centre when spot moves by ``threshold`` (fraction) from the strike: close the
  straddle at its model value and reopen an ATM straddle at the current spot with
  the time left to expiry.
* Close at the last valid bar.
* Each trade pays ``slippage_pct`` of its premium on entry and exit (per leg).

Gaps are never zeros: bars with a missing or non-positive close are skipped and
counted in ``skipped_bars``. Results with fewer than two valid bars are
``insufficient_bars``.
"""

from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any, Sequence

from showme.engine.services.greeks import bs_call_price, bs_put_price

MODEL_LABEL = (
    "Model simulation: Black-Scholes values at the real current implied vol applied to "
    "real underlying bars. Not historical option prices and not executed fills."
)


def _parse_ts(raw: Any) -> datetime | None:
    """Parse an ISO-8601 bar timestamp; None when it is missing or not a timestamp."""
    if not isinstance(raw, str) or not raw:
        return None
    try:
        stamp = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    # A naive timestamp is read as UTC so aware and naive bars never meet in a comparison.
    return stamp if stamp.tzinfo is not None else stamp.replace(tzinfo=timezone.utc)


def _straddle_value(spot: float, strike: float, t: float, vol: float, r: float, q: float) -> tuple[float, float]:
    """(call, put) model values; at or past expiry the intrinsic values."""
    if t <= 0:
        return max(spot - strike, 0.0), max(strike - spot, 0.0)
    return (
        float(bs_call_price(spot, strike, vol, t, r, q)),
        float(bs_put_price(spot, strike, vol, t, r, q)),
    )


def simulate_short_straddle(
    bars: Sequence[dict[str, Any]],
    *,
    iv: float,
    time_to_expiry_years: float,
    risk_free: float,
    dividend_yield: float,
    threshold: float = 0.01,
    slippage_pct: float = 0.0,
) -> dict[str, Any]:
    """Simulate a short ATM straddle over ``bars`` with re-centring. See module docstring."""
    base: dict[str, Any] = {"model": MODEL_LABEL}
    if not (math.isfinite(iv) and iv > 0):
        return {**base, "status": "no_iv", "reason": "A positive implied vol from the chain is needed.",
                "pnl": [], "trades": [], "summary": None}
    if not (math.isfinite(time_to_expiry_years) and time_to_expiry_years > 0):
        return {**base, "status": "no_expiry", "reason": "Days to expiry must be positive.",
                "pnl": [], "trades": [], "summary": None}
    if not (math.isfinite(threshold) and threshold > 0):
        return {**base, "status": "bad_threshold", "reason": "Re-centre threshold must be above zero.",
                "pnl": [], "trades": [], "summary": None}

    valid: list[tuple[datetime, str, float]] = []
    skipped = 0
    for bar in bars:
        close = bar.get("close")
        ts_raw = bar.get("ts")
        stamp = _parse_ts(ts_raw)
        if stamp is not None and isinstance(close, (int, float)) and math.isfinite(close) and close > 0:
            valid.append((stamp, str(ts_raw), float(close)))
        else:
            skipped += 1
    if len(valid) < 2:
        return {**base, "status": "insufficient_bars", "reason": "At least two valid timestamped underlying bars are needed.",
                "pnl": [], "trades": [], "summary": None, "skipped_bars": skipped}
    if any(valid[i + 1][0] <= valid[i][0] for i in range(len(valid) - 1)):
        return {**base, "status": "unsorted_bars", "reason": "Bars must be in strictly increasing time order.",
                "pnl": [], "trades": [], "summary": None, "skipped_bars": skipped}

    t0 = valid[0][0]
    start_ts, start_spot = valid[0][1], valid[0][2]
    last_ts = valid[-1][1]

    def remaining(stamp: datetime) -> float:
        # Time left to expiry at this bar: the window at the first bar, less elapsed calendar time.
        elapsed = (stamp - t0).total_seconds() / (365.0 * 86400.0)
        return max(time_to_expiry_years - elapsed, 0.0)

    slip = max(slippage_pct, 0.0)
    strike = start_spot
    open_idx = 0
    open_credit = 0.0
    open_cost = 0.0
    realized = 0.0
    total_costs = 0.0
    trades: list[dict[str, Any]] = []
    pnl: list[dict[str, Any]] = []

    call0, put0 = _straddle_value(start_spot, strike, time_to_expiry_years, iv, risk_free, dividend_yield)
    open_credit = call0 + put0
    entry_cost = open_credit * slip * 2
    open_cost += entry_cost
    total_costs += entry_cost

    last_index = len(valid) - 1
    for i, (stamp, ts, spot) in enumerate(valid):
        t_left = remaining(stamp)
        call_v, put_v = _straddle_value(spot, strike, t_left, iv, risk_free, dividend_yield)
        value = call_v + put_v
        unrealized = open_credit - value - open_cost
        is_last = i == last_index
        recentre = not is_last and abs(spot / strike - 1.0) >= threshold
        if is_last or recentre:
            exit_cost = value * slip * 2
            total_costs += exit_cost
            trade_pnl = open_credit - value - open_cost - exit_cost
            realized += trade_pnl
            trades.append({
                "open_ts": valid[open_idx][1],
                "close_ts": ts,
                "strike": round(strike, 6),
                "premium_received": round(open_credit, 6),
                "close_value": round(value, 6),
                "costs": round(open_cost + exit_cost, 6),
                "pnl": round(trade_pnl, 6),
                "reason": ("recentre" if not is_last else ("expiry" if t_left <= 0 else "end_of_bars")),
            })
            pnl.append({"ts": ts, "spot": spot, "cum_pnl": round(realized, 6), "open_pnl": 0.0,
                        "strike": round(strike, 6)})
            if is_last:
                break
            strike = spot
            open_idx = i
            call_n, put_n = _straddle_value(spot, strike, t_left, iv, risk_free, dividend_yield)
            open_credit = call_n + put_n
            open_cost = open_credit * slip * 2
            total_costs += open_cost
            continue
        pnl.append({"ts": ts, "spot": spot, "cum_pnl": round(realized + unrealized, 6),
                    "open_pnl": round(unrealized, 6), "strike": round(strike, 6)})

    cum = [row["cum_pnl"] for row in pnl]
    peak = -math.inf
    max_dd = 0.0
    for v in cum:
        peak = max(peak, v)
        max_dd = max(max_dd, peak - v)
    summary = {
        "start_ts": start_ts,
        "end_ts": last_ts,
        "start_spot": start_spot,
        "iv": iv,
        "threshold": threshold,
        "slippage_pct_per_leg": slip,
        "trades": len(trades),
        "recentres": sum(1 for t in trades if t["reason"] == "recentre"),
        "total_pnl": round(realized, 6),
        "total_costs": round(total_costs, 6),
        "max_drawdown": round(max_dd, 6),
        "skipped_bars": skipped,
    }
    return {**base, "status": "ok", "reason": None, "pnl": pnl, "trades": trades, "summary": summary,
            "skipped_bars": skipped}
