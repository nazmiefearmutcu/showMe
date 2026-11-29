"""FRED (St. Louis Fed) adapter.

Two paths, chosen by whether ``FRED_API_KEY`` is set:

* Keyless (default): observations from the fredgraph CSV endpoint. The CSV
  carries no title or unit, so the explorer says so and shows the id only.
* With a free key: series metadata and observations from the JSON API, and
  series search. Search needs the key; without it the search answers
  key_missing and the dispatcher offers the DBnomics FRED mirror (provider FED).

    GET https://fred.stlouisfed.org/graph/fredgraph.csv?id=<ID>
    GET https://api.stlouisfed.org/fred/series?series_id=<ID>&api_key=...&file_type=json
    GET https://api.stlouisfed.org/fred/series/observations?series_id=<ID>&api_key=...
    GET https://api.stlouisfed.org/fred/series/search?search_text=<Q>&api_key=...

The key is sent as a query parameter only; it is never part of a cache key,
never in an error message, and never echoed into a result.
"""

from __future__ import annotations

import csv
import io
import os
from typing import Any

from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError

CSV_URL = "https://fred.stlouisfed.org/graph/fredgraph.csv"
API = "https://api.stlouisfed.org/fred"
SOURCE = "FRED, Federal Reserve Bank of St. Louis"
KEY_ENV = "FRED_API_KEY"
MIN_GAP_S = 0.5
_SERIES = r"[A-Za-z0-9_]{2,40}"


def api_key() -> str:
    return os.environ.get(KEY_ENV, "").strip()


def parse_csv(text: str) -> list[tuple[str, str]]:
    """Return ``(date, value)`` pairs from a fredgraph CSV (header row skipped)."""
    reader = csv.reader(io.StringIO(text))
    rows: list[tuple[str, str]] = []
    for index, record in enumerate(reader):
        if index == 0 or len(record) < 2:
            continue
        rows.append((record[0].strip(), record[1].strip()))
    return rows


async def fetch_series(series_id: str, *, start: str | None) -> FetchResult:
    sid = common.valid_code(series_id.strip().upper(), _SERIES, "FRED series id")
    key = api_key()
    if key:
        meta_payload, _ = await common.cached(
            "fred-meta", {"id": sid}, common.TTL_CATALOG_S,
            lambda: common.request_json(
                "GET", f"{API}/series",
                params={"series_id": sid, "api_key": key, "file_type": "json"}, min_gap_s=MIN_GAP_S,
            ),
            usable=lambda value: isinstance(value, dict) and bool(value.get("seriess")),
        )
        seriess = meta_payload.get("seriess") if isinstance(meta_payload, dict) else None
        if not seriess:
            raise ProviderError("not_found", f"FRED has no series {sid}", "Check the series id.")
        meta = seriess[0]
        obs_params: dict[str, Any] = {"series_id": sid, "api_key": key, "file_type": "json"}
        if start:
            obs_params["observation_start"] = start
        url = f"{API}/series/observations"
        payload, from_cache = await common.cached(
            "fred-obs-api", {"id": sid, "start": start or ""}, common.TTL_OBSERVATIONS_S,
            lambda: common.request_json("GET", url, params=obs_params, min_gap_s=MIN_GAP_S),
            usable=lambda value: isinstance(value, dict) and "observations" in value,
        )
        rows = [(item.get("date"), item.get("value")) for item in (payload.get("observations") or [])]
        series, dropped = common.build_series(
            series_id=sid,
            title=str(meta.get("title") or sid),
            unit=str(meta.get("units_short") or meta.get("units") or "") or None,
            frequency=common.normalise_frequency(meta.get("frequency_short")),
            source=f"{SOURCE} (API)",
            rows=rows,
        )
        source = f"{SOURCE} (API)"
    else:
        url = CSV_URL
        text, from_cache = await common.cached(
            "fred-csv", {"id": sid}, common.TTL_OBSERVATIONS_S,
            lambda: common.request_text(url, params={"id": sid}, min_gap_s=MIN_GAP_S),
            usable=lambda value: isinstance(value, str) and "," in value,
        )
        rows = parse_csv(str(text))
        series, dropped = common.build_series(
            series_id=sid,
            title=sid,
            unit=None,
            frequency=None,
            source=f"{SOURCE} (keyless CSV)",
            rows=rows,
        )
        source = f"{SOURCE} (keyless CSV)"
    if not series["observations"]:
        raise ProviderError("empty", f"FRED returned no readable observations for {sid}")
    notes = [] if key else [f"title and unit are not in the keyless CSV; set {KEY_ENV} for metadata"]
    return FetchResult(
        series=series, dropped_rows=dropped, source=source, endpoint=url, from_cache=from_cache, notes=notes,
    )


async def search(query: str, *, limit: int = 30) -> list[dict[str, Any]]:
    """Series search. Needs the key; without it the caller falls back to DBnomics."""
    key = api_key()
    if not key:
        raise ProviderError(
            "key_missing",
            f"FRED series search needs a free FRED_API_KEY ({KEY_ENV} is not set)",
            "Set FRED_API_KEY and search again, or use the DBnomics FRED mirror (provider FED).",
        )
    payload, _ = await common.cached(
        "fred-search", {"q": query, "limit": limit}, common.TTL_SEARCH_S,
        lambda: common.request_json(
            "GET", f"{API}/series/search",
            params={
                "search_text": query, "api_key": key, "file_type": "json",
                "limit": limit, "order_by": "popularity", "sort_order": "desc",
            },
            min_gap_s=MIN_GAP_S,
        ),
        usable=lambda value: isinstance(value, dict) and "seriess" in value,
    )
    rows = []
    for item in (payload.get("seriess") or []) if isinstance(payload, dict) else []:
        if not isinstance(item, dict) or not item.get("id"):
            continue
        rows.append({
            "id": str(item["id"]),
            "title": str(item.get("title") or item["id"]),
            "provider": "fred",
            "dataset": "FRED",
            "series_id": str(item["id"]),
            "frequency": common.normalise_frequency(item.get("frequency_short")),
            "unit": str(item.get("units_short") or "") or None,
        })
    return rows


__all__ = ["API", "CSV_URL", "SOURCE", "fetch_series", "parse_csv", "search"]
