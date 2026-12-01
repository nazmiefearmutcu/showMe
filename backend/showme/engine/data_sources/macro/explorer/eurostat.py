"""Eurostat dissemination API (JSON-stat 2.0). Keyless.

    GET https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/{dataset}
        ?format=JSON&lang=EN&geo=DE&unit=...

Every dimension except time must end up with one category, otherwise the
answer is several series at once and the explorer says which dimension is
still open. Values are read by flat index: the time position times the
time stride, with every other dimension at position zero.
"""

from __future__ import annotations

import re
from typing import Any

from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError

BASE = "https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data"
SOURCE = "Eurostat (dissemination API, JSON-stat)"
MIN_GAP_S = 0.5
_DATASET = r"[a-z0-9_]{3,60}"
_DIM = r"[A-Za-z_][A-Za-z0-9_]{0,40}"
_CODE = r"[A-Za-z0-9_.\-]{1,40}"


def parse_filters(text: str | None) -> dict[str, str]:
    """Parse ``geo=DE,unit=PC_ACT`` (comma, semicolon or ampersand separated)."""
    filters: dict[str, str] = {}
    if not text:
        return filters
    for part in re.split(r"[,;&]", text):
        part = part.strip()
        if not part:
            continue
        key, sep, value = part.partition("=")
        if not sep:
            raise ProviderError("input_error", f"filter {part!r} must look like dimension=CODE")
        key = common.valid_code(key.strip(), _DIM, "Eurostat dimension")
        filters[key] = common.valid_code(value.strip(), _CODE, "Eurostat code")
    return filters


def parse_json_stat(payload: Any) -> tuple[list[tuple[str, Any]], str | None, str | None]:
    """Return ``(time_rows, title, unit)`` from a JSON-stat 2.0 answer."""
    if not isinstance(payload, dict):
        raise ProviderError("provider_unavailable", "Eurostat answer is not a JSON object")
    ids = payload.get("id")
    sizes = payload.get("size")
    dims = payload.get("dimension")
    if not (isinstance(ids, list) and isinstance(sizes, list) and isinstance(dims, dict) and len(ids) == len(sizes)):
        raise ProviderError("provider_unavailable", "Eurostat answer is not JSON-stat 2.0")
    if "time" not in ids:
        raise ProviderError("input_error", "this Eurostat dataset has no time dimension")
    open_dims = [dim for dim, size in zip(ids, sizes) if dim != "time" and size > 1]
    if open_dims:
        raise ProviderError(
            "input_error",
            f"filters must select one value per dimension; still open: {', '.join(open_dims)}",
            "Add a filter for each open dimension, e.g. geo=DE.",
        )
    strides: dict[str, int] = {}
    stride = 1
    for dim, size in reversed(list(zip(ids, sizes))):
        strides[dim] = stride
        stride *= int(size)
    index = (dims.get("time") or {}).get("category", {}).get("index") or {}
    if isinstance(index, list):
        positions = list(enumerate(index))
        positions = [(code, pos) for pos, code in positions]
    else:
        positions = [(str(code), int(pos)) for code, pos in index.items()]
    values = payload.get("value")
    rows: list[tuple[str, Any]] = []
    for code, position in positions:
        flat = position * strides["time"]
        if isinstance(values, dict):
            raw = values.get(str(flat))
        elif isinstance(values, list) and 0 <= flat < len(values):
            raw = values[flat]
        else:
            raw = None
        rows.append((code, raw))
    title = payload.get("label")
    unit_labels = ((dims.get("unit") or {}).get("category") or {}).get("label") or {}
    unit = next(iter(unit_labels.values())) if len(unit_labels) == 1 else None
    return rows, (str(title) if title else None), (str(unit) if unit else None)


async def fetch_dataset(dataset: str, filters: dict[str, str]) -> FetchResult:
    code = common.valid_code(dataset.strip().lower(), _DATASET, "Eurostat dataset code")
    params: dict[str, Any] = {"format": "JSON", "lang": "EN", **filters}
    url = f"{BASE}/{code}"
    payload, from_cache = await common.cached(
        "eurostat", {"dataset": code, "filters": sorted(filters.items())}, common.TTL_OBSERVATIONS_S,
        lambda: common.request_json("GET", url, params=params, min_gap_s=MIN_GAP_S),
        usable=lambda value: isinstance(value, dict) and "dimension" in value,
    )
    rows, title, unit = parse_json_stat(payload)
    series, dropped = common.build_series(
        series_id=code + ("?" + ",".join(f"{k}={v}" for k, v in sorted(filters.items())) if filters else ""),
        title=title or code,
        unit=unit,
        frequency=None,
        source=SOURCE,
        rows=rows,
    )
    if not series["observations"]:
        raise ProviderError("empty", f"Eurostat has no observations for {code} with these filters")
    return FetchResult(series=series, dropped_rows=dropped, source=SOURCE, endpoint=url, from_cache=from_cache)


__all__ = ["BASE", "SOURCE", "fetch_dataset", "parse_filters", "parse_json_stat"]
