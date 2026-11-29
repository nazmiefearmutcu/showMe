"""QLEX: curated pricing, stochastic-volatility, SABR, short-rate and risk endpoint explorer.

The handler is a thin adapter over ``showme.engine.services.pricing_explorer``, the
same registry the ``/api/pricing-explorer`` routes use. ``endpoint`` selects one of
forty entries and ``params`` is its JSON parameter object. An empty ``endpoint``
returns the catalogue. Every number is computed locally from the typed inputs; nothing
is fetched, and an unusable input is an ``input_error`` that names the parameter.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.services import pricing_explorer as pe


def _params_object(raw: Any) -> tuple[Any, str | None]:
    """The ``params`` input as a dict. A JSON string is parsed; anything else is refused."""
    if raw is None or raw == "":
        return {}, None
    if isinstance(raw, dict):
        return raw, None
    if isinstance(raw, str):
        try:
            value = json.loads(raw)
        except ValueError:
            return None, "Parameters must be a JSON object."
        return (value, None) if isinstance(value, dict) else (None, "Parameters must be a JSON object.")
    return None, "Parameters must be a JSON object."


@FunctionRegistry.register
class QLEXFunction(BaseFunction):
    """QLEX: forty curated pricing, risk and rates endpoints with typed parameters."""

    DATA_MODE = "modeled"
    code = "QLEX"
    name = "Pricing and Risk Explorer"
    asset_classes = ("option", "equity", "fx", "commodity", "bond")
    category = "derivative"
    description = (
        "Forty curated local pricing, stochastic-volatility, SABR, Vasicek and CIR, VaR and stress endpoints "
        "with typed parameters, assumptions and sources; no network."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        endpoint = str(params.get("endpoint") or "").strip()
        if not endpoint:
            data: dict[str, Any] = {
                "status": "ok",
                "view": "catalogue",
                **pe.catalogue(),
                "as_of": None,
                "source": pe.SOURCE_LOCAL,
                "outputs": {},
                "rows": [],
                "series": [],
                "warnings": [],
                "errors": [],
            }
            return FunctionResult(code=self.code, instrument=instrument, data=data,
                                  metadata={"view": "catalogue", "live": False}, sources=[pe.SOURCE_LOCAL])
        raw, problem = _params_object(params.get("params"))
        if problem is not None:
            data = {
                "status": "input_error",
                "view": "endpoint",
                "endpoint": endpoint,
                "inputs": {},
                "errors": [{"param": "params", "message": problem}],
                "outputs": {},
                "rows": [],
                "series": [],
                "warnings": [],
                "assumptions": [],
                "source": pe.SOURCE_LOCAL,
                "as_of": None,
            }
            return FunctionResult(code=self.code, instrument=instrument, data=data,
                                  metadata={"view": "endpoint", "live": False}, warnings=[problem])
        result = await asyncio.to_thread(pe.run_endpoint, endpoint, raw)
        data = {**result, "view": "endpoint"}
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=data,
            metadata={"view": "endpoint", "live": False, "endpoint": endpoint},
            sources=[result.get("source", pe.SOURCE_LOCAL)],
            warnings=[str(w) for w in result.get("warnings", [])],
        )
