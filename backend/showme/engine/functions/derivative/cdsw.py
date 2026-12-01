"""CDSW — CDS Pricer (ISDA-style simplified single-name model).

Prices a single-name credit default swap, from the protection buyer's side,
on the FRED Treasury discount curve shared with SWPM. The credit input is one
user-supplied flat spread and one recovery rate; nothing is filled in for them.

Model:
- A flat hazard rate is calibrated so the model's par spread equals the
  supplied spread (bisection). The credit triangle s / (1 - R) is only the
  starting bracket, not the answer.
- Survival Q(t) = exp(-h t). Premiums are quarterly with accrual on default
  (half a period, discounted at the period end). The protection leg pays
  (1 - R) at the midpoint of each quarter of default probability.
- Value to the protection buyer = protection leg PV - premium leg PV, where
  the premium leg uses the contract coupon. Positive means the buyer receives
  an upfront payment from the seller.

Honesty rules:
- Spread and recovery are required. Missing either returns input_required and
  no price. The coupon (default 100bp) and maturity (default 5Y) are contract
  terms, and the notional default is only a sizing input. None of them is market data.
- The hazard term structure is flat. Only a single spread is available, so no
  term structure is implied. The response says so.
- The discount basis is the Treasury proxy, never a dealer OIS curve.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.derivative._rates_curve import (
    CURVE_BASIS,
    MAX_TENOR_YEARS,
    DiscountCurve,
    cash_date,
    curve_rows,
    fetch_treasury_curve,
    schedule,
    to_float,
)

DEFAULT_NOTIONAL = 10_000_000.0
DEFAULT_COUPON_BPS = 100.0
DEFAULT_MATURITY_YEARS = 5.0
PREMIUM_FREQ = 4
_MAX_NOTIONAL = 1e12
_MAX_SPREAD_BPS = 20_000.0
_CALIBRATE_STEPS = 90


@dataclass(frozen=True)
class CdsInputs:
    notional: float
    spread: float  # decimal
    recovery: float  # decimal
    coupon: float  # decimal
    maturity_years: float


def _parse_inputs(params: dict[str, Any]) -> tuple[CdsInputs | None, list[str], list[str]]:
    """Return (inputs, problems, missing). Missing market inputs are reported, never defaulted."""
    problems: list[str] = []
    missing: list[str] = []

    def number(key: str, default: float | None) -> float | None:
        raw = params.get(key)
        if raw is None or (isinstance(raw, str) and not raw.strip()):
            if default is None:
                missing.append(key)
            return default
        value = to_float(raw)
        if value is None:
            problems.append(f"{key} is not a number ({raw!r})")
        return value

    spread_bps = number("spread_bps", None)
    recovery_pct = number("recovery_pct", None)
    coupon_bps = number("coupon_bps", DEFAULT_COUPON_BPS)
    maturity = number("maturity_years", DEFAULT_MATURITY_YEARS)
    notional = number("notional", DEFAULT_NOTIONAL)
    if spread_bps is not None and not (0 <= spread_bps <= _MAX_SPREAD_BPS):
        problems.append(f"spread_bps must be between 0 and {_MAX_SPREAD_BPS:g}")
    if recovery_pct is not None and not (0 <= recovery_pct < 100):
        problems.append("recovery_pct must be at least 0 and below 100")
    if coupon_bps is not None and not (0 <= coupon_bps <= _MAX_SPREAD_BPS):
        problems.append(f"coupon_bps must be between 0 and {_MAX_SPREAD_BPS:g}")
    if maturity is not None and not (0 < maturity <= MAX_TENOR_YEARS):
        problems.append(f"maturity_years must be greater than 0 and at most {MAX_TENOR_YEARS:g}")
    if notional is not None and not (0 < notional <= _MAX_NOTIONAL):
        problems.append("notional must be greater than 0 and at most 1e12")
    if problems or missing:
        return None, problems, missing
    if spread_bps is None or recovery_pct is None or coupon_bps is None or maturity is None or notional is None:
        return None, problems, missing
    return (
        CdsInputs(
            notional=notional,
            spread=spread_bps / 10_000.0,
            recovery=recovery_pct / 100.0,
            coupon=coupon_bps / 10_000.0,
            maturity_years=maturity,
        ),
        [],
        [],
    )


def survival(hazard: float, t: float) -> float:
    return math.exp(-hazard * t)


def premium_rpv01(curve: DiscountCurve, hazard: float, maturity: float) -> float:
    """Risky annuity per unit spread: quarterly accruals, premium-on-default half accrual."""
    total = 0.0
    for start, end in schedule(maturity, PREMIUM_FREQ):
        accrual = end - start
        df = curve.df(end)
        total += accrual * df * survival(hazard, end)
        total += 0.5 * accrual * df * (survival(hazard, start) - survival(hazard, end))
    return total


def protection_per_unit(curve: DiscountCurve, hazard: float, maturity: float, recovery: float) -> float:
    """Protection leg per unit notional: (1 - R) times default probability times DF at the midpoint."""
    total = 0.0
    for start, end in schedule(maturity, PREMIUM_FREQ):
        mid = 0.5 * (start + end)
        total += curve.df(mid) * (survival(hazard, start) - survival(hazard, end))
    return (1.0 - recovery) * total


def par_spread(curve: DiscountCurve, hazard: float, maturity: float, recovery: float) -> float:
    """Model par spread (decimal) for a flat hazard rate."""
    rpv01 = premium_rpv01(curve, hazard, maturity)
    if rpv01 <= 0:
        return float("nan")
    return protection_per_unit(curve, hazard, maturity, recovery) / rpv01


def calibrate_hazard(curve: DiscountCurve, spread: float, maturity: float, recovery: float) -> float:
    """Flat hazard (per year) whose model par spread equals ``spread``. Bisection; monotone in hazard."""
    if spread <= 0:
        return 0.0
    lo = 0.0
    hi = max(spread / (1.0 - recovery), 1e-6)
    for _ in range(200):
        if par_spread(curve, hi, maturity, recovery) >= spread:
            break
        hi *= 2.0
    for _ in range(_CALIBRATE_STEPS):
        mid = 0.5 * (lo + hi)
        if par_spread(curve, mid, maturity, recovery) < spread:
            lo = mid
        else:
            hi = mid
    return 0.5 * (lo + hi)


_METHODOLOGY = (
    "CDSW prices a single-name CDS from the protection buyer's side on the FRED Treasury discount curve "
    "(the same curve as SWPM). A flat hazard rate is calibrated so the model par spread equals the "
    "supplied spread, using survival exp(-h t). Premiums are quarterly with accrual on default. The "
    "protection leg pays (1 - recovery) at each quarter's default probability, discounted at the "
    "midpoint. Value to the protection buyer is the protection leg PV minus the premium leg PV on the "
    "contract coupon, so positive means the buyer receives an upfront payment. Risky PV01 is the change "
    "in premium-leg value for a 1bp change in the coupon. Upfront points are the upfront value as a "
    "percent of notional. The hazard term structure is flat, because only one spread is supplied. The "
    "curve is a Treasury proxy, not a dealer OIS curve."
)


def _unavailable(instrument: Instrument | None, status: str, reason: str, next_actions: list[str]) -> FunctionResult:
    return FunctionResult(
        code="CDSW",
        instrument=instrument,
        data={
            "status": status,
            "reason": reason,
            "next_actions": next_actions,
            "curve_basis": CURVE_BASIS,
            "rows": [],
            "survival_curve": [],
        },
        sources=[],
        warnings=[reason],
        metadata={"mode": status, "live": False, "data_mode": "unavailable"},
    )


@FunctionRegistry.register
class CDSWFunction(BaseFunction):
    code = "CDSW"
    name = "CDS Pricer"
    description = (
        "Single-name CDS from a user-supplied flat spread and recovery: upfront, risky PV01, "
        "par spread, hazard rate and survival curve."
    )
    asset_classes = (AssetClass.BOND,)
    category = "derivative"

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        inputs, problems, missing = _parse_inputs(params)
        if problems:
            reason = "CDS inputs are invalid: " + "; ".join(problems) + "."
            return _unavailable(instrument, "input_error", reason, ["Correct the highlighted CDS inputs."])
        if missing or inputs is None:
            names = ", ".join(missing) if missing else "spread_bps, recovery_pct"
            reason = (
                f"{names} not supplied. No CDS is priced without a market spread and a recovery rate."
            )
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    "status": "input_required",
                    "reason": reason,
                    "missing_inputs": missing,
                    "next_actions": [
                        "Enter the market spread in basis points, from a quote you trust.",
                        "Enter the recovery rate in percent (a common assumption is 40).",
                    ],
                    "curve_basis": CURVE_BASIS,
                    "rows": [],
                    "survival_curve": [],
                },
                sources=[],
                warnings=[reason],
                metadata={"mode": "input_required", "live": False, "data_mode": "unavailable"},
            )

        client = getattr(self, "_http_client", None)
        curve, detail = await fetch_treasury_curve(client)
        if curve is None:
            reason = f"Treasury discount curve unavailable ({detail}). No CDS is valued without a curve."
            return _unavailable(
                instrument,
                "provider_unavailable",
                reason,
                ["Retry later: FRED did not return enough DGS* Treasury yields."],
            )
        if inputs.maturity_years > curve.max_tenor_years + 1e-9:
            reason = (
                f"The curve has no point at or beyond {inputs.maturity_years:g}Y "
                f"(longest tenor {curve.max_tenor_years:g}Y)."
            )
            return _unavailable(instrument, "input_error", reason, ["Choose a maturity within the curve."])

        hazard = calibrate_hazard(curve, inputs.spread, inputs.maturity_years, inputs.recovery)
        rpv01 = premium_rpv01(curve, hazard, inputs.maturity_years)
        prot = protection_per_unit(curve, hazard, inputs.maturity_years, inputs.recovery)
        premium_leg = inputs.notional * inputs.coupon * rpv01
        protection_leg = inputs.notional * prot
        upfront = protection_leg - premium_leg
        par_bps = (prot / rpv01) * 10_000.0 if rpv01 > 0 else None

        survival_curve = [
            {
                "t_years": round(end, 6),
                "date": cash_date(curve.as_of, end),
                "survival_pct": round(survival(hazard, end) * 100.0, 6),
            }
            for _, end in schedule(inputs.maturity_years, PREMIUM_FREQ)
        ]
        survival_curve.insert(0, {"t_years": 0.0, "date": curve.as_of, "survival_pct": 100.0})
        payments = len(schedule(inputs.maturity_years, PREMIUM_FREQ))

        data: dict[str, Any] = {
            "status": "ok",
            "reason": "CDS priced on the Treasury curve.",
            "as_of": curve.as_of,
            "curve_basis": CURVE_BASIS,
            "notional": inputs.notional,
            "spread_bps": round(inputs.spread * 10_000.0, 6),
            "recovery_pct": round(inputs.recovery * 100.0, 6),
            "coupon_bps": round(inputs.coupon * 10_000.0, 6),
            "maturity_years": inputs.maturity_years,
            "upfront_value": round(upfront, 2),
            "upfront_points": round(upfront / inputs.notional * 100.0, 6),
            "risky_pv01": round(inputs.notional * rpv01 * 1e-4, 2),
            "premium_leg_pv": round(premium_leg, 2),
            "protection_leg_pv": round(protection_leg, 2),
            "breakeven_spread_bps": None if par_bps is None else round(par_bps, 6),
            "hazard_rate": round(hazard * 100.0, 6),
            "survival_probability": round(survival(hazard, inputs.maturity_years) * 100.0, 6),
            "premium_payments": payments,
            "hazard_term_structure": "flat",
            "survival_curve": survival_curve,
            "rows": survival_curve,
            "curve": curve_rows(curve),
            "summary": {
                "as_of": curve.as_of,
                "source_mode": "fred",
                "hazard_rate": round(hazard * 100.0, 6),
                "upfront_points": round(upfront / inputs.notional * 100.0, 6),
                "par_spread_bps": None if par_bps is None else round(par_bps, 6),
            },
            "methodology": _METHODOLOGY,
            "field_dictionary": {
                "upfront_value": "Value to the protection buyer: protection leg PV minus premium leg PV. Positive means the buyer receives.",
                "upfront_points": "Upfront value as a percent of notional.",
                "risky_pv01": "Premium leg PV change per 1bp of coupon, for the notional.",
                "breakeven_spread_bps": "Model par spread: the coupon that makes the contract value zero.",
                "hazard_rate": "Flat annual hazard rate calibrated to the supplied spread, percent.",
                "survival_probability": "Model probability of no default to maturity, percent.",
            },
        }
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=data,
            sources=["fred"],
            warnings=[],
            metadata={
                "mode": "fred",
                "live": True,
                "data_mode": "live_official",
                "as_of": curve.as_of,
                "curve_basis": "treasury_proxy",
            },
        )


__all__ = ["CDSWFunction", "CdsInputs", "calibrate_hazard", "par_spread", "premium_rpv01", "protection_per_unit"]
