"""Shared SDMX-JSON data-message parser (SDMX 2.1 jsondata layout).

Used by the ECB Data Portal and the OECD SDMX API, which both answer with the
same structure: ``structure`` (dimensions, attributes, names) and ``dataSets``
(series keyed by ``i:j:k`` dimension positions, each with observations keyed
by observation position).

A key that matches several series is an ``input_error`` that lists the
candidate keys: the parser never picks the first series silently.
"""

from __future__ import annotations

from typing import Any

from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError

MAX_CANDIDATES = 40


def observation_periods(structure: dict[str, Any], label: str) -> list[str]:
    dims = (structure.get("dimensions") or {}).get("observation") or []
    time_dim = next((dim for dim in dims if dim.get("id") in ("TIME_PERIOD", "TIME")), None)
    if time_dim is None:
        raise ProviderError("provider_unavailable", f"{label} answer has no time dimension")
    return [str(value.get("id")) for value in time_dim.get("values") or []]


def unit_of(structure: dict[str, Any], series: dict[str, Any]) -> str | None:
    """The UNIT_MEASURE attribute of one series, or None when the message does not state it."""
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


def candidate_keys(structure: dict[str, Any], series_map: dict[str, Any]) -> list[str]:
    """Readable SDMX keys (dimension value ids joined with dots) for each series position."""
    dims = (structure.get("dimensions") or {}).get("series") or []
    keys: list[str] = []
    for position_key in series_map:
        parts = position_key.split(":")
        values: list[str] = []
        for dim_index, raw in enumerate(parts):
            try:
                options = dims[dim_index].get("values") or []
                entry = options[int(raw)]
                values.append(str(entry.get("id") or raw))
            except (IndexError, ValueError, TypeError, AttributeError):
                values.append(raw)
        keys.append(".".join(values))
    return keys[:MAX_CANDIDATES]


def parse_sdmx_json(
    payload: Any,
    series_id: str,
    *,
    label: str,
    source: str,
    title_fallback: str,
) -> tuple[dict[str, Any], int]:
    """Return ``(series, dropped_rows)`` from an SDMX-JSON data message.

    ``label`` names the provider in error text ("ECB", "OECD").
    """
    try:
        structure = payload["structure"]
        data_set = payload["dataSets"][0]
    except (KeyError, IndexError, TypeError) as exc:
        raise ProviderError("provider_unavailable", f"{label} answer has no SDMX dataSets block") from exc
    series_map = data_set.get("series") or {}
    if not series_map:
        raise ProviderError("empty", f"{label} returned no series for {series_id}")
    if len(series_map) > 1:
        candidates = candidate_keys(structure, series_map)
        raise ProviderError(
            "input_error",
            f"the SDMX key {series_id!r} matches {len(series_map)} series",
            "Fill more dimensions of the key so that one series remains, or pick a candidate key.",
            details={"candidates": candidates, "series_count": len(series_map)},
        )
    periods = observation_periods(structure, label)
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
    title = str(structure.get("name") or title_fallback)
    return common.build_series(
        series_id=series_id,
        title=f"{title} ({series_id})",
        unit=unit_of(structure, series_block),
        frequency=None,
        source=source,
        rows=rows,
    )


__all__ = ["FetchResult", "candidate_keys", "observation_periods", "parse_sdmx_json", "unit_of"]
