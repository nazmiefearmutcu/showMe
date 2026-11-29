"""ALTV contract analysers: annuities, convertible bonds, preferred stock and covered calls.

Pure functions over explicit inputs. Every input a result depends on is either
supplied by the caller or reported as missing (``None``). Nothing is defaulted
silently: a missing required input raises :class:`InputError`, and a missing
optional charge is listed in ``missing_inputs`` and left out of the drag rather
than being treated as zero.
"""

from __future__ import annotations

import math
from typing import Any

from showme.analytical.mna import InputError, num, optional_num

ANNUITY_TYPES = ("fixed", "indexed", "variable", "inflation_indexed", "stable_value")

_CHARGE_INPUTS = ("mortality_expense_pct", "rider_charge_pct", "subaccount_expense_pct")


def _optional_rate(p: dict[str, Any], key: str, lo: float, hi: float) -> float | None:
    """Optional rate typed as a decimal (the form sends 2 % as 0.02); None when blank."""
    if p.get(key) in (None, ""):
        return None
    return num(p, key, lo=lo, hi=hi)


def _growing_annuity_sum(years: int, rate: float, growth: float) -> float:
    """PV of 1 paid at the end of each year, growing at ``growth``."""
    total = 0.0
    for k in range(1, years + 1):
        total += (1.0 + growth) ** (k - 1) / (1.0 + rate) ** k
    return total


def _irr(flows: list[tuple[float, float]]) -> float | None:
    """IRR of (time in years, cash flow) pairs by bisection; None when there is no sign change."""

    def npv(r: float) -> float:
        return sum(cf / (1.0 + r) ** t for t, cf in flows)

    lo, hi = -0.99, 5.0
    f_lo, f_hi = npv(lo), npv(hi)
    if not (math.isfinite(f_lo) and math.isfinite(f_hi)) or f_lo * f_hi > 0:
        return None
    for _ in range(300):
        mid = (lo + hi) / 2.0
        f_mid = npv(mid)
        if abs(f_mid) < 1e-10 or hi - lo < 1e-12:
            return mid
        if f_lo * f_mid < 0:
            hi, f_hi = mid, f_mid
        else:
            lo, f_lo = mid, f_mid
    return (lo + hi) / 2.0


def _credited(kind: str, p: dict[str, Any]) -> tuple[float, dict[str, Any]]:
    """Gross annual credit or return for the annuity type, from user inputs only."""
    if kind in ("fixed", "stable_value"):
        rate = num(p, "crediting_rate", lo=-0.5, hi=1.0)
        return rate, {"crediting_rate": rate}
    if kind == "variable":
        gross = num(p, "gross_return", lo=-0.5, hi=1.0)
        return gross, {"gross_return": gross}
    if kind == "inflation_indexed":
        real = num(p, "real_return", lo=-0.5, hi=1.0)
        inflation = num(p, "inflation_rate", lo=-0.5, hi=1.0)
        gross = (1.0 + real) * (1.0 + inflation) - 1.0
        return gross, {"real_return": real, "inflation_rate": inflation}
    # indexed: credit = min(max(index return x participation, floor), cap)
    index_return = num(p, "index_return", lo=-1.0, hi=5.0)
    participation = num(p, "participation", lo=0.0, hi=5.0)
    cap = num(p, "cap", lo=0.0, hi=5.0)
    floor = num(p, "floor", lo=-1.0, hi=1.0)
    if floor > cap:
        raise InputError("'floor' must not exceed 'cap'.")
    participated = index_return * participation
    credit = min(max(participated, floor), cap)
    return credit, {
        "index_return": index_return,
        "participation": participation,
        "cap": cap,
        "floor": floor,
        "participated_return": participated,
    }


def _accumulate(premium: float, years: int, frac: float, gross: float,
                charges_pct: float, admin_fee: float) -> float:
    """Account value after ``years`` plus a fractional year of net growth, less the admin fee."""
    value = premium
    # A net factor below zero (deep losses plus charges) would make the fractional power complex;
    # the account is floored at zero instead.
    factor = max(0.0, 1.0 + gross - charges_pct)
    for _ in range(years):
        value = max(0.0, value * factor - admin_fee)
    if frac > 0:
        value = max(0.0, value * factor ** frac - admin_fee * frac)
    return value


def annuity(p: dict[str, Any]) -> dict[str, Any]:
    """Annuity analyser: accumulation, annuitisation payout, IRR, break-even and fee drag."""
    kind = str(p.get("annuity_type") or "").strip().lower()
    if kind not in ANNUITY_TYPES:
        raise InputError(f"'annuity_type' must be one of {', '.join(ANNUITY_TYPES)}.")
    premium = num(p, "premium", lo=0.0, allow_zero=False)
    current_age = num(p, "current_age", lo=0.0, hi=120.0)
    start_age = num(p, "payout_start_age", lo=0.0, hi=120.0)
    life_age = num(p, "life_expectancy_age", lo=0.0, hi=130.0)
    if start_age < current_age:
        raise InputError("'payout_start_age' must not be younger than 'current_age'.")
    if life_age <= start_age:
        raise InputError("'life_expectancy_age' must be after 'payout_start_age'.")
    accumulation = start_age - current_age
    payout_years = int(round(life_age - start_age))
    if payout_years < 1:
        raise InputError("The payout period must be at least one year.")
    payout_rate = num(p, "payout_rate", lo=-0.5, hi=1.0)

    gross, return_inputs = _credited(kind, p)

    missing: list[str] = []
    charges_items: list[dict[str, Any]] = []
    charges_total = 0.0
    for key in _CHARGE_INPUTS:
        value = _optional_rate(p, key, 0.0, 0.2)
        if value is None:
            missing.append(key)
        else:
            charges_total += value
        charges_items.append({"name": key, "annual_pct": value})
    admin_fee = optional_num(p, "admin_fee_annual")
    if admin_fee is None:
        missing.append("admin_fee_annual")
    else:
        admin_fee = max(0.0, admin_fee)
    admin_applied = admin_fee or 0.0

    whole = int(math.floor(accumulation))
    frac = accumulation - whole
    account = _accumulate(premium, whole, frac, gross, charges_total, admin_applied)
    account_no_fee = _accumulate(premium, whole, frac, gross, 0.0, 0.0)
    fee_drag_pct = (account_no_fee - account) / account_no_fee if account_no_fee > 0 else None

    # Drag per item: value lost when only that item is applied (missing items are not counted).
    fee_items: list[dict[str, Any]] = []
    for item in charges_items:
        if item["annual_pct"] is None:
            fee_items.append({"name": item["name"], "annual_pct": None, "drag_value": None,
                              "status": "not supplied"})
            continue
        alone = _accumulate(premium, whole, frac, gross, item["annual_pct"], 0.0)
        fee_items.append({"name": item["name"], "annual_pct": item["annual_pct"],
                          "drag_value": account_no_fee - alone, "status": "supplied"})
    fee_items.append({
        "name": "admin_fee_annual",
        "annual_pct": None,
        "annual_fixed": admin_fee,
        "drag_value": (account_no_fee - _accumulate(premium, whole, frac, gross, 0.0, admin_fee))
        if admin_fee is not None else None,
        "status": "supplied" if admin_fee is not None else "not supplied",
    })

    growth = return_inputs["inflation_rate"] if kind == "inflation_indexed" else 0.0
    factor = _growing_annuity_sum(payout_years, payout_rate, growth)
    annual_payout = account / factor if factor > 0 else None

    cash_flows: list[tuple[float, float]] = [(0.0, -premium)]
    if annual_payout is not None:
        for k in range(1, payout_years + 1):
            cash_flows.append((accumulation + k, annual_payout * (1.0 + growth) ** (k - 1)))
    irr = _irr(cash_flows)

    breakeven_years = premium / annual_payout if annual_payout and annual_payout > 0 else None
    breakeven_age = start_age + breakeven_years if breakeven_years is not None else None

    inflation = growth if kind == "inflation_indexed" else _optional_rate(p, "inflation_rate", -0.5, 1.0)
    real_first_payout = None
    erosion_pct = None
    if inflation is not None and annual_payout is not None:
        real_first_payout = annual_payout / ((1.0 + inflation) ** accumulation)
        erosion_pct = 1.0 - 1.0 / ((1.0 + inflation) ** payout_years)
    if inflation is None:
        missing.append("inflation_rate")

    return {
        "annuity_type": kind,
        "inputs": {"premium": premium, "current_age": current_age, "payout_start_age": start_age,
                   "life_expectancy_age": life_age, "accumulation_years": accumulation,
                   "payout_years": payout_years, "payout_rate": payout_rate, **return_inputs},
        "gross_annual_rate": gross,
        "charges_annual_pct": charges_total,
        "net_annual_rate": gross - charges_total,
        "account_at_annuitisation": account,
        "account_without_fees": account_no_fee,
        "fee_drag_pct": fee_drag_pct,
        "fee_items": fee_items,
        "annual_payout": annual_payout,
        "payout_pct_of_premium": (annual_payout / premium) if annual_payout is not None else None,
        "irr": irr,
        "breakeven_years": breakeven_years,
        "breakeven_age": breakeven_age,
        "real_first_payout": real_first_payout,
        "inflation_erosion_pct": erosion_pct,
        "surrender_schedule": _surrender_schedule(p, premium, gross, charges_total, admin_applied),
        "cost_items": [
            {"label": "Gross credit or return a year", "value": gross},
            {"label": "Charges a year (supplied items)", "value": charges_total},
            {"label": "Net growth a year (approx.)", "value": gross - charges_total},
            {"label": "Fee drag at annuitisation, % of no-fee value", "value": fee_drag_pct},
            {"label": "Payout a year (first year)", "value": annual_payout},
        ],
        "missing_inputs": missing,
        "complete": not missing,
        "rule": ("Payout is the account value divided by the annuity factor at the payout rate, "
                 "level for fixed types and growing with inflation for inflation-indexed. The IRR uses "
                 "the premium and the annual payouts only, before surrender charges."),
    }


def _surrender_schedule(p: dict[str, Any], premium: float, gross: float,
                        charges: float, admin: float) -> list[dict[str, Any]] | None:
    surrender_years = optional_num(p, "surrender_years")
    start_charge = optional_num(p, "surrender_charge_start_pct")
    if surrender_years is None or start_charge is None:
        return None
    if surrender_years <= 0:
        raise InputError("'surrender_years' must be positive.")
    decline = start_charge / surrender_years
    rows: list[dict[str, Any]] = []
    horizon = max(1, int(math.ceil(surrender_years)))
    for year in range(1, horizon + 1):
        value = _accumulate(premium, year, 0.0, gross, charges, admin)
        charge = max(0.0, start_charge - decline * (year - 1))
        rows.append({"year": year, "account_value": value, "surrender_charge_pct": charge,
                     "surrender_value": value * (1.0 - charge)})
    return rows


def convertible(p: dict[str, Any]) -> dict[str, Any]:
    """Convertible bond: conversion value and premium, bond floor and upside participation."""
    face = num(p, "face_value", lo=0.0, allow_zero=False)
    coupon = num(p, "coupon_rate", lo=0.0, hi=1.0)
    years = num(p, "years_to_maturity", lo=0.0, allow_zero=False)
    price_pct = num(p, "bond_price_pct", lo=0.0, allow_zero=False)
    ratio = num(p, "conversion_ratio", lo=0.0, allow_zero=False)
    stock = num(p, "stock_price", lo=0.0, allow_zero=False)
    rf = num(p, "risk_free_rate", lo=-0.1, hi=1.0)
    spread = num(p, "credit_spread", lo=0.0, hi=1.0)

    market_value = face * price_pct / 100.0
    conversion_value = ratio * stock
    conversion_price = face / ratio
    conversion_premium = market_value / conversion_value - 1.0 if conversion_value > 0 else None
    parity_pct = conversion_value / market_value * 100.0 if market_value > 0 else None

    discount = rf + spread
    periods = int(round(years * 2))
    if periods < 1:
        raise InputError("'years_to_maturity' must be at least half a year.")
    coupon_each = coupon * face / 2.0
    half_rate = 1.0 + discount / 2.0
    floor = sum(coupon_each / half_rate ** k for k in range(1, periods + 1))
    floor += face / half_rate ** periods
    floor_premium = market_value / floor - 1.0 if floor > 0 else None

    scenarios: list[dict[str, Any]] = []
    for move in (-0.5, -0.25, -0.1, 0.0, 0.1, 0.25, 0.5):
        new_stock = stock * (1.0 + move)
        conv_new = ratio * new_stock
        value_new = max(floor, conv_new)
        value_change = value_new / market_value - 1.0 if market_value > 0 else None
        scenarios.append({
            "stock_move_pct": move,
            "stock_price": new_stock,
            "conversion_value": conv_new,
            "modeled_value": value_new,
            "value_change_pct": value_change,
            "participation": (value_change / move) if (value_change is not None and move != 0) else None,
        })

    return {
        "market_value": market_value,
        "conversion_price": conversion_price,
        "conversion_value": conversion_value,
        "conversion_premium_pct": conversion_premium,
        "parity_pct": parity_pct,
        "discount_rate": discount,
        "bond_floor": floor,
        "floor_premium_pct": floor_premium,
        "scenarios": scenarios,
        "rule": ("Bond floor discounts the coupons and face at the risk-free rate plus the credit spread, "
                 "semi-annually. The scenario value is the larger of the floor and conversion value, "
                 "ignoring time value above the floor, so it is a parity-bounded approximation."),
    }


def preferred(p: dict[str, Any]) -> dict[str, Any]:
    """Preferred stock: current yield, yield to call, call-risk flag and dividend coverage."""
    price = num(p, "price", lo=0.0, allow_zero=False)
    dividend = num(p, "annual_dividend", lo=0.0)
    par = optional_num(p, "par_value")
    call_price = optional_num(p, "call_price")
    years_to_call = optional_num(p, "years_to_call")
    earnings = optional_num(p, "earnings_available_m")
    pref_dividends = optional_num(p, "preferred_dividends_m")

    yield_to_call = None
    call_flag = None
    if call_price is not None:
        call_flag = ("trading above call price" if price > call_price
                     else "trading at or below call price")
        if years_to_call is not None and years_to_call > 0:
            yield_to_call = ((dividend + (call_price - price) / years_to_call)
                             / ((call_price + price) / 2.0))
    coverage = None
    if earnings is not None and pref_dividends not in (None, 0.0):
        coverage = earnings / pref_dividends

    missing = [k for k, v in (("par_value", par), ("call_price", call_price),
                              ("earnings_available_m", earnings),
                              ("preferred_dividends_m", pref_dividends)) if v is None]
    return {
        "price": price,
        "annual_dividend": dividend,
        "par_value": par,
        "current_yield_pct": dividend / price,
        "yield_to_call_pct": yield_to_call,
        "call_price": call_price,
        "call_flag": call_flag,
        "dividend_coverage_x": coverage,
        "dividend_safety": (None if coverage is None
                            else ("covered" if coverage >= 1.0 else "not covered")),
        "missing_inputs": missing,
        "rule": ("Current yield is dividend over price. Yield to call is the approximate yield to the call "
                 "date, assuming the price moves linearly to the call price. Coverage is earnings available "
                 "to preferred holders over the preferred dividends."),
    }


def covered_call(p: dict[str, Any], *, live: dict[str, Any] | None = None) -> dict[str, Any]:
    """Covered call per share: premium yield, annualised yield, break-even and called-away return.

    ``live`` is an optional listed call row (premium, days_to_expiry, as_of). It is
    used only when the user gave no premium, and the caller is responsible for
    matching its strike to the user's strike exactly.
    """
    stock = num(p, "stock_price", lo=0.0, allow_zero=False)
    strike = num(p, "strike", lo=0.0, allow_zero=False)
    user_premium = optional_num(p, "premium")
    dte = optional_num(p, "days_to_expiry")
    premium = user_premium
    premium_source = "modeled"
    as_of = None
    if premium is None and live and live.get("premium") is not None:
        premium = float(live["premium"])
        premium_source = "live"
        as_of = live.get("as_of")
    if dte is None and live and live.get("days_to_expiry") is not None:
        dte = float(live["days_to_expiry"])
    if dte is not None and dte <= 0:
        raise InputError("'days_to_expiry' must be positive.")
    if premium is not None and premium < 0:
        raise InputError("'premium' must not be negative.")

    if premium is None:
        return {
            "stock_price": stock, "strike": strike, "premium": None, "premium_source": None,
            "days_to_expiry": dte, "as_of": as_of, "missing_inputs": ["premium"],
            "rule": "The premium is required: enter it, or pick a listed call at this strike.",
        }

    premium_yield = premium / stock
    annualised = premium_yield * 365.0 / dte if dte else None
    called_return = (strike - stock + premium) / stock
    called_annualised = called_return * 365.0 / dte if dte else None
    scenarios: list[dict[str, Any]] = []
    for move in (-0.3, -0.2, -0.1, 0.0, 0.1, 0.2, 0.3):
        end = stock * (1.0 + move)
        cc_pl = min(end, strike) - stock + premium
        unhedged = end - stock
        scenarios.append({
            "stock_move_pct": move,
            "stock_at_expiry": end,
            "covered_call_pl": cc_pl,
            "unhedged_pl": unhedged,
            "difference": cc_pl - unhedged,
        })
    return {
        "stock_price": stock,
        "strike": strike,
        "premium": premium,
        "premium_source": premium_source,
        "as_of": as_of,
        "days_to_expiry": dte,
        "premium_yield_pct": premium_yield,
        "annualised_yield_pct": annualised,
        "breakeven": stock - premium,
        "downside_protection_pct": premium_yield,
        "called_away_return_pct": called_return,
        "called_away_annualised_pct": called_annualised,
        "scenarios": scenarios,
        "missing_inputs": [],
        "rule": ("Premium yield is premium over the stock price. Annualised yield is simple (365-day) "
                 "scaling over the days to expiry. Called-away return assumes assignment at the strike. "
                 "Scenarios are at expiry, before costs and taxes."),
    }


__all__ = ["ANNUITY_TYPES", "annuity", "convertible", "covered_call", "preferred"]
