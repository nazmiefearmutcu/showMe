"""NINF - nearby infrastructure (airports, military sites, power plants, ports) around a news location.

A story is located either by its coordinates (``lat`` and ``lon``, as the feed carries them) or by a
place name (``place``) geocoded through OpenStreetMap Nominatim. The lookup then asks the Overpass
API for infrastructure within ``radius_km``. Results are cached per geocode. A failed geocode, a
failed Overpass call or an invalid input is a named status, never an empty list that reads as
"nothing nearby".
"""

from __future__ import annotations

from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.maritime import geocode as place_geocode
from showme.engine.services import nearby_infra

GEOCODE_SOURCE = "OpenStreetMap Nominatim"


async def _geocode(place: str) -> tuple[dict[str, Any] | None, str | None]:
    """Return ``(place, problem)``. The first Nominatim hit, or a reason it could not be found."""
    try:
        rows = await place_geocode.search_places(place, limit=1)
    except place_geocode.GeocodeError as exc:
        return None, str(exc)
    if not rows:
        return None, f"No place found for {place!r}."
    top = rows[0]
    return {
        "query": place,
        "name": top.get("display_name") or top.get("name"),
        "lat": top["lat"],
        "lon": top["lon"],
        "source": GEOCODE_SOURCE,
    }, None


@FunctionRegistry.register
class NINFFunction(BaseFunction):
    """NINF - airports, military sites, power plants and ports within a radius of a point (OpenStreetMap)."""

    code = "NINF"
    name = "Nearby infrastructure"
    category = "news"
    description = (
        "Airports, military sites, power plants and ports within a radius of a news location, "
        "from OpenStreetMap via Overpass (keyless), geocoded from a place name when needed."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        kinds_raw = params.get("kinds")
        kinds = (
            [str(k).strip() for k in kinds_raw if str(k).strip()]
            if isinstance(kinds_raw, (list, tuple))
            else None
        )
        lat, lon = params.get("lat"), params.get("lon")
        place = str(params.get("place") or "").strip()[:200]
        geo: dict[str, Any] | None = None
        geo_problem: str | None = None
        if nearby_infra.parse_location(lat, lon) is None and place:
            geo, geo_problem = await _geocode(place)
            if geo is not None:
                lat, lon = geo["lat"], geo["lon"]

        if geo_problem is not None:
            data: dict[str, Any] = {
                "status": "no_geocode",
                "reason": geo_problem,
                "items": [],
                "counts": {},
                "kinds_missing": [],
                "geocode": None,
                "center": None,
                "as_of": None,
                "attribution": nearby_infra.ATTRIBUTION,
                "next_actions": ["Pick a story with a located place to see nearby infrastructure."],
            }
            warnings = [geo_problem]
        else:
            result = await nearby_infra.lookup(lat, lon, radius_km=params.get("radius_km", nearby_infra.DEFAULT_RADIUS_KM), kinds=kinds)
            data = {
                **result,
                "geocode": geo,
                "next_actions": [],
            }
            warnings = [result["reason"]] if result.get("status") == "provider_unavailable" and result.get("reason") else []
            if result.get("status") in ("invalid_location", "invalid_radius", "invalid_kinds") and result.get("reason"):
                warnings.append(result["reason"])

        live = data.get("status") in ("ok", "no_results")
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=data,
            sources=["openstreetmap_overpass"] if live else [],
            metadata={
                "format": "json",
                "radius_km": data.get("radius_km"),
                "data_mode": "live" if live else "unavailable",
                "live": live,
                "as_of": data.get("as_of"),
                "cached": bool(data.get("cached")),
            },
            warnings=warnings,
        )
