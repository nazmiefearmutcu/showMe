"""US Bureau of Labor Statistics Public Data API.

    POST https://api.bls.gov/publicAPI/v1/timeseries/data/   keyless, light use
    POST https://api.bls.gov/publicAPI/v2/timeseries/data/   with BLS_API_KEY (free)

The v1 quota is small: a daily threshold answers REQUEST_NOT_PROCESSED with a
message, reported as rate_limited (never as stale numbers). The series id
carries its survey in the first two letters and the seasonal-adjustment flag
in the third (S = seasonally adjusted, U = not adjusted).
"""

from __future__ import annotations

import os
import re
from typing import Any

from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError

V1 = "https://api.bls.gov/publicAPI/v1/timeseries/data/"
V2 = "https://api.bls.gov/publicAPI/v2/timeseries/data/"
SOURCE = "US Bureau of Labor Statistics (Public Data API)"
MIN_GAP_S = 2.0
KEY_ENV = "BLS_API_KEY"
# Longest span one request may ask for: 10 years keyless (v1), 20 with a key (v2).
SPAN_V1_YEARS = 10
SPAN_V2_YEARS = 20
SURVEYS: dict[str, str] = {
    "CE": "Current Employment Statistics (payrolls)",
    "LN": "Labor Force Statistics (household survey)",
    "CU": "Consumer Price Index, urban consumers",
    "WP": "Producer Price Index",
    "JT": "JOLTS (job openings and turnover)",
    "CI": "Employment Cost Index",
    "PR": "Major Sector Productivity and Costs",
    "SM": "State and Area Employment",
    "LA": "Local Area Unemployment Statistics",
}
_SERIES = re.compile(r"[A-Z]{2}[A-Z0-9]{6,17}")


def api_key() -> str:
    return os.environ.get(KEY_ENV, "").strip()


def validate_series_id(series_id: str) -> tuple[str, str, str | None]:
    """Return ``(id, survey_prefix, seasonal)``; raise input_error when malformed."""
    sid = (series_id or "").strip().upper()
    if not _SERIES.fullmatch(sid):
        raise ProviderError("input_error", f"{series_id!r} is not a BLS series id (letters and digits, e.g. LNS14000000)")
    prefix = sid[:2]
    if prefix not in SURVEYS:
        known = ", ".join(sorted(SURVEYS))
        raise ProviderError("input_error", f"BLS survey prefix {prefix!r} is not in the explorer ({known})")
    seasonal = {"S": "SA", "U": "NSA"}.get(sid[2])
    return sid, prefix, seasonal


def _period_iso(year: str, period: str) -> str | None:
    """ISO date for a BLS period. M13 (annual average inside a monthly series) is dropped:
    mapping it onto January would collide with the real January value."""
    if period == "M13" or not year.isdigit():
        return None
    number = period[1:]
    if not number.isdigit():
        return None
    index = int(number)
    if period.startswith("M"):
        return common.parse_period(f"{year}-{index:02d}")
    if period.startswith("Q") and 1 <= index <= 4:
        return common.parse_period(f"{year}Q{index}")
    if period.startswith("S") and index in (1, 2):
        return common.parse_period(f"{year}-S{index}")
    if period == "A01":
        return common.parse_period(year)
    return None


_PERIOD_FREQUENCY = {"M": "monthly", "Q": "quarterly", "S": "semiannual", "A": "annual"}


async def fetch_series(series_id: str, *, start_year: int | None, end_year: int) -> FetchResult:
    sid, prefix, seasonal = validate_series_id(series_id)
    key = api_key()
    span = SPAN_V2_YEARS if key else SPAN_V1_YEARS
    notes: list[str] = []
    earliest = end_year - span + 1
    if start_year is None or start_year < earliest:
        asked = "all history" if start_year is None else f"from {start_year}"
        start_year = earliest
        notes.append(
            f"BLS answers at most {span} years per request: showing {start_year}-{end_year} ({asked} was requested)"
        )
    body: dict[str, Any] = {"seriesid": [sid], "startyear": str(start_year), "endyear": str(end_year)}
    url = V2 if key else V1
    if key:
        body["registrationkey"] = key
    payload, from_cache = await common.cached(
        "bls", {"series": sid, "start": start_year, "end": end_year, "v2": bool(key)}, common.TTL_OBSERVATIONS_S,
        lambda: common.request_json("POST", url, json_body=body, min_gap_s=MIN_GAP_S),
        usable=lambda value: isinstance(value, dict) and value.get("status") == "REQUEST_SUCCEEDED",
    )
    status = payload.get("status") if isinstance(payload, dict) else None
    if status != "REQUEST_SUCCEEDED":
        messages = " ".join(str(item) for item in (payload.get("message") or [])) if isinstance(payload, dict) else ""
        text = messages or str(status or "no status")
        lowered = text.lower()
        if any(word in lowered for word in ("threshold", "quota", "limit", "exceed")):
            raise ProviderError(
                "rate_limited",
                f"BLS daily quota reached: {text[:200]}",
                "Set BLS_API_KEY (free registration) for a higher quota, or retry later.",
            )
        raise ProviderError("provider_unavailable", f"BLS answered {status or 'without status'}: {text[:200]}")
    results = (payload.get("Results") or {}).get("series") or []
    data = results[0].get("data") if results and isinstance(results[0], dict) else None
    if not data:
        raise ProviderError("empty", f"BLS returned no observations for {sid} in {start_year}-{end_year}")
    rows = []
    frequency = None
    for item in data:
        period = str(item.get("period") or "")
        frequency = frequency or _PERIOD_FREQUENCY.get(period[:1])
        iso = _period_iso(str(item.get("year") or ""), period)
        if iso is None:
            continue
        rows.append((iso, item.get("value")))
    series, dropped = common.build_series(
        series_id=sid,
        title=f"{SURVEYS[prefix]}: {sid}" + (f" ({seasonal})" if seasonal else ""),
        unit=None,
        frequency=frequency,
        source=SOURCE,
        rows=rows,
    )
    if not series["observations"]:
        raise ProviderError("empty", f"BLS series {sid} has no readable periods")
    return FetchResult(
        series=series,
        dropped_rows=dropped,
        source=SOURCE + (" with key" if key else " (keyless)"),
        endpoint=url,
        from_cache=from_cache,
        notes=notes + ([f"seasonal adjustment: {seasonal}"] if seasonal else []),
    )


__all__ = ["SOURCE", "SURVEYS", "fetch_series", "validate_series_id"]
