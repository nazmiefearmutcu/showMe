"""ECB Data Portal (direct SDMX 2.1 REST, JSON format). Keyless.

Series id format is ``FLOW/KEY``, e.g. ``FM/B.U2.EUR.4F.KR.DFR.LEV`` (the
ECB deposit facility rate). The key must select exactly one series; a key
that matches several series is an input_error, never a silent first pick.

    GET https://data-api.ecb.europa.eu/service/data/{flow}/{key}?format=jsondata
"""

from __future__ import annotations

from typing import Any

from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError

BASE = "https://data-api.ecb.europa.eu/service/data"
SOURCE = "ECB Data Portal (SDMX)"
MIN_GAP_S = 0.5
_FLOW = r"[A-Za-z0-9_]{1,40}"
_KEY = r"[A-Za-z0-9_.+\-]{1,200}"


def _observation_periods(structure: dict[str, Any]) -> list[str]:
    dims = (structure.get("dimensions") or {}).get("observation") or []
    time_dim = next((dim for dim in dims if dim.get("id") in ("TIME_PERIOD", "TIME")), None)
    if time_dim is None:
        raise ProviderError("provider_unavailable", "ECB answer has no time dimension")
    return [str(value.get("id")) for value in time_dim.get("values") or []]


def _unit_of(structure: dict[str, Any], series: dict[str, Any]) -> str | None:
    attr_defs = (structure.get("attributes") or {}).get("series") or []
    attr_values = series.get("attributes") or []
    for position, attr_def in enumerate(attr_defs):
        if attr_def.get("id") != "UNIT_MEASURE" or position >= len(attr_values):
            continue
        options = attr_def.get("values") or []
        index = attr_values[position]
        if isinstance(index, int) and 0 <= index < len(options):
            return str(options[index].get("name") or options[index].get("id") or "") or None
    return None


def parse_sdmx_json(payload: Any, series_id: str) -> tuple[dict[str, Any], int]:
    """Return ``(series, dropped_rows)`` from an SDMX-JSON data message."""
    try:
        structure = payload["structure"]
        data_set = payload["dataSets"][0]
    except (KeyError, IndexError, TypeError) as exc:
        raise ProviderError("provider_unavailable", "ECB answer has no SDMX dataSets block") from exc
    series_map = data_set.get("series") or {}
    if not series_map:
        raise ProviderError("empty", f"ECB returned no series for {series_id}")
    if len(series_map) > 1:
        raise ProviderError(
            "input_error",
            f"the SDMX key {series_id!r} matches {len(series_map)} series",
            "Make the key more specific: fill every dimension so one series remains.",
        )
    periods = _observation_periods(structure)
    _, series_block = next(iter(series_map.items()))
    rows = []
    for index, values in (series_block.get("observations") or {}).items():
        try:
            position = int(index)
        except ValueError:
            continue
        if position >= len(periods) or not isinstance(values, list) or not values:
            continue
        rows.append((periods[position], values[0]))
    title = str(structure.get("name") or "ECB series")
    return common.build_series(
        series_id=series_id,
        title=f"{title} ({series_id})",
        unit=_unit_of(structure, series_block),
        frequency=None,
        source=SOURCE,
        rows=rows,
    )


async def fetch_series(series_id: str) -> FetchResult:
    flow, sep, key = series_id.partition("/")
    if not sep:
        raise ProviderError("input_error", "ECB series id must be FLOW/KEY, e.g. FM/B.U2.EUR.4F.KR.DFR.LEV")
    flow = common.valid_code(flow, _FLOW, "ECB flow")
    key = common.valid_code(key, _KEY, "ECB SDMX key")
    url = f"{BASE}/{flow}/{key}"
    payload, from_cache = await common.cached(
        "ecb-sdmx", {"flow": flow, "key": key}, common.TTL_OBSERVATIONS_S,
        lambda: common.request_json("GET", url, params={"format": "jsondata"}, min_gap_s=MIN_GAP_S),
        usable=lambda value: isinstance(value, dict) and "dataSets" in value,
    )
    series, dropped = parse_sdmx_json(payload, f"{flow}/{key}")
    if not series["observations"]:
        raise ProviderError("empty", f"ECB has no readable observations for {flow}/{key}")
    return FetchResult(series=series, dropped_rows=dropped, source=SOURCE, endpoint=url, from_cache=from_cache)


__all__ = ["BASE", "SOURCE", "fetch_series", "parse_sdmx_json"]
