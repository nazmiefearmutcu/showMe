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


@FunctionRegistry.register
class TPCLFunction(BaseFunction):
    code = "TPCL"
    name = "Trade Policy Calculator"
    category = "trade"
    description = (
        "Tariff cost and benefit for a user-set import value, elasticity and tariff: tariff revenue, "
        "deadweight loss, barrier-removal efficiency gain and a sensitivity grid, with formulas shown."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        now = datetime.now(timezone.utc)
        data = tp.calculate(
            params.get("import_value_usd"),
            params.get("tariff_pct"),
            params.get("elasticity"),
            params.get("pass_through"),
        )
        data.setdefault("reason", None)
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={"as_of_fetch": now.isoformat(), **data},
            sources=["user_inputs"],
            metadata={"model": "small_country_partial_equilibrium", "data_mode": "modeled", "live": False},
        )
