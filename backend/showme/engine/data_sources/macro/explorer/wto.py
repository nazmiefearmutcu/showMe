"""WTO Timeseries API (trade statistics). Requires a subscription key.

    GET https://api.wto.org/timeseries/v1/data?i=INDICATOR&r=REPORTER&ps=YEARS&fmt=json
    header: Ocp-Apim-Subscription-Key: <WTO_API_KEY>

The key is read from the ``WTO_API_KEY`` environment variable. Without it
the adapter answers ``key_missing`` before any network call, and the pane
names the variable. The key travels only in the request header: it is not in
the URL, the cache key, or any response. A series id is ``INDICATOR/REPORTER``
(reporter as the UN M49 numeric code).
"""

from __future__ import annotations

import os
from typing import Any

from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError

KEY_ENV = "WTO_API_KEY"
BASE = "https://api.wto.org/timeseries/v1/data"
SOURCE = "WTO Timeseries API"
MIN_GAP_S = 1.0
_INDICATOR = r"[A-Za-z0-9_.\-]{3,40}"
_REPORTER = r"[0-9]{1,4}"


def api_key() -> str:
    return os.environ.get(KEY_ENV, "").strip()


def _rows(payload: Any) -> list[dict[str, Any]]:
    if isinstance(payload, dict):
        for key in ("Dataset", "data", "Data"):
            if isinstance(payload.get(key), list):
                return [row for row in payload[key] if isinstance(row, dict)]
        return []
    if isinstance(payload, list):
        return [row for row in payload if isinstance(row, dict)]
    return []


async def fetch_series(series_id: str, *, start_year: int | None, end_year: int | None) -> FetchResult:
    key = api_key()
    if not key:
        raise ProviderError(
            "key_missing",
            f"WTO needs a subscription key in {KEY_ENV}",
            f"Request a WTO Timeseries API key and set {KEY_ENV}. Trade series without a key stay in DBnomics.",
        )
    indicator_raw, sep, reporter_raw = (series_id or "").strip().partition("/")
    if not sep:
        raise ProviderError("input_error", "WTO series id is INDICATOR/REPORTER, e.g. HS_M_0010/840")
    indicator = common.valid_code(indicator_raw.strip(), _INDICATOR, "WTO indicator")
    reporter = common.valid_code(reporter_raw.strip(), _REPORTER, "WTO reporter (M49 code)")
    params: dict[str, Any] = {"i": indicator, "r": reporter, "fmt": "json", "mode": "full"}
    if start_year is not None and end_year is not None:
        params["ps"] = ",".join(str(year) for year in range(start_year, end_year + 1))
    payload, from_cache = await common.cached(
        "wto", {"indicator": indicator, "reporter": reporter, "ps": params.get("ps", "")},
        common.TTL_OBSERVATIONS_S,
        lambda: common.request_json(
            "GET", BASE, params=params, min_gap_s=MIN_GAP_S,
            headers={"Ocp-Apim-Subscription-Key": key},
        ),
        usable=lambda value: value is not None,
    )
    rows = _rows(payload)
    pairs = [(str(row.get("Year") or row.get("Period") or ""), row.get("Value")) for row in rows]
    if not pairs:
        raise ProviderError(
            "empty", f"WTO has no {indicator} values for reporter {reporter} in this window",
            "Widen the year range or check the indicator code.",
        )
    title = str(rows[0].get("IndicatorName") or rows[0].get("Indicator") or indicator)
    series, dropped = common.build_series(
        series_id=f"{indicator}/{reporter}",
        title=f"{title} (reporter {reporter})",
        unit=str(rows[0].get("Unit")) if rows[0].get("Unit") else None,
        frequency="annual",
        source=SOURCE,
        rows=pairs,
    )
    return FetchResult(series=series, dropped_rows=dropped, source=SOURCE, endpoint=BASE,
                       from_cache=from_cache)


__all__ = ["BASE", "KEY_ENV", "SOURCE", "api_key", "fetch_series"]
