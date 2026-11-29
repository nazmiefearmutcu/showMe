"""UNESCO Institute for Statistics (UIS) bulk data API. Keyless.

    GET https://api.uis.unesco.org/api/public/data/indicators?indicator=CODE&geoUnit=ISO3&start=Y0&end=Y1

A series id is the UIS indicator code (for example ``CR.1``). The country is
the ISO3 code, given in the explorer's Country field. Rows are read by
``indicatorId``, ``geoUnit`` (the live field; ``countryId`` is accepted too), ``year`` and ``value``. A missing value is a
gap, and a year that is not a year is dropped and counted.
"""

from __future__ import annotations

from typing import Any

from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError

BASE = "https://api.uis.unesco.org/api/public/data/indicators"
SOURCE = "UNESCO Institute for Statistics (UIS bulk data API)"
MIN_GAP_S = 0.5
_INDICATOR = r"[A-Za-z0-9_.\-]{2,40}"
_ISO3 = r"[A-Za-z]{3}"


def _records(payload: Any) -> list[dict[str, Any]]:
    if isinstance(payload, dict):
        for key in ("records", "data", "rows"):
            block = payload.get(key)
            if isinstance(block, list):
                return [row for row in block if isinstance(row, dict)]
        return []
    if isinstance(payload, list):
        return [row for row in payload if isinstance(row, dict)]
    return []


async def fetch_series(
    series_id: str, *, country: str | None, start_year: int | None, end_year: int | None,
) -> FetchResult:
    code = common.valid_code((series_id or "").strip(), _INDICATOR, "UNESCO indicator")
    if not country:
        raise ProviderError(
            "input_error", "UNESCO needs a country (ISO3, for example USA)",
            "Enter a country code in the Country field.",
        )
    geo = common.valid_code(country.strip().upper(), _ISO3, "UNESCO country code")
    params: dict[str, Any] = {"indicator": code, "geoUnit": geo}
    if start_year is not None:
        params["start"] = start_year
    if end_year is not None:
        params["end"] = end_year
    payload, from_cache = await common.cached(
        "unesco", {"indicator": code, "geo": geo, "start": start_year or "", "end": end_year or ""},
        common.TTL_OBSERVATIONS_S,
        lambda: common.request_json("GET", BASE, params=params, min_gap_s=MIN_GAP_S),
        usable=lambda value: value is not None,
    )
    rows = [
        row for row in _records(payload)
        if str(row.get("indicatorId") or code) == code
        and str(row.get("geoUnit") or row.get("countryId") or geo).upper() == geo
    ]
    if not rows:
        raise ProviderError(
            "empty", f"UNESCO has no {code} observations for {geo} in this window",
            "Check the indicator code, or widen the date range.",
        )
    pairs = [(str(row.get("year")), row.get("value")) for row in rows]
    series, dropped = common.build_series(
        series_id=f"{code}/{geo}",
        title=f"UNESCO {code} ({geo})",
        unit=None,
        frequency="annual",
        source=SOURCE,
        rows=pairs,
    )
    return FetchResult(series=series, dropped_rows=dropped, source=SOURCE, endpoint=BASE,
                       from_cache=from_cache)


__all__ = ["BASE", "SOURCE", "fetch_series"]
