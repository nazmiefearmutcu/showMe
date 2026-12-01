"""ECB Data Portal (direct SDMX 2.1 REST, JSON format). Keyless.

Series id format is ``FLOW/KEY``, e.g. ``FM/B.U2.EUR.4F.KR.DFR.LEV`` (the
ECB deposit facility rate). The key must select exactly one series; a key
that matches several series is an input_error, never a silent first pick.

    GET https://data-api.ecb.europa.eu/service/data/{flow}/{key}?format=jsondata
"""

from __future__ import annotations

from typing import Any

from showme.engine.data_sources.macro.explorer import common, sdmx_json
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError

BASE = "https://data-api.ecb.europa.eu/service/data"
SOURCE = "ECB Data Portal (SDMX)"
MIN_GAP_S = 0.5
_FLOW = r"[A-Za-z0-9_]{1,40}"
_KEY = r"[A-Za-z0-9_.+\-]{1,200}"


def parse_sdmx_json(payload: Any, series_id: str) -> tuple[dict[str, Any], int]:
    """Return ``(series, dropped_rows)`` from an ECB SDMX-JSON data message."""
    return sdmx_json.parse_sdmx_json(
        payload, series_id, label="ECB", source=SOURCE, title_fallback="ECB series",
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
