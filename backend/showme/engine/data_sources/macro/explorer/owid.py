"""Our World in Data (OWID) grapher CSV, one chart slug per series. Keyless.

    GET https://ourworldindata.org/grapher/{slug}.csv?csvType=filtered&country=~{ENTITY}

A series id is the grapher slug (for example ``life-expectancy``). The
country is the OWID entity code: an ISO3 code (USA) or ``OWID_WRL`` for the
world. The first column that is not Entity, Code or Year is the value.
Empty cells are gaps (null).
"""

from __future__ import annotations

import csv
import io
from typing import Any

from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError

BASE = "https://ourworldindata.org/grapher"
SOURCE = "Our World in Data (grapher CSV)"
DEFAULT_ENTITY = "OWID_WRL"
MIN_GAP_S = 0.5
_SLUG = r"[a-z0-9][a-z0-9\-]{1,120}"
_CODE = r"[A-Za-z0-9_]{2,12}"
_META = {"entity", "code", "year", "day"}


def parse_grapher_csv(text: str, code: str) -> tuple[list[tuple[str, Any]], str | None]:
    """Return ``(rows, value_column)`` for one entity code from grapher CSV text."""
    reader = csv.DictReader(io.StringIO(text))
    fields = [name for name in (reader.fieldnames or []) if name]
    value_columns = [name for name in fields if name.strip().lower() not in _META]
    if not value_columns:
        return [], None
    value_column = value_columns[0]
    time_column = next((name for name in fields if name.strip().lower() in ("year", "day")), None)
    code_column = next((name for name in fields if name.strip().lower() == "code"), None)
    if time_column is None or code_column is None:
        return [], value_column
    rows: list[tuple[str, Any]] = []
    for record in reader:
        if str(record.get(code_column) or "").strip() != code:
            continue
        rows.append((str(record.get(time_column) or "").strip(), record.get(value_column)))
    return rows, value_column


async def fetch_series(
    series_id: str, *, country: str | None, start_year: int | None, end_year: int | None,
) -> FetchResult:
    slug = common.valid_code((series_id or "").strip().lower(), _SLUG, "OWID chart slug")
    entity = common.valid_code((country or DEFAULT_ENTITY).strip().upper(), _CODE, "OWID entity code")
    url = f"{BASE}/{slug}.csv"
    params: dict[str, Any] = {"csvType": "filtered", "country": f"~{entity}"}
    text, from_cache = await common.cached(
        "owid", {"slug": slug, "entity": entity},
        common.TTL_OBSERVATIONS_S,
        lambda: common.request_text(url, params=params, min_gap_s=MIN_GAP_S),
        usable=lambda value: isinstance(value, str) and "Entity" in value[:200],
    )
    rows, value_column = parse_grapher_csv(text.lstrip("﻿"), entity)
    if value_column is None:
        raise ProviderError("empty", f"OWID chart {slug} has no value column")
    if not rows:
        raise ProviderError(
            "empty", f"OWID chart {slug} has no rows for {entity}",
            "Pick another entity code (ISO3, or OWID_WRL for the world).",
        )
    if start_year is not None:
        rows = [(period, value) for period, value in rows if period[:4].isdigit() and int(period[:4]) >= start_year]
    if end_year is not None:
        rows = [(period, value) for period, value in rows if period[:4].isdigit() and int(period[:4]) <= end_year]
    series, dropped = common.build_series(
        series_id=f"{slug}/{entity}",
        title=f"{value_column} ({entity})",
        unit=None,
        frequency=None,
        source=SOURCE,
        rows=rows,
    )
    return FetchResult(series=series, dropped_rows=dropped, source=SOURCE, endpoint=url,
                       from_cache=from_cache)


__all__ = ["BASE", "DEFAULT_ENTITY", "SOURCE", "fetch_series", "parse_grapher_csv"]
