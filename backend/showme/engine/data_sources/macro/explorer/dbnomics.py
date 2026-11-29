"""DBnomics (api.db.nomics.world, v22): keyless aggregator of official statistics.

One adapter covers the providers that DBnomics mirrors: IMF, OECD, Eurostat,
ECB, BIS, ILO and China NBS among them. Series id format is
``PROVIDER/DATASET/SERIES``.

Endpoints used:
    GET /providers                          provider list (level 1 of the browser)
    GET /datasets/{provider}                datasets of one provider (level 2)
    GET /series/{provider}/{dataset}        series of one dataset (level 3)
    GET /search?q=...&provider[]=...        free-text series search
    GET /series/{provider}/{dataset}/{code}?observations=1  one series with values
"""

from __future__ import annotations

from typing import Any

from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError

BASE = "https://api.db.nomics.world/v22"
SOURCE = "DBnomics (db.nomics.world)"
MIN_GAP_S = 0.5
_CODE = r"[A-Za-z0-9_.\-]{1,96}"


def _docs(payload: Any, key: str) -> list[dict[str, Any]]:
    """Return the ``docs`` list under ``payload[key]`` (tolerates list or dict wrappers)."""
    if not isinstance(payload, dict):
        return []
    block = payload.get(key)
    if isinstance(block, dict):
        docs = block.get("docs")
    elif isinstance(block, list):
        docs = block
    else:
        docs = None
    return [doc for doc in (docs or []) if isinstance(doc, dict)]


def _series_row(provider: str, dataset: str, doc: dict[str, Any]) -> dict[str, Any] | None:
    code = doc.get("code") or doc.get("series_code")
    if not code:
        return None
    return {
        "id": f"{provider}/{dataset}/{code}",
        "title": str(doc.get("series_name") or doc.get("name") or code),
        "provider": provider,
        "dataset": dataset,
        "series_id": str(code),
        "frequency": common.normalise_frequency(doc.get("frequency")),
        "unit": None,
    }


async def list_providers(*, bypass_cache: bool = False) -> list[dict[str, str]]:
    payload, _ = await common.cached(
        "dbnomics-providers", {}, common.TTL_LONG_CATALOG_S,
        lambda: common.request_json("GET", f"{BASE}/providers", params={"limit": 1000}, min_gap_s=MIN_GAP_S),
        bypass=bypass_cache,
    )
    rows = []
    for doc in _docs(payload, "providers"):
        code = doc.get("code")
        if code:
            rows.append({"code": str(code), "name": str(doc.get("name") or code)})
    return rows


async def list_datasets(provider: str, *, bypass_cache: bool = False) -> list[dict[str, str]]:
    code = common.valid_code(provider, _CODE, "DBnomics provider")
    payload, _ = await common.cached(
        "dbnomics-datasets", {"provider": code}, common.TTL_CATALOG_S,
        lambda: common.request_json("GET", f"{BASE}/datasets/{code}", params={"limit": 1000}, min_gap_s=MIN_GAP_S),
        bypass=bypass_cache,
    )
    rows = []
    for doc in _docs(payload, "datasets"):
        dataset = doc.get("code")
        if dataset:
            rows.append({
                "id": f"{code}/{dataset}",
                "code": str(dataset),
                "name": str(doc.get("name") or dataset),
                "provider": code,
            })
    return rows


async def list_series(
    provider: str, dataset: str, limit: int = 100, *, bypass_cache: bool = False
) -> list[dict[str, Any]]:
    prov = common.valid_code(provider, _CODE, "DBnomics provider")
    data = common.valid_code(dataset, _CODE, "DBnomics dataset")
    payload, _ = await common.cached(
        "dbnomics-series", {"provider": prov, "dataset": data, "limit": limit}, common.TTL_CATALOG_S,
        lambda: common.request_json(
            "GET", f"{BASE}/series/{prov}/{data}",
            params={"limit": limit, "offset": 0, "observations": 0}, min_gap_s=MIN_GAP_S,
        ),
        bypass=bypass_cache,
    )
    rows = [_series_row(prov, data, doc) for doc in _docs(payload, "series")]
    return [row for row in rows if row is not None]


async def search(
    query: str, *, provider: str | None = None, limit: int = 30, bypass_cache: bool = False
) -> list[dict[str, Any]]:
    params: dict[str, Any] = {"q": query, "limit": limit, "offset": 0}
    if provider:
        params["provider[]"] = common.valid_code(provider, _CODE, "DBnomics provider")
    payload, _ = await common.cached(
        "dbnomics-search", {"q": query, "provider": provider or "", "limit": limit},
        common.TTL_SEARCH_S,
        lambda: common.request_json("GET", f"{BASE}/search", params=params, min_gap_s=MIN_GAP_S),
        bypass=bypass_cache,
    )
    rows = []
    for doc in _docs(payload, "results"):
        provider_code = doc.get("provider_code")
        dataset_code = doc.get("dataset_code")
        if not provider_code or not dataset_code:
            continue
        row = _series_row(str(provider_code), str(dataset_code), doc)
        if row is not None:
            rows.append(row)
    return rows


async def fetch_series(
    provider: str, dataset: str, code: str, *, bypass_cache: bool = False
) -> FetchResult:
    prov = common.valid_code(provider, _CODE, "DBnomics provider")
    data = common.valid_code(dataset, _CODE, "DBnomics dataset")
    ser = common.valid_code(code, _CODE, "DBnomics series")
    url = f"{BASE}/series/{prov}/{data}/{ser}"
    payload, from_cache = await common.cached(
        "dbnomics-obs", {"provider": prov, "dataset": data, "series": ser}, common.TTL_OBSERVATIONS_S,
        lambda: common.request_json("GET", url, params={"observations": 1, "format": "json"}, min_gap_s=MIN_GAP_S),
        usable=lambda value: bool(_docs(value, "series")),
        bypass=bypass_cache,
    )
    docs = _docs(payload, "series")
    if not docs:
        raise ProviderError("not_found", f"DBnomics has no series {prov}/{data}/{ser}", "Check the series id.")
    doc = docs[0]
    periods = doc.get("period") or []
    values = doc.get("value") or []
    if not periods:
        raise ProviderError("empty", f"DBnomics returned no observations for {prov}/{data}/{ser}")
    series, dropped = common.build_series(
        series_id=f"{prov}/{data}/{ser}",
        title=str(doc.get("series_name") or ser),
        unit=str(doc["unit"]) if doc.get("unit") else None,
        frequency=common.normalise_frequency(doc.get("frequency")),
        source=f"{SOURCE}: {prov}/{data}",
        rows=zip(periods, values),
    )
    if not series["observations"]:
        raise ProviderError("empty", f"DBnomics series {prov}/{data}/{ser} has no readable dates")
    return FetchResult(
        series=series,
        dropped_rows=dropped,
        source=f"{SOURCE}: {prov}/{data}",
        endpoint=url,
        from_cache=from_cache,
    )


__all__ = ["BASE", "SOURCE", "fetch_series", "list_datasets", "list_providers", "list_series", "search"]
