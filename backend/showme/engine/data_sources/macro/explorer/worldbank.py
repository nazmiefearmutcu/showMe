"""World Bank Indicators API (v2). Keyless.

    GET https://api.worldbank.org/v2/country/{iso}/indicator/{code}?format=json&per_page=...&date=Y0:Y1
    GET https://api.worldbank.org/v2/indicator?format=json&per_page=...   (catalogue, for search)

Responses are ``[meta, rows]``. A ``message`` in the meta block is the
provider's own error, reported as not_found. Null values stay null.
"""

from __future__ import annotations

import re
from typing import Any

from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError

BASE = "https://api.worldbank.org/v2"
SOURCE = "World Bank Indicators API"
MIN_GAP_S = 0.5
_COUNTRY = r"[A-Za-z]{2,3}"
_INDICATOR = r"[A-Za-z0-9_.]{3,60}"


def _rows(payload: Any) -> list[dict[str, Any]]:
    if not isinstance(payload, list) or len(payload) < 2 or not isinstance(payload[1], list):
        return []
    return [row for row in payload[1] if isinstance(row, dict)]


def _raise_if_message(payload: Any) -> None:
    if isinstance(payload, list) and payload and isinstance(payload[0], dict) and payload[0].get("message"):
        details = payload[0]["message"]
        text = "; ".join(str(item.get("value") or item.get("key") or "") for item in details if isinstance(item, dict))
        raise ProviderError("not_found", f"World Bank: {text or 'request rejected'}", "Check the country and indicator codes.")


async def fetch_indicator(
    country: str, indicator: str, *, start_year: int | None, end_year: int | None
) -> FetchResult:
    iso = common.valid_code(country.strip().upper(), _COUNTRY, "World Bank country code")
    code = common.valid_code(indicator.strip(), _INDICATOR, "World Bank indicator")
    params: dict[str, Any] = {"format": "json", "per_page": 20000}
    if end_year is not None:
        params["date"] = f"{start_year or 1960}:{end_year}"
    url = f"{BASE}/country/{iso}/indicator/{code}"
    payload, from_cache = await common.cached(
        "wb-indicator", {"country": iso, "indicator": code, "date": params.get("date", "")},
        common.TTL_OBSERVATIONS_S,
        lambda: common.request_json("GET", url, params=params, min_gap_s=MIN_GAP_S),
        usable=lambda value: isinstance(value, list) and len(value) > 0 and "message" not in (value[0] or {}),
    )
    _raise_if_message(payload)
    rows = _rows(payload)
    if not rows:
        raise ProviderError(
            "empty",
            f"World Bank has no observations for {iso}/{code} in this window",
            "Widen the date range or try another country.",
        )
    title = str((rows[0].get("indicator") or {}).get("value") or code)
    unit = rows[0].get("unit") or None
    series, dropped = common.build_series(
        series_id=f"{iso}/{code}",
        title=f"{title} ({iso})",
        unit=str(unit) if unit else None,
        frequency="annual",
        source=SOURCE,
        rows=[(row.get("date"), row.get("value")) for row in rows],
    )
    return FetchResult(series=series, dropped_rows=dropped, source=SOURCE, endpoint=url, from_cache=from_cache)


async def search_indicators(query: str, *, limit: int = 30) -> list[dict[str, Any]]:
    """Substring search over the full indicator catalogue (cached for a week)."""
    tokens = [token for token in re.split(r"\s+", query.lower().strip()) if token]
    if not tokens:
        raise ProviderError("input_error", "enter a search word for World Bank indicators")
    payload, _ = await common.cached(
        "wb-indicator-catalogue", {}, common.TTL_LONG_CATALOG_S,
        lambda: common.request_json(
            "GET", f"{BASE}/indicator", params={"format": "json", "per_page": 30000}, min_gap_s=MIN_GAP_S,
        ),
        usable=lambda value: isinstance(value, list) and len(value) > 1,
    )
    hits: list[dict[str, Any]] = []
    for row in _rows(payload):
        code = str(row.get("id") or "")
        name = str(row.get("name") or "")
        haystack = f"{code} {name}".lower()
        if not code or not all(token in haystack for token in tokens):
            continue
        source_name = (row.get("source") or {}).get("value") if isinstance(row.get("source"), dict) else None
        hits.append({
            "id": code,
            "title": name or code,
            "provider": "worldbank",
            "dataset": str(source_name or "World Bank"),
            "series_id": code,
            "frequency": "annual",
            "unit": None,
        })
        if len(hits) >= limit:
            break
    return hits


__all__ = ["BASE", "SOURCE", "fetch_indicator", "search_indicators"]
