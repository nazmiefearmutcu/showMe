"""Shared return statistics and the fee layer for a periodic return series.

One implementation serves both the ALTV hedge-fund analyser and the PERF pane's
fee-adjusted view, so the two agree to the last digit on the same input.

Conventions (monthly series):

* ``series_stats`` returns CAGR, annualised volatility (sample std x sqrt(12)),
  Sharpe (mean x 12 minus the risk-free rate, over volatility) and the maximum
  drawdown of the compounded curve, starting from 1.0 before the first return.
  A statistic that cannot be computed is ``None``, never zero.
* ``fee_schedule`` charges a management fee monthly on opening NAV (annual rate
  / 12) and a performance fee on NAV above the high-water mark (when enabled),
  or on any positive monthly gain (when the high-water mark is off). This is an
  accrual model; annual crystallisation would give different numbers.
* ``gross_vs_net`` assembles both series, the statistics on each and the fee
  drag per statistic (gross minus net).
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np


def series_stats(returns: list[float], rf_annual: float) -> dict[str, float | None]:
    n = len(returns)
    if n == 0:
        return {"cagr": None, "volatility": None, "sharpe": None, "max_drawdown": None}
    nav = np.cumprod(1.0 + np.asarray(returns, dtype=float))
    cagr = float(nav[-1] ** (12.0 / n) - 1.0) if nav[-1] > 0 else -1.0
    vol = float(np.std(returns, ddof=1) * math.sqrt(12)) if n > 1 else None
    excess = float(np.mean(returns)) * 12.0 - rf_annual
    sharpe = excess / vol if vol else None
    curve = np.concatenate([[1.0], nav])
    peak = np.maximum.accumulate(curve)
    mdd = float(np.min(curve / peak - 1.0))
    return {"cagr": cagr, "volatility": vol, "sharpe": sharpe, "max_drawdown": mdd}


def fee_schedule(
    gross: list[float],
    *,
    management_fee: float,
    performance_fee: float,
    high_water_mark: bool = True,
) -> dict[str, Any]:
    """Apply fees to a gross monthly series. Fee rates are decimals (0.02 = 2%)."""
    nav = 1.0
    hwm = 1.0
    wiped_out = False
    net: list[float] = []
    perf_paid: list[float] = []
    mgmt_paid: list[float] = []
    for g in gross:
        opening = nav
        if opening <= 0.0:
            # Capital is gone: a fund cannot owe more than its NAV, so later months carry no return.
            net.append(-1.0)
            perf_paid.append(0.0)
            mgmt_paid.append(0.0)
            continue
        pre_fee = opening * (1.0 + g)
        mgmt = opening * management_fee / 12.0
        after_mgmt = pre_fee - mgmt
        if after_mgmt <= 0.0:
            # The management fee and the loss exhaust the NAV: the net NAV is floored at zero.
            wiped_out = True
            net.append(-1.0)
            perf_paid.append(0.0)
            mgmt_paid.append(mgmt)
            nav = 0.0
            continue
        base = hwm if high_water_mark else opening
        fee = performance_fee * max(0.0, after_mgmt - base)
        new_nav = after_mgmt - fee
        net.append(new_nav / opening - 1.0)
        perf_paid.append(fee)
        mgmt_paid.append(mgmt)
        nav = new_nav
        hwm = max(hwm, nav)
    return {
        "net_returns": net,
        "performance_fees": perf_paid,
        "management_fees": mgmt_paid,
        "ending_nav_net": nav,
        "wiped_out": wiped_out,
    }


def gross_vs_net(
    gross: list[float],
    *,
    management_fee: float,
    performance_fee: float,
    risk_free_rate: float,
    high_water_mark: bool = True,
) -> dict[str, Any]:
    """Gross and net statistics, the fee drag per statistic and the fee totals."""
    fees = fee_schedule(
        gross,
        management_fee=management_fee,
        performance_fee=performance_fee,
        high_water_mark=high_water_mark,
    )
    gross_stats = series_stats(gross, risk_free_rate)
    if fees["wiped_out"]:
        # Net statistics over a series that ends in a total loss are not meaningful: gaps, not numbers.
        net_stats = {key: None for key in gross_stats}
    else:
        net_stats = series_stats(fees["net_returns"], risk_free_rate)
    drag = {
        key: (gross_stats[key] - net_stats[key])
        if gross_stats[key] is not None and net_stats[key] is not None
        else None
        for key in gross_stats
    }
    return {
        "observations": len(gross),
        "gross": gross_stats,
        "net": net_stats,
        "fee_drag": drag,
        "total_performance_fees": float(sum(fees["performance_fees"])),
        "total_management_fees": float(sum(fees["management_fees"])),
        "ending_nav_gross": float(np.prod([1.0 + g for g in gross])),
        "ending_nav_net": fees["ending_nav_net"],
        "net_returns": fees["net_returns"],
        "high_water_mark": bool(high_water_mark),
        "net_wiped_out": bool(fees["wiped_out"]),
        "short_history": len(gross) < 12,
    }


__all__ = ["series_stats", "fee_schedule", "gross_vs_net"]
