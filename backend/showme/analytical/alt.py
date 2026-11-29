"""Alternatives analytics: startup valuation, private-fund returns, hedge-fund
fee drag and real-estate cash flows.

Like ``mna.py`` these are pure functions over explicit user inputs. Missing
inputs raise :class:`showme.analytical.mna.InputError`; uncomputable values are
returned as ``None``.
"""

from __future__ import annotations

import math
import statistics
from datetime import date
from typing import Any

import numpy as np

from showme.analytical.mna import InputError, annuity_payment, num, optional_num, xirr


# --------------------------------------------------------------------------- #
# Startup valuation
# --------------------------------------------------------------------------- #

BERKUS_FACTORS = ("sound_idea", "prototype", "quality_management",
                  "strategic_relationships", "product_rollout_sales")

RISK_FACTORS = ("management", "stage", "legislation", "manufacturing", "sales_channel",
                "funding", "competition", "technology", "litigation", "international",
                "reputation", "exit")

SCORECARD_FACTORS = ("team", "size_of_opportunity", "product", "competitive_environment",
                     "marketing_sales", "need_for_additional_investment", "other")


def vc_method(p: dict[str, Any]) -> dict[str, Any]:
    """Venture-capital method: discount the exit value at the required return."""
    exit_value = num(p, "exit_value", lo=0.0, allow_zero=False)
    years = num(p, "years_to_exit", lo=0.0, allow_zero=False)
    target = num(p, "target_return", lo=0.0, allow_zero=False)
    investment = num(p, "investment", lo=0.0, allow_zero=False)
    retention = num(p, "retention", lo=0.0, hi=1.0, allow_zero=False)
    roi = (1.0 + target) ** years
    post = exit_value * retention / roi
    return {
        "method": "vc_method",
        "post_money": post,
        "pre_money": post - investment,
        "ownership_pct": investment / post if post > 0 else None,
        "required_multiple_x": roi,
        "inputs": {"exit_value": exit_value, "years_to_exit": years, "target_return": target,
                   "investment": investment, "retention": retention},
    }


def berkus(p: dict[str, Any]) -> dict[str, Any]:
    """Berkus method: five factors, each scored 0-1 against a per-factor maximum."""
    max_each = optional_num(p, "max_per_factor")
    if max_each is None:
        # Berkus standard maximum of $500k, expressed in $m like every other method
        # in this module (the UI and the consensus are both in $m).
        max_each = 0.5
    if max_each <= 0:
        raise InputError("'max_per_factor' must be positive (in $m).")
    scores = p.get("berkus_scores") or {}
    if not isinstance(scores, dict):
        raise InputError("'berkus_scores' must be an object keyed by factor.")
    missing = [f for f in BERKUS_FACTORS if scores.get(f) in (None, "")]
    if missing:
        return {"method": "berkus", "pre_money": None, "status": "insufficient_input",
                "reason": f"missing factor scores: {', '.join(missing)}"}
    total = 0.0
    for f in BERKUS_FACTORS:
        s = float(scores[f])
        if not 0.0 <= s <= 1.0:
            raise InputError(f"berkus factor '{f}' must be between 0 and 1.")
        total += s * max_each
    return {"method": "berkus", "pre_money": total, "post_money": None, "status": "ok",
            "max_per_factor": max_each, "reason": None}


def scorecard(p: dict[str, Any]) -> dict[str, Any]:
    """Scorecard method: benchmark pre-money scaled by weighted factor ratings."""
    benchmark = num(p, "benchmark_pre_money", lo=0.0, allow_zero=False)
    weights = p.get("scorecard_weights") or {}
    ratings = p.get("scorecard_ratings") or {}
    if not isinstance(weights, dict) or not isinstance(ratings, dict):
        raise InputError("'scorecard_weights' and 'scorecard_ratings' must be objects.")
    missing_w = [f for f in SCORECARD_FACTORS if weights.get(f) in (None, "")]
    missing_r = [f for f in SCORECARD_FACTORS if ratings.get(f) in (None, "")]
    if missing_w or missing_r:
        return {"method": "scorecard", "pre_money": None, "status": "insufficient_input",
                "reason": "missing weights: " + (", ".join(missing_w) or "none")
                + "; missing ratings: " + (", ".join(missing_r) or "none")}
    w_sum = sum(float(weights[f]) for f in SCORECARD_FACTORS)
    if abs(w_sum - 1.0) > 1e-6:
        raise InputError(f"scorecard weights must sum to 1 (got {w_sum:.4f}).")
    score = 0.0
    for f in SCORECARD_FACTORS:
        r = float(ratings[f])
        if r < 0:
            raise InputError(f"scorecard rating '{f}' must be >= 0.")
        score += float(weights[f]) * r
    return {"method": "scorecard", "pre_money": benchmark * score, "status": "ok",
            "relative_score": score, "reason": None}


def first_chicago(p: dict[str, Any]) -> dict[str, Any]:
    """First Chicago: probability-weighted exit scenarios discounted at the target return."""
    scenarios = p.get("scenarios")
    target = num(p, "target_return", lo=0.0, allow_zero=False)
    investment = optional_num(p, "investment")
    if not isinstance(scenarios, list) or not scenarios:
        raise InputError("'scenarios' must be a non-empty list of {name, probability, exit_value, years}.")
    total_p = 0.0
    weighted = 0.0
    rows = []
    for i, s in enumerate(scenarios):
        if not isinstance(s, dict):
            raise InputError(f"scenario {i + 1} must be an object.")
        prob = num(s, "probability", lo=0.0, hi=1.0)
        exit_v = num(s, "exit_value", lo=0.0)
        yrs = num(s, "years", lo=0.0)
        pv = exit_v / (1.0 + target) ** yrs
        total_p += prob
        weighted += prob * pv
        rows.append({"name": str(s.get("name") or f"scenario {i + 1}"), "probability": prob,
                     "exit_value": exit_v, "years": yrs, "pv": pv})
    if abs(total_p - 1.0) > 1e-6:
        raise InputError(f"scenario probabilities must sum to 1 (got {total_p:.4f}).")
    post = weighted
    return {"method": "first_chicago", "post_money": post,
            "pre_money": post - investment if investment is not None else None,
            "ownership_pct": investment / post if (investment is not None and post > 0) else None,
            "status": "ok", "scenarios": rows, "reason": None}


def risk_factor_summation(p: dict[str, Any]) -> dict[str, Any]:
    """Risk-factor summation: base pre-money adjusted by 12 factors of -2..+2 steps."""
    base = num(p, "base_pre_money", lo=0.0, allow_zero=False)
    step = num(p, "risk_step", lo=0.0, allow_zero=False)
    ratings = p.get("risk_ratings") or {}
    if not isinstance(ratings, dict):
        raise InputError("'risk_ratings' must be an object keyed by factor.")
    missing = [f for f in RISK_FACTORS if ratings.get(f) in (None, "")]
    if missing:
        return {"method": "risk_factor_summation", "pre_money": None, "status": "insufficient_input",
                "reason": f"missing risk ratings: {', '.join(missing)}"}
    adj = 0.0
    for f in RISK_FACTORS:
        r = num(ratings, f, lo=-2.0, hi=2.0)
        adj += r * step
    return {"method": "risk_factor_summation", "pre_money": base + adj, "status": "ok",
            "adjustment": adj, "reason": None}


def startup_consensus(p: dict[str, Any]) -> dict[str, Any]:
    """Run every method that has its inputs, report the range and the required exit multiple."""
    results: list[dict[str, Any]] = []
    if p.get("vc"):
        results.append({**vc_method(p["vc"]), "status": "ok"})
    else:
        results.append({"method": "vc_method", "pre_money": None, "status": "not_requested",
                        "reason": "VC method inputs not provided."})
    results.append(berkus(p.get("berkus") or {}) if p.get("berkus") else
                   {"method": "berkus", "pre_money": None, "status": "not_requested",
                    "reason": "Berkus inputs not provided."})
    results.append(scorecard(p.get("scorecard") or {}) if p.get("scorecard") else
                   {"method": "scorecard", "pre_money": None, "status": "not_requested",
                    "reason": "Scorecard inputs not provided."})
    results.append(first_chicago(p.get("first_chicago") or {}) if p.get("first_chicago") else
                   {"method": "first_chicago", "pre_money": None, "status": "not_requested",
                    "reason": "First Chicago inputs not provided."})
    results.append(risk_factor_summation(p.get("risk_factor") or {}) if p.get("risk_factor") else
                   {"method": "risk_factor_summation", "pre_money": None, "status": "not_requested",
                    "reason": "Risk-factor inputs not provided."})
    values = [r["pre_money"] for r in results if r.get("status") == "ok" and r.get("pre_money") is not None]
    consensus = None
    if values:
        consensus = {"low": min(values), "median": statistics.median(values), "high": max(values),
                     "methods_used": len(values)}
    required_multiple = None
    req = p.get("required_exit")
    if isinstance(req, dict) and consensus is not None:
        metric = num(req, "exit_metric", lo=0.0, allow_zero=False)
        target = num(req, "target_return", lo=0.0)
        years = num(req, "years_to_exit", lo=0.0)
        investment = optional_num(req, "investment")
        retention = optional_num(req, "retention")
        if retention is not None and not 0.0 < retention <= 1.0:
            raise InputError("'retention' in required_exit must be in (0, 1].")
        # VC method: exit = post-money x (1 + target)^years / retention. Post-money is the
        # consensus median pre-money plus the investment when the investment is given.
        # Without the investment the pre-money median is used, a lower bound on the need.
        if investment is not None:
            post_money = consensus["median"] + investment
            basis = "consensus median post-money (pre-money plus investment) grown at target return"
        else:
            post_money = consensus["median"]
            basis = ("consensus median pre-money grown at target return; no investment given, "
                     "so this is a lower bound on the required post-money exit")
        exit_value_needed = post_money * (1.0 + target) ** years / (retention or 1.0)
        required_multiple = {"required_exit_multiple_x": exit_value_needed / metric,
                             "required_exit_value": exit_value_needed,
                             "basis": basis}
    return {"methods": results, "consensus_pre_money": consensus, "required_exit": required_multiple}


# --------------------------------------------------------------------------- #
# Private capital (LP view)
# --------------------------------------------------------------------------- #

def _iso(value: Any, key: str) -> date:
    try:
        return date.fromisoformat(str(value)[:10])
    except (TypeError, ValueError):
        raise InputError(f"{key}: date must be ISO YYYY-MM-DD (got {value!r}).") from None


def private_capital(p: dict[str, Any]) -> dict[str, Any]:
    """IRR and multiples from dated LP cash flows plus the current NAV.

    Sign convention: contributions are negative, distributions positive. Rows
    without a valid date or a non-zero numeric amount are rejected, never dated
    by guess.
    """
    raw = p.get("cash_flows")
    if not isinstance(raw, list) or not raw:
        raise InputError("'cash_flows' must be a non-empty list of {date, amount}.")
    flows: list[tuple[date, float]] = []
    for i, row in enumerate(raw):
        if not isinstance(row, dict):
            raise InputError(f"cash flow {i + 1} must be an object.")
        d = _iso(row.get("date"), f"cash flow {i + 1}")
        amount = num(row, "amount", allow_zero=False)
        flows.append((d, amount))
    flows.sort(key=lambda x: x[0])
    paid_in = -sum(a for _, a in flows if a < 0)
    distributions = sum(a for _, a in flows if a > 0)
    nav_row = p.get("nav")
    nav_value = None
    nav_date = None
    if isinstance(nav_row, dict):
        nav_date = _iso(nav_row.get("date"), "nav")
        nav_value = num(nav_row, "value", lo=0.0)
        if nav_date < flows[-1][0]:
            raise InputError("nav date must not precede the last cash flow.")
    if paid_in <= 0:
        raise InputError("no contributions (negative amounts) found; paid-in capital is zero.")
    residual = nav_value if nav_value is not None else None
    irr_flows = list(flows)
    if residual is not None:
        irr_flows.append((nav_date, residual))  # type: ignore[arg-type]
    irr = xirr(irr_flows)
    tvpi = (distributions + residual) / paid_in if residual is not None else None
    dpi = distributions / paid_in
    rvpi = residual / paid_in if residual is not None else None
    ladder = []
    running = 0.0
    for d, a in flows:
        running += a
        ladder.append({"date": d.isoformat(), "amount": a, "cumulative_net": running})
    return {
        "paid_in": paid_in,
        "distributions": distributions,
        "nav": residual,
        "nav_date": nav_date.isoformat() if nav_date else None,
        "irr": irr,
        "tvpi_x": tvpi,
        "dpi_x": dpi,
        "rvpi_x": rvpi,
        "ladder": ladder,
        "rule": "IRR uses ACT/365 dated flows; NAV is treated as a terminal distribution at its date.",
    }


# --------------------------------------------------------------------------- #
# Hedge fund: gross vs net of fees
# --------------------------------------------------------------------------- #

def _stats(returns: list[float], rf_annual: float) -> dict[str, float | None]:
    n = len(returns)
    if n == 0:
        return {"cagr": None, "volatility": None, "sharpe": None, "max_drawdown": None}
    nav = np.cumprod(1.0 + np.asarray(returns))
    cagr = float(nav[-1] ** (12.0 / n) - 1.0) if nav[-1] > 0 else -1.0
    vol = float(np.std(returns, ddof=1) * math.sqrt(12)) if n > 1 else None
    excess = float(np.mean(returns)) * 12.0 - rf_annual
    sharpe = excess / vol if vol else None
    peak = np.maximum.accumulate(np.concatenate([[1.0], nav]))
    curve = np.concatenate([[1.0], nav])
    mdd = float(np.min(curve / peak - 1.0))
    return {"cagr": cagr, "volatility": vol, "sharpe": sharpe, "max_drawdown": mdd}


def hedge_fund_fees(p: dict[str, Any]) -> dict[str, Any]:
    """Gross and net monthly returns after management and performance fees with a high-water mark.

    Management fee accrues monthly on opening NAV (annual rate / 12). The
    performance fee is charged monthly on NAV above the high-water mark, and the
    high-water mark then moves to the net NAV. This is an accrual model; an
    annual crystallisation schedule would produce different numbers.
    """
    raw = p.get("monthly_returns")
    if not isinstance(raw, list) or not raw:
        raise InputError("'monthly_returns' must be a non-empty list of decimal monthly returns.")
    gross = []
    for i, r in enumerate(raw):
        try:
            v = float(r)
        except (TypeError, ValueError):
            raise InputError(f"monthly return {i + 1} is not a number.") from None
        if not math.isfinite(v) or v <= -1.0:
            raise InputError(f"monthly return {i + 1} must be finite and greater than -100%.")
        gross.append(v)
    mgmt = num(p, "management_fee", lo=0.0, hi=0.2)
    perf = num(p, "performance_fee", lo=0.0, hi=1.0)
    rf = num(p, "risk_free_rate", lo=-0.1, hi=0.5)
    nav = 1.0
    hwm = 1.0
    net = []
    perf_paid = []
    for g in gross:
        pre_fee = nav * (1.0 + g)
        after_mgmt = pre_fee - nav * mgmt / 12.0
        fee = perf * max(0.0, after_mgmt - hwm)
        new_nav = after_mgmt - fee
        net.append(new_nav / nav - 1.0)
        perf_paid.append(fee)
        nav = new_nav
        hwm = max(hwm, nav)
    gross_stats = _stats(gross, rf)
    net_stats = _stats(net, rf)
    drag = {k: (gross_stats[k] - net_stats[k]) if gross_stats[k] is not None and net_stats[k] is not None else None
            for k in gross_stats}
    return {
        "observations": len(gross),
        "gross": gross_stats,
        "net": net_stats,
        "fee_drag": drag,
        "total_performance_fees": sum(perf_paid),
        "ending_nav_gross": float(np.prod([1 + g for g in gross])),
        "ending_nav_net": nav,
        "short_history": len(gross) < 12,
        "net_returns": net,
    }


# --------------------------------------------------------------------------- #
# Real estate
# --------------------------------------------------------------------------- #

def _lines(raw: Any, key: str) -> list[tuple[str, float]]:
    if raw in (None, ""):
        return []
    if not isinstance(raw, list):
        raise InputError(f"'{key}' must be a list of {{name, annual}} lines.")
    out = []
    for i, row in enumerate(raw):
        if not isinstance(row, dict):
            raise InputError(f"{key} line {i + 1} must be an object.")
        out.append((str(row.get("name") or f"{key} {i + 1}"), num(row, "annual", lo=0.0)))
    return out


def real_estate(p: dict[str, Any]) -> dict[str, Any]:
    """Direct-property NOI, going-in cap rate, DCF value, loan schedule and cash-on-cash."""
    price = num(p, "purchase_price", lo=0.0, allow_zero=False)
    rents = _lines(p.get("rent_lines"), "rent_lines")
    expenses = _lines(p.get("expense_lines"), "expense_lines")
    if not rents:
        raise InputError("'rent_lines' must contain at least one income line.")
    vacancy = num(p, "vacancy_pct", lo=0.0, hi=1.0)
    gross_rent = sum(a for _, a in rents)
    effective_rent = gross_rent * (1.0 - vacancy)
    total_exp = sum(a for _, a in expenses)
    noi = effective_rent - total_exp
    cap_rate = noi / price
    hold = int(num(p, "hold_years", lo=1, hi=30))
    growth = num(p, "noi_growth", lo=-0.5, hi=0.5)
    exit_cap = num(p, "exit_cap_rate", lo=0.0001, hi=1.0)
    disc = num(p, "discount_rate", lo=0.0, hi=1.0)
    sale_cost = num(p, "sale_cost_pct", lo=0.0, hi=1.0)
    ltv = num(p, "ltv", lo=0.0, hi=1.0)
    rate = num(p, "loan_rate", lo=0.0, hi=1.0)
    amort = int(num(p, "amortisation_years", lo=1, hi=40))
    closing = num(p, "closing_cost_pct", lo=0.0, hi=1.0)

    loan = price * ltv
    pmt = annuity_payment(loan, rate, amort)
    schedule = []
    bal = loan
    cfs = []
    pv_noi = 0.0
    warnings: list[str] = []
    for y in range(1, hold + 1):
        noi_y = noi * (1.0 + growth) ** (y - 1)
        interest = bal * rate
        principal = pmt - interest
        bal = max(0.0, bal - principal)
        cf = noi_y - pmt
        cfs.append(cf)
        pv_noi += noi_y / (1.0 + disc) ** y
        if noi_y < 0:
            warnings.append(f"year {y}: NOI is negative.")
        schedule.append({"year": y, "noi": noi_y, "debt_service": pmt, "cash_flow_after_debt": cf,
                         "dscr_x": (noi_y / pmt) if pmt > 0 else None, "loan_balance": bal})
    forward_noi = noi * (1.0 + growth) ** hold
    reversion = forward_noi / exit_cap * (1.0 - sale_cost)
    pv_reversion = reversion / (1.0 + disc) ** hold
    dcf_value = pv_noi + pv_reversion
    equity = price * (1.0 + closing) - loan
    if noi < 0:
        warnings.append("current NOI is negative; cap rate is negative.")
    coc = [cf / equity for cf in cfs] if equity > 0 else None
    return {
        "gross_rent": gross_rent,
        "effective_rent": effective_rent,
        "operating_expenses": total_exp,
        "noi": noi,
        "going_in_cap_rate": cap_rate,
        "dcf_value": dcf_value,
        "dcf_value_vs_price_pct": dcf_value / price - 1.0,
        "reversion_value": reversion,
        "loan_amount": loan,
        "annual_debt_service": pmt,
        "equity_invested": equity,
        "cash_on_cash_by_year": coc,
        "schedule": schedule,
        "warnings": warnings,
        "dscr_min_x": min((s["dscr_x"] for s in schedule if s["dscr_x"] is not None), default=None),
    }


__all__ = [
    "berkus",
    "first_chicago",
    "hedge_fund_fees",
    "private_capital",
    "real_estate",
    "risk_factor_summation",
    "scorecard",
    "startup_consensus",
    "vc_method",
]
