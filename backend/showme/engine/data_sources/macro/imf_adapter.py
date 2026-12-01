"""IMF DataMapper API (keyless): indicator catalogue, country catalogue and values.

    GET https://www.imf.org/external/datamapper/api/v1/indicators          indicator catalogue
    GET https://www.imf.org/external/datamapper/api/v1/countries           country catalogue (ISO3)
    GET https://www.imf.org/external/datamapper/api/v1/{indicator}/{ISO3}/{ISO3}...   values

DataMapper values mix IMF actuals and WEO projections for recent years; the
adapter does not separate them because the API does not mark them. A year with
no published value is a gap (null), never zero.
"""

from __future__ import annotations

import re
from typing import Any

import httpx
import pandas as pd

from showme.engine.core.base_data_source import BaseDataSource, DataKind, DataRequest, DataSourceError
from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer.common import ProviderError

BASE = "https://www.imf.org/external/datamapper/api/v1"
SOURCE = "IMF DataMapper (imf.org)"
MIN_GAP_S = 0.5
MAX_COUNTRIES = 12
_INDICATOR = r"[A-Za-z0-9_]{2,40}"
_ISO3 = r"[A-Z]{3}"


class IMFAdapter(BaseDataSource):
    name = "imf"
    supported_kinds = (DataKind.ECON_SERIES,)
    rate_limit_rps = 2.0

    def __init__(self, config: dict[str, Any] | None = None) -> None:
        super().__init__(config)
        self.base_url = (config or {}).get("base_url", BASE)
        self._client: httpx.AsyncClient | None = None

    async def _client_(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(base_url=self.base_url, timeout=self.timeout_seconds)
        return self._client

    async def fetch(self, request: DataRequest) -> Any:
        ind = (request.instrument.symbol if request.instrument else None) or (
            request.symbols[0] if request.symbols else None
        )
        country = request.extra.get("country", "USA")
        if not ind:
            raise DataSourceError("IMF requires indicator code (e.g. 'NGDP_RPCH')")
        client = await self._client_()
        r = await client.get(f"/{ind}/{country}")
        r.raise_for_status()
        data = (r.json() or {}).get("values", {}).get(ind, {}).get(country, {})
        df = pd.DataFrame([{"year": int(k), "value": v} for k, v in data.items()])
        return df.set_index("year").sort_index() if not df.empty else df


def _label(entry: Any) -> str:
    if isinstance(entry, dict):
        return str(entry.get("label") or entry.get("name") or "")
    return str(entry or "")


async def list_indicators() -> list[dict[str, Any]]:
    """Indicator catalogue rows: code, label, description, dataset, unit and scale when the API states them."""
    payload, _ = await common.cached(
        "imf-indicators", {}, common.TTL_LONG_CATALOG_S,
        lambda: common.request_json("GET", f"{BASE}/indicators", min_gap_s=MIN_GAP_S),
        usable=lambda value: isinstance(value, dict) and isinstance(value.get("indicators"), dict),
    )
    rows: list[dict[str, Any]] = []
    for code, entry in (payload.get("indicators") or {}).items():
        if not isinstance(entry, dict):
            entry = {"label": entry}
        rows.append({
            "code": str(code),
            "label": _label(entry) or str(code),
            "description": str(entry.get("description") or "") or None,
            "dataset": str(entry.get("dataset") or entry.get("source") or "") or None,
            "unit": str(entry["unit"]) if entry.get("unit") else None,
            "scale": str(entry["scale"]) if entry.get("scale") else None,
        })
    return rows


async def list_countries() -> list[dict[str, str]]:
    payload, _ = await common.cached(
        "imf-countries", {}, common.TTL_LONG_CATALOG_S,
        lambda: common.request_json("GET", f"{BASE}/countries", min_gap_s=MIN_GAP_S),
        usable=lambda value: isinstance(value, dict) and isinstance(value.get("countries"), dict),
    )
    rows = []
    for code, entry in (payload.get("countries") or {}).items():
        if re.fullmatch(_ISO3, str(code)):
            rows.append({"iso3": str(code), "name": _label(entry) or str(code)})
    return rows


async def search_indicators(query: str, *, limit: int = 60) -> list[dict[str, Any]]:
    """Every token must appear in the code, label or description (case-insensitive)."""
    tokens = [token for token in re.split(r"\s+", (query or "").lower().strip()) if token]
    catalogue = await list_indicators()
    if not tokens:
        return catalogue[:limit]
    hits: list[dict[str, Any]] = []
    for row in catalogue:
        haystack = f"{row['code']} {row['label']} {row.get('description') or ''}".lower()
        if all(token in haystack for token in tokens):
            hits.append(row)
            if len(hits) >= limit:
                break
    return hits


async def fetch_values(
    indicator: str,
    countries: list[str],
    *,
    start_year: int | None,
    end_year: int | None,
) -> dict[str, Any]:
    """Values of one indicator for several countries, filtered to ``start_year``..``end_year``.

    Each country comes back as ``{iso3, name, observations, dropped_rows, has_values}``.
    A country with no published values has an empty or all-null list, never zeros.
    """
    code = common.valid_code(indicator.strip(), _INDICATOR, "IMF indicator")
    isos = [common.valid_code(item.strip().upper(), _ISO3, "IMF country code")
            for item in countries if item.strip()]
    if not isos:
        raise ProviderError("input_error", "choose at least one country (ISO3, for example USA)")
    if len(isos) > MAX_COUNTRIES:
        raise ProviderError("input_error", f"choose at most {MAX_COUNTRIES} countries per request")
    url = f"{BASE}/{code}/{'/'.join(isos)}"
    payload, from_cache = await common.cached(
        "imf-values", {"indicator": code, "countries": isos}, common.TTL_OBSERVATIONS_S,
        lambda: common.request_json("GET", url, min_gap_s=MIN_GAP_S),
        usable=lambda value: isinstance(value, dict) and isinstance(value.get("values"), dict),
    )
    by_country = ((payload.get("values") or {}).get(code)) or {}
    names = {item["iso3"]: item["name"] for item in await list_countries()}
    series = []
    for iso in isos:
        raw = by_country.get(iso) or {}
        rows = []
        for year, value in raw.items():
            if not re.fullmatch(r"\d{4}", str(year)):
                continue
            if start_year is not None and int(year) < start_year:
                continue
            if end_year is not None and int(year) > end_year:
                continue
            rows.append((f"{year}-01-01", value))
        observations, dropped = common.clean_rows(rows)
        series.append({
            "iso3": iso,
            "name": names.get(iso, iso),
            "observations": observations,
            "dropped_rows": dropped,
            "has_values": any(item["value"] is not None for item in observations),
        })
    meta = next((row for row in await list_indicators() if row["code"] == code), None) or {}
    return {
        "indicator": {
            "code": code,
            "label": meta.get("label") or code,
            "unit": meta.get("unit"),
            "scale": meta.get("scale"),
            "dataset": meta.get("dataset"),
            "description": meta.get("description"),
        },
        "series": series,
        "endpoint": url,
        "from_cache": from_cache,
    }


__all__ = [
    "BASE",
    "IMFAdapter",
    "MAX_COUNTRIES",
    "SOURCE",
    "fetch_values",
    "list_countries",
    "list_indicators",
    "search_indicators",
]
