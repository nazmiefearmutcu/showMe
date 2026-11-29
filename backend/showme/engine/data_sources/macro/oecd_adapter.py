"""OECD SDMX adapter (keyless). Dataflow search and SDMX-JSON data to normalised rows.

    GET https://sdmx.oecd.org/public/rest/dataflow/all                     dataflow catalogue
    GET https://sdmx.oecd.org/public/rest/dataflow/{agency}/{id}/{version}?references=datastructure
    GET https://sdmx.oecd.org/public/rest/data/{dataflow}/{key}?format=jsondata

Structure queries are answered only for the SDMX structure JSON media type (the
``format=`` parameter is refused with HTTP 406), so they send that Accept header.

The data key is a dot-separated list of dimension values, one per dimension of
the dataflow, in the order its data structure declares them (FREQ and REF_AREA
are not always first: national accounts flows put ADJUSTMENT between them).
Empty positions are wildcards. A key that matches several series is an
input_error that lists the candidate keys; the adapter never picks one.
"""

from __future__ import annotations

import re
from typing import Any

from showme.engine.core.base_data_source import BaseDataSource, DataKind, DataRequest, DataSourceError
from showme.engine.data_sources.macro.explorer import common, sdmx_json
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError

BASE = "https://sdmx.oecd.org/public/rest"
SOURCE = "OECD SDMX (sdmx.oecd.org)"
MIN_GAP_S = 0.5
FREQUENCIES = {"A": "annual", "Q": "quarterly", "M": "monthly"}
STRUCTURE_ACCEPT = "application/vnd.sdmx.structure+json; version=1.0; charset=utf-8"
_FLOW = r"[A-Za-z0-9_.,@\-+]{1,120}"
_KEY = r"[A-Za-z0-9_.+\-*]{0,200}"


def _name(value: Any) -> str:
    """SDMX names are a string, a {lang: text} map, or a list of {lang, value} items."""
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        return str(value.get("en") or next(iter(value.values()), "") or "")
    if isinstance(value, list):
        for item in value:
            if isinstance(item, dict) and item.get("lang") in ("en", None):
                return str(item.get("value") or "")
        if value and isinstance(value[0], dict):
            return str(value[0].get("value") or "")
    return ""


def parse_dataflows(payload: Any) -> list[dict[str, str]]:
    """Dataflow rows from an SDMX-JSON structure message (``data.dataflows``)."""
    block = payload.get("data") if isinstance(payload, dict) else None
    flows = (block or {}).get("dataflows") if isinstance(block, dict) else None
    if flows is None and isinstance(payload, dict):
        flows = payload.get("dataflows")
    rows: list[dict[str, str]] = []
    for flow in flows or []:
        if not isinstance(flow, dict) or not flow.get("id"):
            continue
        agency = str(flow.get("agencyID") or flow.get("agency") or "")
        version = str(flow.get("version") or "")
        rows.append({
            "id": str(flow["id"]),
            "agency": agency,
            "version": version,
            "name": _name(flow.get("name")) or str(flow["id"]),
            "ref": ",".join(part for part in (agency, str(flow["id"]), version) if part),
        })
    return rows


async def list_dataflows() -> list[dict[str, str]]:
    payload, _ = await common.cached(
        "oecd-dataflows", {}, common.TTL_LONG_CATALOG_S,
        lambda: common.request_json(
            "GET", f"{BASE}/dataflow/all", headers={"Accept": STRUCTURE_ACCEPT}, min_gap_s=MIN_GAP_S,
        ),
        usable=lambda value: isinstance(value, dict) and bool(parse_dataflows(value)),
    )
    return parse_dataflows(payload)


async def search_dataflows(query: str, *, limit: int = 30) -> list[dict[str, str]]:
    """Case-insensitive token search over dataflow id and name (every token must match)."""
    tokens = [token for token in re.split(r"\s+", (query or "").lower().strip()) if token]
    flows = await list_dataflows()
    if not tokens:
        return flows[:limit]
    hits = []
    for flow in flows:
        haystack = f"{flow['id']} {flow['name']}".lower()
        if all(token in haystack for token in tokens):
            hits.append(flow)
            if len(hits) >= limit:
                break
    return hits


def parse_dimensions(payload: Any) -> list[str]:
    """Dimension ids of the first data structure in a structure message, in key order."""
    block = payload.get("data") if isinstance(payload, dict) else None
    structures = (block or {}).get("dataStructures") if isinstance(block, dict) else None
    if not structures:
        return []
    components = (structures[0] or {}).get("dataStructureComponents") or {}
    dims = ((components.get("dimensionList") or {}).get("dimensions")) or []
    ordered = sorted(
        (d for d in dims if isinstance(d, dict) and d.get("id")),
        key=lambda d: d.get("position") if isinstance(d.get("position"), int) else 10_000,
    )
    return [str(d["id"]) for d in ordered]


async def flow_dimensions(flow: str) -> list[str]:
    """Key dimension ids for a full dataflow reference ``AGENCY,ID,VERSION`` (cached for days).

    A bare id has no agency to ask about, so it returns an empty list.
    """
    parts = [part.strip() for part in flow.split(",")]
    if len(parts) != 3 or not all(parts):
        return []
    agency, flow_id, version = (common.valid_code(p, _FLOW, "OECD dataflow") for p in parts)
    payload, _ = await common.cached(
        "oecd-dsd", {"flow": flow}, common.TTL_LONG_CATALOG_S,
        lambda: common.request_json(
            "GET", f"{BASE}/dataflow/{agency}/{flow_id}/{version}",
            params={"references": "datastructure"}, headers={"Accept": STRUCTURE_ACCEPT}, min_gap_s=MIN_GAP_S,
        ),
        usable=lambda value: isinstance(value, dict) and bool(parse_dimensions(value)),
    )
    return parse_dimensions(payload)


async def resolve_flow(flow: str) -> tuple[str, str, list[dict[str, str]]]:
    """(flow for the data path, full reference for the structure query, candidate rows).

    A full ``AGENCY,ID,VERSION`` reference is used as given. An id the catalogue holds verbatim is
    replaced by its full reference (agency and version pinned), for data and structure alike. A legacy bare id such as ``QNA``, which the current catalogue no longer has, maps
    to the one flow whose id ends in ``@DF_<id>``; several such flows are returned as candidates.
    """
    if flow.count(",") == 2:
        return flow, flow, []
    wanted = flow.strip().upper()
    rows = await list_dataflows()
    exact = [row for row in rows if row["id"].upper() == wanted]
    if exact:
        ref = exact[0]["ref"]
        return (ref if ref.count(",") == 2 else flow), ref, []
    suffix = [row for row in rows if row["id"].upper().endswith(f"@DF_{wanted}")]
    if len(suffix) == 1:
        return suffix[0]["ref"], suffix[0]["ref"], []
    return flow, "", suffix[:12]


def compose_key_for(dimensions: list[str], frequency: str, countries: list[str], values: dict[str, str]) -> str:
    """The key in the flow's own dimension order: FREQ and REF_AREA from the controls, ``values`` by id."""
    parts: list[str] = []
    for dim in dimensions:
        if dim == "FREQ":
            parts.append(frequency)
        elif dim == "REF_AREA":
            parts.append("+".join(countries))
        else:
            parts.append(values.get(dim, ""))
    return ".".join(parts)


def compose_key(frequency: str, countries: str, rest: str = "") -> str:
    """The SDMX key for the frequency and country controls, plus optional remaining positions."""
    head = f"{frequency}.{countries}" if countries else frequency
    return f"{head}.{rest}" if rest else head


def _data_message(payload: Any) -> dict[str, Any]:
    """The SDMX-JSON data message: the current API wraps it as ``{"meta", "data", "errors"}``."""
    if not isinstance(payload, dict):
        return {}
    inner = payload.get("data")
    if isinstance(inner, dict) and "dataSets" in inner:
        return inner
    return payload


def _single_dimension_name(message: dict[str, Any], dim_id: str) -> str | None:
    """The name of a series dimension's value when the message holds exactly one value for it."""
    structure = message.get("structure")
    if not isinstance(structure, dict):
        structures = message.get("structures")
        structure = structures[0] if isinstance(structures, list) and structures else {}
    dims = ((structure or {}).get("dimensions") or {}).get("series") or []
    for dim in dims:
        if isinstance(dim, dict) and dim.get("id") == dim_id:
            values = dim.get("values") or []
            if len(values) == 1 and isinstance(values[0], dict):
                return _name(values[0].get("name")) or str(values[0].get("id") or "") or None
    return None


async def fetch_series(dataflow: str, key: str) -> FetchResult:
    flow = common.valid_code(dataflow, _FLOW, "OECD dataflow")
    sdmx_key = common.valid_code(key, _KEY, "OECD SDMX key") if key else ""
    url = f"{BASE}/data/{flow}/{sdmx_key}"
    payload, from_cache = await common.cached(
        "oecd-sdmx", {"flow": flow, "key": sdmx_key}, common.TTL_OBSERVATIONS_S,
        lambda: common.request_json("GET", url, params={"format": "jsondata"}, min_gap_s=MIN_GAP_S),
        usable=lambda value: "dataSets" in _data_message(value),
    )
    series_id = f"{flow}/{sdmx_key}"
    series, dropped = sdmx_json.parse_sdmx_json(
        _data_message(payload), series_id, label="OECD", source=SOURCE, title_fallback="OECD series",
    )
    if not series["observations"]:
        raise ProviderError("empty", f"OECD has no readable observations for {series_id}")
    if not series.get("unit"):
        # OECD flows carry the unit as a key dimension (UNIT_MEASURE), not as an attribute.
        unit = _single_dimension_name(_data_message(payload), "UNIT_MEASURE")
        if unit:
            series["unit"] = unit
    return FetchResult(series=series, dropped_rows=dropped, source=SOURCE, endpoint=url, from_cache=from_cache)


class OECDAdapter(BaseDataSource):
    name = "oecd"
    supported_kinds = (DataKind.ECON_SERIES,)
    rate_limit_rps = 2.0

    def __init__(self, config: dict[str, Any] | None = None) -> None:
        super().__init__(config)
        self.base_url = (config or {}).get("base_url", BASE)

    async def fetch(self, request: DataRequest) -> Any:
        """Normalised series for ``DATAFLOW/KEY`` (instrument symbol or first symbol)."""
        ident = (request.instrument.symbol if request.instrument else None) or (
            request.symbols[0] if request.symbols else None
        )
        if not ident or "/" not in ident:
            raise DataSourceError("OECD requires DATAFLOW/KEY (e.g. 'QNA/Q.USA.B1GQ')")
        flow, _, key = ident.partition("/")
        try:
            result = await fetch_series(flow, key)
        except ProviderError as exc:
            raise DataSourceError(exc.message) from exc
        return result.series


__all__ = [
    "BASE", "FREQUENCIES", "OECDAdapter", "SOURCE", "STRUCTURE_ACCEPT", "compose_key", "compose_key_for",
    "fetch_series", "flow_dimensions", "parse_dimensions", "resolve_flow",
    "list_dataflows", "parse_dataflows", "search_dataflows",
]
