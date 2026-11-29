"""ILOSTAT (International Labour Organization) via its SDMX REST API. Keyless.

    GET https://sdmx.ilo.org/rest/data/ILO,{dataflow}/{key}?format=jsondata&startPeriod=Y0&endPeriod=Y1

A series id is ``DATAFLOW/KEY``: the dataflow code and the SDMX key with one
value per dimension, dot separated. The key may carry the token ``{area}``,
which is replaced by the country the explorer was given (ISO3, for example
USA), so one preset serves any country. A key that still matches several
series is an input error that names the problem, never an average.

Observations come from SDMX-JSON (format ``jsondata``): the time periods
are the observation dimension, and each series observation is ``[value, ...]``
keyed by its time index. Missing values are null (gaps).
"""

from __future__ import annotations

from typing import Any

from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError

BASE = "https://sdmx.ilo.org/rest/data"
SOURCE = "ILOSTAT (ILO SDMX REST API)"
MIN_GAP_S = 0.5
AREA_TOKEN = "{area}"
_FLOW = r"[A-Za-z0-9_]{3,80}"
_KEY = r"[A-Za-z0-9_.+\-{}]{1,200}"
_ISO3 = r"[A-Za-z]{3}"


def _split(series_id: str) -> tuple[str, str]:
    flow_raw, sep, key_raw = (series_id or "").strip().partition("/")
    if not sep or not key_raw.strip():
        raise ProviderError(
            "input_error",
            "ILOSTAT series id is DATAFLOW/KEY, e.g. DF_UNE_DEAP_SEX_AGE_RT/{area}.A.UNE_DEAP_RT.SEX_T.AGE_YTHADULT_YGE15",
        )
    flow = common.valid_code(flow_raw.strip(), _FLOW, "ILOSTAT dataflow")
    key = common.valid_code(key_raw.strip(), _KEY, "ILOSTAT key")
    return flow, key


def _dimension_groups(structure: dict[str, Any], group: str) -> list[list[dict[str, Any]]]:
    dims = (structure.get("dimensions") or {}).get(group) or []
    return [list(dim.get("values") or []) for dim in dims if isinstance(dim, dict)]


def _is_sdmx_message(value: Any) -> bool:
    """A cacheable answer is an SDMX-JSON data message (1.0 or 2.0 envelope)."""
    if not isinstance(value, dict):
        return False
    body = value.get("data") if isinstance(value.get("data"), dict) else value
    return "dataSets" in body


def parse_sdmx_json(payload: Any) -> tuple[list[tuple[str, Any]], str | None, int]:
    """Return ``(rows, title, series_count)`` from an SDMX-JSON data message.

    ``rows`` holds the ``(period, value)`` pairs of the one matched series.
    The caller rejects any ``series_count`` other than one.
    """
    if not isinstance(payload, dict):
        raise ProviderError("provider_unavailable", "ILOSTAT answer is not an SDMX-JSON object")
    # SDMX-JSON 2.0 (format=jsondata today) nests dataSets and structures under "data";
    # 1.0 keeps them at the top level. Both carry the same series and observation maps.
    if isinstance(payload.get("data"), dict) and "dataSets" in payload["data"]:
        body = payload["data"]
        structures = body.get("structures") or []
        structure = structures[0] if structures and isinstance(structures[0], dict) else {}
    else:
        body = payload
        structure = payload.get("structure") or {}
    datasets = body.get("dataSets") or []
    if not isinstance(datasets, list) or not datasets or not isinstance(datasets[0], dict):
        return [], None, 0
    series_map = datasets[0].get("series") or {}
    if not isinstance(series_map, dict) or not series_map:
        return [], None, 0
    if len(series_map) != 1:
        return [], None, len(series_map)
    observation_groups = _dimension_groups(structure, "observation")
    times = [str(item.get("id")) for item in observation_groups[0]] if observation_groups else []
    series_dims = _dimension_groups(structure, "series")
    (series_key, series_body), = series_map.items()
    title_parts: list[str] = []
    for position, index_text in enumerate(str(series_key).split(":")):
        if position < len(series_dims) and index_text.isdigit() and int(index_text) < len(series_dims[position]):
            title_parts.append(str(series_dims[position][int(index_text)].get("name") or ""))
    title = " · ".join(part for part in title_parts if part) or None
    rows: list[tuple[str, Any]] = []
    for obs_index, cell in (series_body.get("observations") or {}).items():
        if not str(obs_index).isdigit() or int(obs_index) >= len(times):
            continue
        value = cell[0] if isinstance(cell, list) and cell else None
        rows.append((times[int(obs_index)], value))
    return rows, title, 1


async def fetch_series(
    series_id: str, *, country: str | None, start_year: int | None, end_year: int | None,
) -> FetchResult:
    flow, key = _split(series_id)
    if AREA_TOKEN in key:
        if not country:
            raise ProviderError(
                "input_error", "this ILOSTAT series needs a country (ISO3, for example USA)",
                "Enter a country code in the Country field.",
            )
        area = common.valid_code(country.strip().upper(), _ISO3, "ILOSTAT country code")
        key = key.replace(AREA_TOKEN, area)
    params: dict[str, Any] = {"format": "jsondata"}
    if start_year is not None:
        params["startPeriod"] = str(start_year)
    if end_year is not None:
        params["endPeriod"] = str(end_year)
    url = f"{BASE}/ILO,{flow}/{key}"
    payload, from_cache = await common.cached(
        "ilostat",
        {"flow": flow, "key": key, "start": params.get("startPeriod", ""), "end": params.get("endPeriod", "")},
        common.TTL_OBSERVATIONS_S,
        lambda: common.request_json("GET", url, params=params, min_gap_s=MIN_GAP_S),
        usable=_is_sdmx_message,
    )
    rows, title, count = parse_sdmx_json(payload)
    if count > 1:
        raise ProviderError(
            "input_error",
            f"ILOSTAT key {key} matches {count} series; fix every dimension to one code",
            "Use one code per dimension, or pick a preset.",
        )
    if not rows:
        raise ProviderError(
            "empty", f"ILOSTAT has no observations for {flow}/{key} in this window",
            "Widen the date range or try another country.",
        )
    series, dropped = common.build_series(
        series_id=f"{flow}/{key}",
        title=f"{title or flow} ({flow})",
        unit=None,
        frequency=None,
        source=SOURCE,
        rows=rows,
    )
    return FetchResult(series=series, dropped_rows=dropped, source=SOURCE, endpoint=url,
                       from_cache=from_cache)


__all__ = ["BASE", "SOURCE", "fetch_series", "parse_sdmx_json"]
