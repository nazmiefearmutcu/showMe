"""TPCL — Trade Policy Calculator: tariff cost and benefit with barrier removal and a sensitivity grid.

The calculator is pure arithmetic over the inputs the user sets (import value, tariff, import
demand elasticity, pass-through). Formulas are returned with the numbers. No elasticity default
is assumed; a missing input returns ``needs_input``.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.services import trade_policy as tp
from showme.engine.services import trade_policy_calcs as calcs

MODES = ("tariff", "trade_gdp", "viner", "quota", "subsidy", "ntb")
MODEL_BY_MODE = {
    "tariff": "small_country_partial_equilibrium",
    "trade_gdp": "trade_openness_ratio",
    "viner": "viner_one_partner",
    "quota": "quota_linear_demand",
    "subsidy": "production_subsidy_linear_supply",
    "ntb": "ad_valorem_equivalent",
}


def _run_mode(mode: str, params: dict[str, Any]) -> dict[str, Any]:
    if mode == "tariff":
        return tp.calculate(
            params.get("import_value_usd"),
            params.get("tariff_pct"),
            params.get("elasticity"),
            params.get("pass_through"),
        )
    if mode == "trade_gdp":
        return calcs.trade_openness(params.get("trade_usd"), params.get("gdp_usd"))
    if mode == "viner":
        return calcs.viner(
            params.get("nonmember_imports_usd"),
            params.get("cost_ratio"),
            params.get("tariff_pct"),
            params.get("creation_volume_usd"),
            params.get("domestic_premium_pct"),
        )
    if mode == "quota":
        return calcs.quota(
            params.get("import_value_usd"),
            params.get("elasticity"),
            params.get("cut_pct"),
            params.get("pass_through"),
        )
    if mode == "subsidy":
        return calcs.subsidy(
            params.get("output_value_usd"),
            params.get("supply_elasticity"),
            params.get("subsidy_pct"),
        )
    return calcs.ntb(
        params.get("import_value_usd"),
        params.get("elasticity"),
        params.get("ave_pct"),
        params.get("pass_through"),
    )


@FunctionRegistry.register
class TPCLFunction(BaseFunction):
    code = "TPCL"
    name = "Trade Policy Calculator"
    category = "trade"
    description = (
        "Trade policy calculators on user-set inputs: tariff cost and barrier removal, trade-to-GDP openness, "
        "Viner creation and diversion, quota equivalent and rent, production subsidy and non-tariff barrier, "
        "each with formulas shown."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        now = datetime.now(timezone.utc)
        mode = str(params.get("mode") or "tariff").strip().lower()
        if mode not in MODES:
            data: dict[str, Any] = {
                "status": "input_error",
                "reason": f"mode must be one of {', '.join(MODES)} (got {mode!r})",
            }
        else:
            data = _run_mode(mode, params)
        data.setdefault("reason", None)
        data["mode"] = mode
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={"as_of_fetch": now.isoformat(), **data},
            sources=["user_inputs"],
            metadata={
                "model": MODEL_BY_MODE.get(mode, "unknown"),
                "mode": mode,
                "data_mode": "modeled",
                "live": False,
            },
        )
