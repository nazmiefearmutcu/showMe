"""Four national statistics offices in one module: UK ONS, Statistics Canada,
Banco Central do Brasil (SGS) and the US EIA.

    ONS      GET https://www.ons.gov.uk/timeseries/{cdid}/dataset/{dataset}/data  (keyless JSON)
    StatCan  POST https://www150.statcan.gc.ca/t1/wds/rest/getDataFromVectorsAndLatestNPeriods
    BCB SGS  GET https://api.bcb.gov.br/dados/serie/bcdata.sgs.{code}/dados?formato=json
    EIA      GET https://api.eia.gov/v2/{route}/data/   (EIA_API_KEY, free)

Each adapter maps its own period labels with ``common.parse_period``; a label
it cannot read is dropped and counted, never guessed.
"""

from __future__ import annotations

import os
from datetime import date
from typing import Any

from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError

MIN_GAP_S = 0.5

# ---------------------------------------------------------------- ONS (UK)

ONS_ROOT = "https://www.ons.gov.uk/timeseries"
ONS_SOURCE = "UK Office for National Statistics"


async def fetch_ons(series_id: str) -> FetchResult:
    cdid_raw, sep, dataset_raw = series_id.partition("/")
    if not sep:
        raise ProviderError("input_error", "ONS series id must be CDID/DATASET, e.g. ABMI/UKEA")
    cdid = common.valid_code(cdid_raw.strip().lower(), r"[a-z0-9]{3,12}", "ONS CDID")
    dataset = common.valid_code(dataset_raw.strip().lower(), r"[a-z0-9]{2,12}", "ONS dataset")
    url = f"{ONS_ROOT}/{cdid}/dataset/{dataset}/data"
    payload, from_cache = await common.cached(
        "ons", {"cdid": cdid, "dataset": dataset}, common.TTL_OBSERVATIONS_S,
        lambda: common.request_json("GET", url, min_gap_s=MIN_GAP_S),
        usable=lambda value: isinstance(value, dict) and "description" in value,
    )
    description = payload.get("description") or {}
    block_rows: list[tuple[Any, Any]] = []
    frequency = None
    for block, label in (("months", "monthly"), ("quarters", "quarterly"), ("years", "annual")):
        items = payload.get(block) or []
        if items:
            block_rows = [(item.get("date"), item.get("value")) for item in items if isinstance(item, dict)]
            frequency = label
            break
    if not block_rows:
        raise ProviderError("empty", f"ONS has no observations for {cdid_raw}/{dataset_raw}")
    unit = description.get("unit") or None
    series, dropped = common.build_series(
        series_id=f"{cdid.upper()}/{dataset.upper()}",
        title=str(description.get("title") or cdid.upper()),
        unit=str(unit) if unit else None,
        frequency=frequency,
        source=ONS_SOURCE,
        rows=block_rows,
    )
    notes = []
    if description.get("release_date"):
        notes.append(f"ONS release date: {description['release_date']}")
    return FetchResult(series=series, dropped_rows=dropped, source=ONS_SOURCE, endpoint=url,
                       from_cache=from_cache, notes=notes)


# ---------------------------------------------------------------- Statistics Canada

STATCAN_URL = "https://www150.statcan.gc.ca/t1/wds/rest/getDataFromVectorsAndLatestNPeriods"
STATCAN_SOURCE = "Statistics Canada (WDS)"


async def fetch_statcan(vector: str, *, latest_n: int = 240) -> FetchResult:
    digits = vector.strip().lower().lstrip("v")
    if not digits.isdigit() or len(digits) > 12:
        raise ProviderError("input_error", "Statistics Canada series id is a vector number, e.g. v41690973")
    vector_id = int(digits)
    body = [{"vectorId": vector_id, "latestN": latest_n}]
    payload, from_cache = await common.cached(
        "statcan-vector", {"vector": vector_id, "latest": latest_n}, common.TTL_OBSERVATIONS_S,
        lambda: common.request_json("POST", STATCAN_URL, json_body=body, min_gap_s=MIN_GAP_S),
        usable=lambda value: isinstance(value, list) and bool(value) and (value[0] or {}).get("status") == "SUCCESS",
    )
    first = payload[0] if isinstance(payload, list) and payload and isinstance(payload[0], dict) else {}
    if first.get("status") != "SUCCESS":
        raise ProviderError("provider_unavailable", f"Statistics Canada answered {first.get('status') or 'no status'}")
    points = (first.get("object") or {}).get("vectorDataPoint") or []
    if not points:
        raise ProviderError("empty", f"Statistics Canada has no data points for v{vector_id}")
    series, dropped = common.build_series(
        series_id=f"v{vector_id}",
        title=f"Statistics Canada vector v{vector_id}",
        unit=None,
        frequency=None,
        source=STATCAN_SOURCE,
        rows=[(point.get("refPer"), point.get("value")) for point in points if isinstance(point, dict)],
    )
    notes = (
        [f"Statistics Canada answers the latest {latest_n} periods only; older history is not in this series"]
        if len(points) >= latest_n else []
    )
    return FetchResult(series=series, dropped_rows=dropped, source=STATCAN_SOURCE, endpoint=STATCAN_URL,
                       from_cache=from_cache, notes=notes)


# ---------------------------------------------------------------- BCB SGS (Brazil)

BCB_ROOT = "https://api.bcb.gov.br/dados/serie"
BCB_SOURCE = "Banco Central do Brasil (SGS)"
BCB_MAX_DAILY_YEARS = 10


def _years_back(today: date, years: int) -> date:
    try:
        return today.replace(year=today.year - years)
    except ValueError:  # 29 February in a non-leap target year
        return today.replace(year=today.year - years, day=28)


def _bcb_start(start: str | None, today: date) -> tuple[date, bool]:
    """Return ``(start, clamped)``. Daily SGS series answer at most ten years back."""
    floor = _years_back(today, BCB_MAX_DAILY_YEARS)
    if not start:
        return floor, True
    requested = date.fromisoformat(start)
    if requested < floor:
        return floor, True
    return requested, False


async def fetch_bcb(code_raw: str, *, start: str | None, today: date | None = None) -> FetchResult:
    code = common.valid_code(code_raw.strip(), r"\d{1,6}", "BCB SGS series code")
    today = today or date.today()
    from_date, clamped = _bcb_start(start, today)
    url = f"{BCB_ROOT}/bcdata.sgs.{code}/dados"
    params = {"formato": "json", "dataInicial": from_date.strftime("%d/%m/%Y"), "dataFinal": today.strftime("%d/%m/%Y")}
    payload, from_cache = await common.cached(
        "bcb-sgs", {"code": code, "from": from_date.isoformat(), "to": today.isoformat()}, common.TTL_OBSERVATIONS_S,
        lambda: common.request_json("GET", url, params=params, min_gap_s=MIN_GAP_S),
        usable=lambda value: isinstance(value, list) and bool(value),
    )
    if not isinstance(payload, list) or not payload:
        raise ProviderError("empty", f"BCB SGS series {code} has no values in this window")
    series, dropped = common.build_series(
        series_id=code,
        title=f"BCB SGS series {code}",
        unit=None,
        frequency=None,
        source=BCB_SOURCE,
        rows=[(item.get("data"), item.get("valor")) for item in payload if isinstance(item, dict)],
    )
    notes = ["daily BCB series are limited to ten years; the window was shortened"] if clamped else []
    return FetchResult(series=series, dropped_rows=dropped, source=BCB_SOURCE, endpoint=url,
                       from_cache=from_cache, notes=notes)


# ---------------------------------------------------------------- EIA (US)

EIA_BASE = "https://api.eia.gov/v2"
EIA_SOURCE = "US Energy Information Administration (API v2)"
EIA_KEY_ENV = "EIA_API_KEY"
EIA_CATALOG: dict[str, dict[str, str]] = {
    "RNGWHHD": {"route": "natural-gas/pri/fut", "frequency": "daily",
                "title": "Henry Hub natural gas spot price", "unit": "$/MMBtu"},
    "RWTC": {"route": "petroleum/pri/spt", "frequency": "daily",
             "title": "WTI Cushing crude oil spot price", "unit": "$/barrel"},
    "NW2_EPG0_SWO_R48_BCF": {"route": "natural-gas/stor/wkly", "frequency": "weekly",
                             "title": "Working gas in underground storage, Lower 48", "unit": "Bcf"},
}


async def fetch_eia(series_id: str, *, start: str | None) -> FetchResult:
    sid = series_id.strip().upper()
    key = os.environ.get(EIA_KEY_ENV, "").strip()
    if not key:
        raise ProviderError(
            "key_missing",
            f"EIA needs a free API key in {EIA_KEY_ENV}",
            "Register at eia.gov/opendata and set EIA_API_KEY. Henry Hub history in BGAS needs no key.",
        )
    meta = EIA_CATALOG.get(sid)
    if meta is None:
        known = ", ".join(sorted(EIA_CATALOG))
        raise ProviderError("input_error", f"EIA series {sid!r} is not in the explorer catalogue ({known})")
    params: dict[str, Any] = {
        "api_key": key,
        "frequency": meta["frequency"],
        "data[0]": "value",
        "facets[series][]": sid,
        "sort[0][column]": "period",
        # Newest first, so a long history is cut at the old end, never at the latest values.
        "sort[0][direction]": "desc",
        "length": 5000,
    }
    if start:
        params["start"] = start
    url = f"{EIA_BASE}/{meta['route']}/data/"
    payload, from_cache = await common.cached(
        "eia", {"series": sid, "start": start or ""}, common.TTL_OBSERVATIONS_S,
        lambda: common.request_json("GET", url, params=params, min_gap_s=MIN_GAP_S),
        usable=lambda value: isinstance(value, dict) and "response" in value,
    )
    response = (payload.get("response") or {}) if isinstance(payload, dict) else {}
    rows_raw = list(reversed(response.get("data") or []))
    if not rows_raw:
        raise ProviderError("empty", f"EIA returned no rows for {sid}")
    total = response.get("total")
    notes: list[str] = []
    if str(total or "").isdigit() and int(total) > len(rows_raw):
        notes.append(f"EIA returned the newest {len(rows_raw)} of {total} rows for {sid}")
    series, dropped = common.build_series(
        series_id=sid,
        title=str(rows_raw[0].get("series-description") or meta["title"]),
        unit=str(rows_raw[0].get("units") or meta["unit"]),
        frequency=meta["frequency"],
        source=EIA_SOURCE,
        rows=[(row.get("period"), row.get("value")) for row in rows_raw if isinstance(row, dict)],
    )
    return FetchResult(series=series, dropped_rows=dropped, source=EIA_SOURCE, endpoint=url,
                       from_cache=from_cache, notes=notes)


__all__ = [
    "BCB_SOURCE", "EIA_CATALOG", "EIA_SOURCE", "ONS_SOURCE", "STATCAN_SOURCE",
    "fetch_bcb", "fetch_eia", "fetch_ons", "fetch_statcan",
]
