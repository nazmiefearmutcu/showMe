"""OECD SDMX adapter (keyless). Dataflow search and SDMX-JSON data to normalised rows.

    GET https://sdmx.oecd.org/public/rest/dataflow/all?format=jsondata     dataflow catalogue
    GET https://sdmx.oecd.org/public/rest/data/{dataflow}/{key}?format=jsondata

The data key is a dot-separated list of dimension values, one per dimension
of the dataflow (for most OECD flows the first two are FREQ and REF_AREA).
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
        lambda: common.request_json("GET", f"{BASE}/dataflow/all", params={"format": "jsondata"}, min_gap_s=MIN_GAP_S),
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


def compose_key(frequency: str, countries: str, rest: str = "") -> str:
    """The SDMX key for the frequency and country controls, plus optional remaining positions."""
    head = f"{frequency}.{countries}" if countries else frequency
    return f"{head}.{rest}" if rest else head


async def fetch_series(dataflow: str, key: str) -> FetchResult:
    flow = common.valid_code(dataflow, _FLOW, "OECD dataflow")
    sdmx_key = common.valid_code(key, _KEY, "OECD SDMX key") if key else ""
    url = f"{BASE}/data/{flow}/{sdmx_key}"
    payload, from_cache = await common.cached(
        "oecd-sdmx", {"flow": flow, "key": sdmx_key}, common.TTL_OBSERVATIONS_S,
        lambda: common.request_json("GET", url, params={"format": "jsondata"}, min_gap_s=MIN_GAP_S),
        usable=lambda value: isinstance(value, dict) and "dataSets" in value,
    )
    series_id = f"{flow}/{sdmx_key}"
    series, dropped = sdmx_json.parse_sdmx_json(
        payload, series_id, label="OECD", source=SOURCE, title_fallback="OECD series",
    )
    if not series["observations"]:
        raise ProviderError("empty", f"OECD has no readable observations for {series_id}")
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
    "BASE", "FREQUENCIES", "OECDAdapter", "SOURCE", "compose_key", "fetch_series",
    "list_dataflows", "parse_dataflows", "search_dataflows",
]
