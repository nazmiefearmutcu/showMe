"""SWPM — Swap Manager (plain-vanilla interest-rate swap pricer).

Values a fixed-for-floating interest-rate swap on the FRED Treasury par-yield
curve (see ``_rates_curve``). Outputs the swap value to the chosen side, the
par swap rate, fixed and floating leg PVs, DV01 by leg (a true +1bp parallel
bump and re-bootstrap), and per-period cash-flow schedules.

Honesty rules:
- The curve basis is a Treasury proxy, never a dealer OIS curve, and says so.
- Without a fixed rate the swap value, fixed leg and fixed-leg DV01 are null
  and the status is input_required. The par rate and floating leg still come
  from the curve, because they need no fixed rate.
- SOFR, when used, sets only the first floating fixing (a known rate). Later
  floating periods are projected from the curve. No SOFR means every period is
  projected from the curve, and the response says so.
- Day counts are year fractions (1 / frequency), not a calendar convention.
"""

from __future__ import annotations

import logging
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
    fetch_sofr,
    fetch_treasury_curve,
    schedule,
    to_bool,
    to_choice,
    to_float,
)

LOG = logging.getLogger("showme.engine.functions.swpm")

DEFAULT_NOTIONAL = 10_000_000.0
DEFAULT_TENOR_YEARS = 5.0
_FIXED_FREQS = (1, 2)
_FLOAT_FREQS = (1, 2, 4, 12)
_DIRECTIONS = {
    "payer": "PAYER",
    "pay_fixed": "PAYER",
    "receiver": "RECEIVER",
    "receive_fixed": "RECEIVER",
}
_MAX_NOTIONAL = 1e12
_MAX_ABS_FIXED_PCT = 50.0


@dataclass(frozen=True)
class SwapInputs:
    notional: float
    tenor_years: float
    fixed_rate: float | None  # decimal
    direction: str  # PAYER | RECEIVER
    fixed_freq: int
    float_freq: int
    use_sofr: bool


def _parse_inputs(params: dict[str, Any]) -> tuple[SwapInputs | None, list[str]]:
    """Parse and range-check the inputs; returns (inputs, problems)."""
    problems: list[str] = []

    def number(key: str, default: float | None) -> float | None:
        raw = params.get(key)
        if raw is None or (isinstance(raw, str) and not raw.strip()):
            return default
        value = to_float(raw)
        if value is None:
            problems.append(f"{key} is not a number ({raw!r})")
        return value

    notional = number("notional", DEFAULT_NOTIONAL)
    tenor = number("tenor_years", DEFAULT_TENOR_YEARS)
    fixed_pct = number("fixed_rate_pct", None)
    if notional is not None and not (0 < notional <= _MAX_NOTIONAL):
        problems.append("notional must be greater than 0 and at most 1e12")
    if tenor is not None and not (0 < tenor <= MAX_TENOR_YEARS):
        problems.append(f"tenor_years must be greater than 0 and at most {MAX_TENOR_YEARS:g}")
    if fixed_pct is not None and abs(fixed_pct) > _MAX_ABS_FIXED_PCT:
        problems.append(f"fixed_rate_pct must be within ±{_MAX_ABS_FIXED_PCT:g}%")
    direction = to_choice(params.get("direction"), tuple(_DIRECTIONS), "payer")
    if direction is None:
        problems.append("direction must be payer or receiver")
    fixed_freq = to_choice(params.get("fixed_frequency"), _FIXED_FREQS, 2)
    if fixed_freq is None:
        problems.append("fixed_frequency must be 1 or 2")
    float_freq = to_choice(params.get("float_frequency"), _FLOAT_FREQS, 4)
    if float_freq is None:
        problems.append("float_frequency must be 1, 2, 4 or 12")
    if problems or notional is None or tenor is None:
        return None, problems or ["notional and tenor_years are required"]
    return (
        SwapInputs(
            notional=notional,
            tenor_years=tenor,
            fixed_rate=None if fixed_pct is None else fixed_pct / 100.0,
            direction=_DIRECTIONS[str(direction).lower()],
            fixed_freq=int(fixed_freq),
            float_freq=int(float_freq),
            use_sofr=to_bool(params.get("use_sofr"), True),
        ),
        [],
    )


@dataclass(frozen=True)
class PricedSwap:
    fixed_pv: float | None
    float_pv: float
    annuity: float  # sum of accrual * DF over fixed periods, per unit notional
    value: float | None  # position value to the chosen side
    fixed_rows: list[dict[str, Any]]
    float_rows: list[dict[str, Any]]


def _fixed_rows(curve: DiscountCurve, notional: float, rate: float | None, freq: int, tenor: float) -> tuple[float, list[dict[str, Any]]]:
    """Fixed-leg annuity (per unit notional) and rows; rows carry PV only when rate is set."""
    annuity = 0.0
    rows: list[dict[str, Any]] = []
    for index, (start, end) in enumerate(schedule(tenor, freq), start=1):
        accrual = end - start
        df = curve.df(end)
        annuity += accrual * df
        cf = None if rate is None else notional * rate * accrual
        rows.append(
            {
                "period": index,
                "start_years": round(start, 6),
                "end_years": round(end, 6),
                "pay_date": cash_date(curve.as_of, end),
                "accrual": round(accrual, 6),
                "fixed_rate_pct": None if rate is None else round(rate * 100.0, 6),
                "fixed_cashflow": None if cf is None else round(cf, 2),
                "discount_factor": round(df, 8),
                "fixed_pv": None if cf is None else round(cf * df, 2),
            }
        )
    return annuity, rows


def _float_rows(
    curve: DiscountCurve,
    notional: float,
    freq: int,
    tenor: float,
    first_fixing: float | None,
) -> tuple[float, list[dict[str, Any]]]:
    """Floating-leg PV and rows: telescoping forwards from the curve, first fixing optional."""
    pv = 0.0
    rows: list[dict[str, Any]] = []
    for index, (start, end) in enumerate(schedule(tenor, freq), start=1):
        accrual = end - start
        df_start = curve.df(start)
        df_end = curve.df(end)
        if index == 1 and first_fixing is not None:
            rate, source = first_fixing, "sofr_fixing"
        else:
            rate, source = (df_start / df_end - 1.0) / accrual, "curve_forward"
        cf = notional * rate * accrual
        pv += cf * df_end
        rows.append(
            {
                "period": index,
                "start_years": round(start, 6),
                "end_years": round(end, 6),
                "pay_date": cash_date(curve.as_of, end),
                "accrual": round(accrual, 6),
                "rate_pct": round(rate * 100.0, 6),
                "rate_source": source,
                "float_cashflow": round(cf, 2),
                "discount_factor": round(df_end, 8),
                "float_pv": round(cf * df_end, 2),
            }
        )
    return pv, rows


def price_swap(
    curve: DiscountCurve,
    inputs: SwapInputs,
    first_fixing: float | None,
) -> PricedSwap:
    """Value the swap on ``curve``. Pure: no I/O, the curve is the only input."""
    annuity, fixed_rows = _fixed_rows(curve, inputs.notional, inputs.fixed_rate, inputs.fixed_freq, inputs.tenor_years)
    float_pv, float_rows = _float_rows(curve, inputs.notional, inputs.float_freq, inputs.tenor_years, first_fixing)
    fixed_pv: float | None = None
    value: float | None = None
    if inputs.fixed_rate is not None:
        fixed_pv = inputs.notional * inputs.fixed_rate * annuity
        value = (float_pv - fixed_pv) if inputs.direction == "PAYER" else (fixed_pv - float_pv)
    return PricedSwap(
        fixed_pv=fixed_pv,
        float_pv=float_pv,
        annuity=annuity,
        value=value,
        fixed_rows=fixed_rows,
        float_rows=float_rows,
    )


def par_rate(priced: PricedSwap, notional: float) -> float:
    """Par fixed rate (decimal): the rate at which the fixed leg equals the floating leg."""
    return priced.float_pv / (notional * priced.annuity)


def _unavailable(instrument: Instrument | None, status: str, reason: str, next_actions: list[str]) -> FunctionResult:
    return FunctionResult(
        code="SWPM",
        instrument=instrument,
        data={
            "status": status,
            "reason": reason,
            "next_actions": next_actions,
            "rows": [],
            "curve": [],
            "fixed_schedule": [],
            "floating_schedule": [],
            "curve_basis": CURVE_BASIS,
        },
        sources=[],
        warnings=[reason],
        metadata={"mode": status, "live": False, "data_mode": "unavailable"},
    )


_METHODOLOGY = (
    "SWPM values a vanilla fixed-for-floating swap on a discount curve bootstrapped from FRED Treasury "
    "par yields (DGS1MO to DGS30). Bills under 1Y are discounted with the simple money-market formula; "
    "1Y and longer tenors are par bonds with semi-annual coupons. Intermediate discount factors are log-linear. "
    "The floating leg is the sum of forward rates from the curve, telescoping to the par identity when "
    "SOFR is not used. When SOFR is available it fixes only the first floating coupon. The swap value "
    "is the PV of the floating leg minus the PV of the fixed leg for a payer, and the reverse for a receiver. "
    "The par swap rate is the fixed rate that makes the two legs equal. DV01 is the change in each PV "
    "for a +1bp parallel move of every par yield, with a full re-bootstrap. Day counts are year "
    "fractions (1 / frequency). The curve is a Treasury proxy, not a dealer OIS or SOFR swap curve."
)


@FunctionRegistry.register
class SWPMFunction(BaseFunction):
    code = "SWPM"
    name = "Swap Manager"
    description = (
        "Plain-vanilla interest-rate swap on the FRED Treasury par curve: value, par rate, "
        "leg PVs, DV01 and cash-flow schedules."
    )
    asset_classes = (AssetClass.BOND,)
    category = "derivative"

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        inputs, problems = _parse_inputs(params)
        if inputs is None:
            reason = "Swap inputs are invalid: " + "; ".join(problems) + "."
            return _unavailable(instrument, "input_error", reason, ["Correct the highlighted swap inputs."])

        client = getattr(self, "_http_client", None)
        curve, detail = await fetch_treasury_curve(client)
        if curve is None:
            reason = f"Treasury curve unavailable ({detail}). No swap is valued without a live curve."
            return _unavailable(
                instrument,
                "provider_unavailable",
                reason,
                ["Retry later: FRED did not return enough DGS* Treasury yields."],
            )
        if inputs.tenor_years > curve.max_tenor_years + 1e-9:
            reason = (
                f"The curve has no point at or beyond {inputs.tenor_years:g}Y "
                f"(longest tenor {curve.max_tenor_years:g}Y)."
            )
            return _unavailable(instrument, "input_error", reason, ["Choose a tenor within the curve."])

        sofr = await fetch_sofr(client) if inputs.use_sofr else None
        first_fixing = sofr["value_pct"] / 100.0 if sofr else None
        priced = price_swap(curve, inputs, first_fixing)
        base_par = par_rate(priced, inputs.notional)

        # DV01 by a true +1bp bump and re-bootstrap of the whole curve.
        bumped_curve = curve.bumped(1.0)
        bumped = price_swap(bumped_curve, inputs, first_fixing)
        float_dv01 = bumped.float_pv - priced.float_pv
        fixed_dv01 = None if priced.fixed_pv is None or bumped.fixed_pv is None else bumped.fixed_pv - priced.fixed_pv
        position_dv01 = None if priced.value is None or bumped.value is None else bumped.value - priced.value

        missing = [] if inputs.fixed_rate is not None else ["fixed_rate_pct"]
        status = "ok" if not missing else "input_required"
        reason_text = (
            "Swap valued on the Treasury curve."
            if not missing
            else "fixed_rate_pct is not supplied. The par swap rate and floating leg are shown from the curve; "
            "the swap value and fixed leg need a fixed rate."
        )
        next_actions = (
            []
            if not missing
            else ["Enter the fixed rate (percent) to value the swap, for example 4.25."]
        )
        if sofr is None and inputs.use_sofr:
            next_actions.append("SOFR is unavailable, so every floating period is projected from the curve.")

        first_source = (
            {"source": "FRED SOFR", "value_pct": sofr["value_pct"], "as_of": sofr["as_of"]}
            if sofr
            else {"source": "curve_forward", "value_pct": None, "as_of": None}
        )
        rows = curve_rows(curve)
        warnings: list[str] = []
        if sofr is None and inputs.use_sofr:
            warnings.append("SOFR unavailable: the first floating coupon is projected from the curve.")
        data: dict[str, Any] = {
            "status": status,
            "reason": reason_text,
            "missing_inputs": missing,
            "next_actions": next_actions,
            "as_of": curve.as_of,
            "curve_basis": CURVE_BASIS,
            "notional": inputs.notional,
            "tenor_years": inputs.tenor_years,
            "direction": inputs.direction,
            "pay_or_receive": "pay fixed / receive floating" if inputs.direction == "PAYER" else "receive fixed / pay floating",
            "fixed_rate": None if inputs.fixed_rate is None else round(inputs.fixed_rate * 100.0, 6),
            "fixed_frequency": inputs.fixed_freq,
            "float_frequency": inputs.float_freq,
            "first_floating_fixing": first_source,
            "swap_value": None if priced.value is None else round(priced.value, 2),
            "par_swap_rate": round(base_par * 100.0, 6),
            "annuity": round(priced.annuity, 8),
            "fixed_leg_pv": None if priced.fixed_pv is None else round(priced.fixed_pv, 2),
            "floating_leg_pv": round(priced.float_pv, 2),
            "dv01": {
                "position": None if position_dv01 is None else round(position_dv01, 2),
                "fixed_leg": None if fixed_dv01 is None else round(fixed_dv01, 2),
                "floating_leg": round(float_dv01, 2),
                "unit": "PV change per +1bp parallel move of the curve",
            },
            "payments": len(priced.fixed_rows),
            "float_payments": len(priced.float_rows),
            "fixed_schedule": priced.fixed_rows,
            "floating_schedule": priced.float_rows,
            "rows": rows,
            "curve": rows,
            "leg_pv_chart": [
                {"leg": "Fixed leg", "pv": None if priced.fixed_pv is None else round(priced.fixed_pv, 2)},
                {"leg": "Floating leg", "pv": round(priced.float_pv, 2)},
            ],
            "summary": {
                "as_of": curve.as_of,
                "source_mode": "fred",
                "curve_points": len(rows),
                "par_swap_rate": round(base_par * 100.0, 6),
                "swap_value": None if priced.value is None else round(priced.value, 2),
            },
            "methodology": _METHODOLOGY,
            "field_dictionary": {
                "swap_value": "Position value to the chosen side (payer: floating minus fixed). Null until a fixed rate is supplied.",
                "par_swap_rate": "Fixed rate, percent, that prices the swap at zero value on this curve.",
                "fixed_leg_pv": "PV of the fixed coupons on the curve. Null until a fixed rate is supplied.",
                "floating_leg_pv": "PV of the projected floating coupons on the curve.",
                "dv01": "PV change of each leg, and of the position, for a +1bp parallel move of the curve.",
                "annuity": "Sum of accrual times discount factor over the fixed schedule, per unit notional. Fixed leg PV = notional x fixed rate x annuity.",
            },
        }
        sources = ["fred"] + (["fred:SOFR"] if sofr else [])
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=data,
            sources=sources,
            warnings=warnings,
            metadata={
                "mode": "fred",
                "live": True,
                "data_mode": "live_official",
                "as_of": curve.as_of,
                "curve_basis": "treasury_proxy",
            },
        )


__all__ = ["SWPMFunction", "SwapInputs", "PricedSwap", "price_swap", "par_rate"]
