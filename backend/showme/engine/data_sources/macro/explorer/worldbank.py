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
            "unit": str(row.get("unit") or "").strip() or None,
        })
        if len(hits) >= limit:
            break
    return hits


_AGGREGATE_REGION = "Aggregates"


def _country_row(row: dict[str, Any]) -> dict[str, Any] | None:
    iso3 = str(row.get("id") or "").strip().upper()
    if not re.fullmatch(_COUNTRY, iso3):
        return None
    region = row.get("region") if isinstance(row.get("region"), dict) else {}
    income = row.get("incomeLevel") if isinstance(row.get("incomeLevel"), dict) else {}
    region_name = str(region.get("value") or "").strip() or None
    return {
        "iso3": iso3,
        "iso2": str(row.get("iso2Code") or "") or None,
        "name": str(row.get("name") or iso3),
        "region": region_name,
        "income_level": str(income.get("value") or "") or None,
        "aggregate": region_name == _AGGREGATE_REGION,
    }


async def list_countries() -> list[dict[str, Any]]:
    """Country and aggregate catalogue (ISO3, name, region, income level), cached for a week."""
    payload, _ = await common.cached(
        "wb-countries", {}, common.TTL_LONG_CATALOG_S,
        lambda: common.request_json(
            "GET", f"{BASE}/country", params={"format": "json", "per_page": 400}, min_gap_s=MIN_GAP_S,
        ),
        usable=lambda value: isinstance(value, list) and len(value) > 1,
    )
    rows = [_country_row(row) for row in _rows(payload)]
    return [row for row in rows if row is not None]


async def search_countries(query: str, *, limit: int = 300) -> list[dict[str, Any]]:
    """Countries whose name or ISO3 code contains every query token; aggregates sort last.

    An empty query returns the catalogue in name order (countries first).
    """
    tokens = [token for token in re.split(r"\s+", (query or "").lower().strip()) if token]
    catalogue = await list_countries()
    hits = [row for row in catalogue
            if not tokens or all(token in f"{row['iso3']} {row['name']}".lower() for token in tokens)]
    hits.sort(key=lambda row: (row["aggregate"], row["name"].lower()))
    return hits[:limit]


MAX_RANK_PAGES = 20


async def _all_pages(url: str, params: dict[str, Any]) -> Any:
    """Every page of a World Bank answer, returned as one ``[meta, rows]`` list.

    A rank needs every country, so a multi-page answer is followed page by
    page. An answer with more pages than ``MAX_RANK_PAGES`` is refused rather
    than ranking a partial set of countries.
    """
    first = await common.request_json("GET", url, params=params, min_gap_s=MIN_GAP_S)
    _raise_if_message(first)
    if not isinstance(first, list) or not first or not isinstance(first[0], dict):
        return first
    try:
        pages = int(first[0].get("pages") or 1)
    except (TypeError, ValueError):
        pages = 1
    if pages > MAX_RANK_PAGES:
        raise ProviderError(
            "provider_unavailable",
            f"World Bank answered {pages} pages; the explorer reads at most {MAX_RANK_PAGES}",
            "Narrow the date range and try again.",
        )
    rows = list(_rows(first))
    for page in range(2, pages + 1):
        more = await common.request_json("GET", url, params={**params, "page": page}, min_gap_s=MIN_GAP_S)
        _raise_if_message(more)
        rows.extend(_rows(more))
    return [first[0], rows]


async def rank_latest(
    indicator: str, country: str, *, start_year: int | None, end_year: int | None,
) -> dict[str, Any]:
    """Rank of ``country`` on ``indicator`` in its latest reported year, among real countries.

    Aggregates (world, regions, income groups) are excluded. Only countries
    with a value in that same year are compared. Rank 1 is the highest value.
    """
    iso = common.valid_code(country.strip().upper(), _COUNTRY, "World Bank country code")
    code = common.valid_code(indicator.strip(), _INDICATOR, "World Bank indicator")
    params: dict[str, Any] = {"format": "json", "per_page": 20000}
    if end_year is not None:
        params["date"] = f"{start_year or 1960}:{end_year}"
    url = f"{BASE}/country/all/indicator/{code}"
    payload, from_cache = await common.cached(
        "wb-rank", {"indicator": code, "date": params.get("date", "")}, common.TTL_OBSERVATIONS_S,
        lambda: _all_pages(url, params),
        usable=lambda value: isinstance(value, list) and len(value) > 0 and "message" not in (value[0] or {}),
    )
    _raise_if_message(payload)
    real = {row["iso3"] for row in await list_countries() if not row["aggregate"]}
    by_year: dict[str, dict[str, float]] = {}
    unit = None
    for row in _rows(payload):
        peer = str(row.get("countryiso3code") or "").upper()
        if peer not in real:
            continue
        value = common.to_number(row.get("value"))
        if value is None:
            continue
        unit = unit or (str(row["unit"]) if row.get("unit") else None)
        by_year.setdefault(str(row.get("date")), {})[peer] = value
    own_years = sorted(year for year, peers in by_year.items() if iso in peers)
    if not own_years:
        raise ProviderError(
            "empty",
            f"World Bank has no {code} value for {iso} in this window",
            "Widen the date range or pick another indicator.",
        )
    year = own_years[-1]
    peers = by_year[year]
    value = peers[iso]
    rank = 1 + sum(1 for other in peers.values() if other > value)
    return {
        "country": iso,
        "indicator": code,
        "year": year,
        "value": value,
        "unit": unit,
        "rank": rank,
        "of": len(peers),
        "source": SOURCE,
        "endpoint": url,
        "from_cache": from_cache,
    }


__all__ = [
    "BASE",
    "SOURCE",
    "fetch_indicator",
    "list_countries",
    "rank_latest",
    "search_countries",
    "search_indicators",
]
