"""NINF — nearby infrastructure (ports, airports, power plants) around a news location.

Reads the bundled public-domain dataset through ``services.nearby_infra``. No network
call is made. A missing dataset, an invalid point or a kind with no rows is reported as
a named state; nothing is estimated or filled in.
"""

from __future__ import annotations

from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.services import nearby_infra


@FunctionRegistry.register
class NINFFunction(BaseFunction):
    """NINF — ports, airports and power plants within a radius of a point, nearest first."""

    code = "NINF"
    name = "Nearby infrastructure"
    category = "news"
    description = "Ports and airports within a radius (default 150 km) of a point, from a bundled public-domain dataset."

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        kinds_raw = params.get("kinds")
        kinds = (
            [str(k).strip() for k in kinds_raw if str(k).strip()]
            if isinstance(kinds_raw, (list, tuple))
            else None
        )
        data = nearby_infra.nearby(
            params.get("lat"),
            params.get("lon"),
            radius_km=params.get("radius_km", nearby_infra.DEFAULT_RADIUS_KM),
            kinds=kinds,
        )
        sources = []
        dataset = data.get("dataset") or {}
        for src in dataset.get("sources") or []:
            if isinstance(src, dict) and src.get("name"):
                sources.append(str(src["name"]))
        warnings = [data["reason"]] if data.get("status") not in ("ok", "no_results") and data.get("reason") else []
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                **data,
                "as_of": dataset.get("as_of"),
                "next_actions": (
                    ["Install the bundled infrastructure dataset to list nearby ports and airports."]
                    if data.get("status") == "dataset_missing"
                    else []
                ),
            },
            sources=sources or ["showme_nearby_infra"],
            # Bundled public-domain dataset shipped with the app: reference data, never live.
            metadata={"format": "json", "radius_km": data.get("radius_km"), "data_mode": "reference", "live": False},
            warnings=warnings,
        )
