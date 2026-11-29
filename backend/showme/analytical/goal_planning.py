"""Goal and retirement planning math (GOAL).

Pure functions. Accumulation compounds monthly contributions at a monthly rate
derived from the annual return; withdrawals are annual. Inflation is applied to
report real values and to indexing of withdrawals. The Monte Carlo is a
seeded, labelled simulation of lognormal annual returns, not a forecast.
"""

from __future__ import annotations

import math
from typing import Any, Sequence

import numpy as np

MONTHS_PER_YEAR = 12
PERCENTILES = (10, 50, 90)


class PlanInputError(ValueError):
    """Raised for impossible planning inputs (bad ages, negative rates)."""


def monthly_rate(annual: float) -> float:
    if annual <= -1.0:
        raise PlanInputError("annual return must be greater than -100%")
    return (1.0 + annual) ** (1.0 / MONTHS_PER_YEAR) - 1.0


def deflate(value: float, inflation: float, years: float) -> float:
    return value / ((1.0 + inflation) ** years)


def accumulation_path(
    current: float,
    annual_contribution: float,
    years: int,
    annual_return: float,
    contribution_growth: float = 0.0,
) -> list[float]:
    """Nominal balance at the end of each year 0..years (monthly compounding)."""
    if years < 0:
        raise PlanInputError("years must be zero or more")
    rm = monthly_rate(annual_return)
    bal = float(current)
    out = [bal]
    for y in range(years):
        monthly_contrib = annual_contribution * ((1.0 + contribution_growth) ** y) / MONTHS_PER_YEAR
        for _ in range(MONTHS_PER_YEAR):
            bal = bal * (1.0 + rm) + monthly_contrib
        out.append(bal)
    return out


def required_monthly_contribution(
    target_nominal: float,
    current: float,
    years: float,
    annual_return: float,
) -> float:
    """Level monthly contribution that reaches ``target_nominal`` in ``years``; 0 if already funded."""
    n = int(round(years * MONTHS_PER_YEAR))
    if n <= 0:
        if current >= target_nominal:
            return 0.0
        raise PlanInputError("the goal date is now; the target cannot be reached by contributions")
    rm = monthly_rate(annual_return)
    grown = current * (1.0 + rm) ** n
    gap = target_nominal - grown
    if gap <= 0:
        return 0.0
    if abs(rm) < 1e-12:
        return gap / n
    return gap * rm / ((1.0 + rm) ** n - 1.0)


def goal_plan(
    *,
    target: float,
    years: float,
    current: float,
    annual_return: float,
    inflation: float,
    target_is_real: bool,
) -> dict[str, Any]:
    """Goal funding: nominal target, required monthly saving, funded ratio."""
    if years < 0:
        raise PlanInputError("goal years must be zero or more")
    nominal = target * ((1.0 + inflation) ** years) if target_is_real else target
    n = int(round(years * MONTHS_PER_YEAR))
    grown = current * ((1.0 + monthly_rate(annual_return)) ** n)  # value at the goal date, no new saving
    req = required_monthly_contribution(nominal, current, years, annual_return)
    return {
        "target_nominal": nominal,
        "target_real": target if target_is_real else deflate(target, inflation, years),
        "required_monthly": req,
        "value_at_goal_no_new_saving": grown,
        "funded_ratio_no_new_saving": min(grown / nominal, 1.0) if nominal > 0 else None,
        "shortfall_no_new_saving": max(nominal - grown, 0.0),
        "required_annual_return_no_new_saving": required_return_no_new_saving(nominal, current, years),
    }


def required_return_no_new_saving(nominal: float, current: float, years: float) -> float | None:
    """Annual return that grows the current balance to the nominal target with no new saving.

    None when it cannot be defined: no balance to grow, no time, or a non-positive target.
    """
    if not (math.isfinite(nominal) and math.isfinite(current) and math.isfinite(years)):
        return None
    if nominal <= 0 or current <= 0 or years <= 0:
        return None
    return (nominal / current) ** (1.0 / years) - 1.0


def withdrawal_path(
    balance_at_retirement: float,
    years: int,
    annual_return: float,
    initial_real_draw: float,
    inflation: float,
) -> dict[str, Any]:
    """Deterministic drawdown. Year-end draw indexed to inflation. Stops at depletion."""
    bal = float(balance_at_retirement)
    path = [bal]
    depleted_year: int | None = None
    for t in range(1, years + 1):
        draw = initial_real_draw * ((1.0 + inflation) ** (t - 1))
        bal = bal * (1.0 + annual_return) - draw
        if bal <= 0:
            depleted_year = t
            path.append(0.0)
            break
        path.append(bal)
    return {"balances": path, "depleted_year": depleted_year, "success": depleted_year is None}


def deterministic_retirement(
    *,
    current_savings: float,
    annual_contribution: float,
    contribution_growth: float,
    years_to_retire: int,
    years_in_retirement: int,
    withdrawal_rate: float,
    expected_return: float,
    inflation: float,
) -> dict[str, Any]:
    """Accumulation to retirement, then a withdrawal phase at a constant expected return."""
    accum = accumulation_path(current_savings, annual_contribution, years_to_retire, expected_return, contribution_growth)
    at_retire = accum[-1]
    # Year-one draw is a fixed share of the retirement balance; later draws are indexed to inflation.
    first_draw = withdrawal_rate * at_retire
    wd = withdrawal_path(at_retire, years_in_retirement, expected_return, first_draw, inflation)
    return {
        "accumulation": accum,
        "balance_at_retirement": at_retire,
        "real_balance_at_retirement": deflate(at_retire, inflation, years_to_retire),
        "initial_annual_withdrawal_nominal": first_draw,
        "withdrawal": wd,
    }


def monte_carlo(
    *,
    seed: int,
    trials: int,
    current_savings: float,
    annual_contribution: float,
    contribution_growth: float,
    years_to_retire: int,
    years_in_retirement: int,
    withdrawal_rate: float,
    mean_return: float,
    volatility: float,
    inflation: float,
) -> dict[str, Any]:
    """Seeded lognormal simulation. Returns percentile fans and the success probability.

    ``mean_return`` is the compound annual return: annual growth factors are drawn as
    exp(N(ln(1+mean_return), sigma)), so the median path grows at exactly ``mean_return``
    (the same convention as the deterministic path) and zero volatility reproduces it.
    The arithmetic mean of the simulated returns is then (1+mean)*exp(sigma^2/2) - 1.
    Contributions are monthly, as in the deterministic path: a year's contribution
    stream is compounded month by month at the simulated year's rate. The same seed
    always gives the same output.
    """
    if trials < 1:
        raise PlanInputError("trials must be at least 1")
    if volatility < 0:
        raise PlanInputError("volatility must be zero or more")
    if mean_return <= -1.0:
        raise PlanInputError("mean return must be greater than -100%")
    total = years_to_retire + years_in_retirement
    rng = np.random.default_rng(seed)
    sigma = float(volatility)
    mu_log = math.log1p(mean_return)
    shocks = rng.normal(mu_log, sigma, size=(trials, total))
    rets = np.exp(shocks) - 1.0

    bal = np.full(trials, float(current_savings))
    fan: list[list[float]] = [bal.copy().tolist()]
    alive = np.ones(trials, dtype=bool)
    draw_nominal = np.zeros(trials)
    for t in range(total):
        if t < years_to_retire:
            year_contribution = annual_contribution * ((1.0 + contribution_growth) ** t)
            # Year-end value of twelve end-of-month contributions of year_contribution/12 at the
            # simulated annual rate r: (year_contribution/12) * r / m, with m the monthly rate.
            monthly = (1.0 + rets[:, t]) ** (1.0 / MONTHS_PER_YEAR) - 1.0
            safe_m = np.where(np.abs(monthly) < 1e-12, 1.0, monthly)
            annuity = np.where(np.abs(monthly) < 1e-12, float(MONTHS_PER_YEAR), rets[:, t] / safe_m)
            bal = bal * (1.0 + rets[:, t]) + (year_contribution / MONTHS_PER_YEAR) * annuity
        else:
            if t == years_to_retire:
                draw_nominal = withdrawal_rate * bal
            k = t - years_to_retire
            bal = bal * (1.0 + rets[:, t]) - draw_nominal * ((1.0 + inflation) ** k)
            bal = np.where(alive & (bal > 0), bal, 0.0)
        alive = alive & (bal > 0)
        fan.append(bal.copy().tolist())

    arr = np.asarray(fan)  # shape (total+1, trials)
    bands = []
    for t in range(total + 1):
        col = arr[t]
        bands.append({
            "year": t,
            **{f"p{p}": float(np.percentile(col, p)) for p in PERCENTILES},
        })
    terminal = arr[-1]
    success = float(np.mean(alive)) if total > 0 else 1.0
    return {
        "seed": seed,
        "trials": trials,
        "bands": bands,
        "success_probability": success,
        "terminal_nominal": {f"p{p}": float(np.percentile(terminal, p)) for p in PERCENTILES},
        "terminal_real": {
            f"p{p}": float(np.percentile(terminal, p) / ((1.0 + inflation) ** total)) for p in PERCENTILES
        },
        "depleted_share": 1.0 - success,
    }


def historical_assumptions(annual_returns: Sequence[float]) -> dict[str, float | None]:
    """CAGR and annualised volatility from a sequence of calendar-year returns (decimal)."""
    vals = [float(x) for x in annual_returns if x is not None and math.isfinite(float(x))]
    if len(vals) < 3:
        return {"cagr": None, "volatility": None, "years": len(vals)}
    growth = 1.0
    for r in vals:
        growth *= 1.0 + r
    cagr = growth ** (1.0 / len(vals)) - 1.0
    mean = sum(vals) / len(vals)
    var = sum((r - mean) ** 2 for r in vals) / (len(vals) - 1)
    return {"cagr": cagr, "volatility": math.sqrt(var), "years": len(vals)}


NAV_TRADING_DAYS = 252
NAV_MIN_RETURNS = 60


def nav_historical_assumptions(
    growth: float | None,
    years: float,
    daily_returns: Sequence[float],
    *,
    min_years: float = 1.0,
) -> dict[str, Any]:
    """CAGR and annualised volatility of a portfolio NAV (time-weighted, price-only).

    ``growth`` is the chain-linked index value over the window divided by its base (1.0 = flat);
    ``years`` the calendar span of that window. Volatility is the sample standard deviation of
    one-session returns times sqrt(252); returns spanning a gap must already be excluded by the caller.
    Too short a history yields null assumptions and a reason, never a guess.
    """
    rets = [float(x) for x in daily_returns if x is not None and math.isfinite(float(x))]
    out: dict[str, Any] = {"cagr": None, "volatility": None, "years": round(float(years or 0.0), 4),
                           "observations": len(rets), "reason": None}
    if growth is None or not math.isfinite(growth) or growth <= 0:
        out["reason"] = "the portfolio NAV has no positive value to compound"
        return out
    if years < min_years:
        out["reason"] = f"the portfolio NAV spans {years:.2f} years; at least {min_years:g} needed"
        return out
    out["cagr"] = growth ** (1.0 / years) - 1.0
    if len(rets) >= NAV_MIN_RETURNS:
        mean = sum(rets) / len(rets)
        var = sum((r - mean) ** 2 for r in rets) / (len(rets) - 1)
        out["volatility"] = math.sqrt(var) * math.sqrt(NAV_TRADING_DAYS)
    else:
        out["reason"] = f"only {len(rets)} daily return(s); at least {NAV_MIN_RETURNS} needed for volatility"
    return out


__all__ = [
    "PlanInputError",
    "nav_historical_assumptions",
    "required_return_no_new_saving",
    "accumulation_path",
    "deterministic_retirement",
    "goal_plan",
    "historical_assumptions",
    "monte_carlo",
    "monthly_rate",
    "required_monthly_contribution",
    "withdrawal_path",
]
