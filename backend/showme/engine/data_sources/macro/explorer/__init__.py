"""Data Explorer providers: one dispatcher over ten official statistics sources.

Public surface used by the DEXP handler:

* ``PROVIDERS``: provider codes, labels, key requirements and fetch formats.
* ``fetch(provider, series_id, start=..., options=...)`` -> ``FetchResult``
* ``search(provider, query, ...)`` -> ``(rows, source, notes)``
* ``list_dbnomics(...)`` for the DBnomics provider / dataset / series browser.

Every failure is a ``ProviderError`` with a named state. Nothing here
returns placeholder or demo values.
"""

from __future__ import annotations

import os
import re
from datetime import date
from typing import Any

from showme.engine.data_sources.macro.explorer import bls, dbnomics, eurostat, fred, ilostat, owid, sdmx_ecb, statcan_finder, unesco, wto, worldbank
from showme.engine.data_sources.macro.explorer import ons_statcan_bcb_eia as national
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError
from showme.engine.data_sources.macro.explorer.presets import PRESETS, find, preset_keys

PROVIDERS: tuple[dict[str, Any], ...] = (
    {"code": "dbnomics", "label": "DBnomics (IMF, OECD, BIS, ILO, China NBS and more)",
     "key_env": None, "key_required": False, "searchable": True,
     "fetch_format": "PROVIDER/DATASET/SERIES"},
    {"code": "ecb", "label": "ECB Data Portal (SDMX)", "key_env": None, "key_required": False,
     "searchable": False, "fetch_format": "FLOW/SDMX-KEY"},
    {"code": "worldbank", "label": "World Bank indicators", "key_env": None, "key_required": False,
     "searchable": True, "fetch_format": "INDICATOR (+ country)"},
    {"code": "eurostat", "label": "Eurostat", "key_env": None, "key_required": False,
     "searchable": False, "fetch_format": "DATASET (+ filters)"},
    {"code": "bls", "label": "US BLS", "key_env": bls.KEY_ENV, "key_required": False,
     "searchable": False, "fetch_format": "SERIES ID"},
    {"code": "fred", "label": "FRED (St. Louis Fed, incl. Fed H.15)", "key_env": fred.KEY_ENV,
     "key_required": False, "searchable": True, "fetch_format": "SERIES ID"},
    {"code": "ons", "label": "UK ONS", "key_env": None, "key_required": False,
     "searchable": False, "fetch_format": "CDID/DATASET"},
    {"code": "statcan", "label": "Statistics Canada", "key_env": None, "key_required": False,
     "searchable": True, "fetch_format": "VECTOR ID (or a table number to search)"},
    {"code": "bcb", "label": "Banco Central do Brasil (SGS)", "key_env": None, "key_required": False,
     "searchable": False, "fetch_format": "SGS CODE"},
    {"code": "eia", "label": "US EIA", "key_env": national.EIA_KEY_ENV, "key_required": True,
     "searchable": False, "fetch_format": "SERIES ID (catalogue)"},
    {"code": "ilostat", "label": "ILO ILOSTAT (labour, SDMX)", "key_env": None, "key_required": False,
     "searchable": False, "fetch_format": "DATAFLOW/KEY (+ country, {area} token)"},
    {"code": "unesco", "label": "UNESCO UIS (education)", "key_env": None, "key_required": False,
     "searchable": False, "fetch_format": "INDICATOR (+ country ISO3)"},
    {"code": "owid", "label": "Our World in Data (grapher)", "key_env": None, "key_required": False,
     "searchable": False, "fetch_format": "GRAPHER SLUG (+ country or OWID_WRL)"},
    {"code": "wto", "label": "WTO trade statistics (key required)", "key_env": wto.KEY_ENV,
     "key_required": True, "searchable": False, "fetch_format": "INDICATOR/REPORTER (M49)"},
)
PROVIDER_CODES = tuple(item["code"] for item in PROVIDERS)
_DBN_SOURCE = "DBnomics (FRED mirror, provider FED)"


def provider_status() -> list[dict[str, Any]]:
    """Provider list with whether its key is present (never the key itself)."""
    rows = []
    for item in PROVIDERS:
        env = item["key_env"]
        rows.append({
            "code": item["code"],
            "label": item["label"],
            "key_env": env,
            "key_required": item["key_required"],
            "key_present": bool(env and os.environ.get(env, "").strip()),
            "searchable": item["searchable"],
            "fetch_format": item["fetch_format"],
        })
    return rows


def _split_series(series_id: str, parts: int, label: str) -> list[str]:
    pieces = series_id.split("/", parts - 1)
    if len(pieces) != parts or not all(piece.strip() for piece in pieces):
        raise ProviderError("input_error", f"{label} series id is {' / '.join(['X'] * parts)}-shaped")
    return [piece.strip() for piece in pieces]


async def fetch(
    provider: str,
    series_id: str,
    *,
    start: str | None,
    options: dict[str, Any] | None = None,
    today: date | None = None,
    bypass_cache: bool = False,
) -> FetchResult:
    """Fetch one normalised series from ``provider``. Raises ``ProviderError``.

    ``bypass_cache`` forces a fresh provider call (DBnomics only; other adapters
    keep their TTL caches).
    """
    opts = options or {}
    today = today or date.today()
    start_year = int(start[:4]) if start else None
    end_year = today.year
    sid = (series_id or "").strip()
    if provider == "dbnomics":
        prov, dataset, code = _split_series(sid, 3, "DBnomics")
        return await dbnomics.fetch_series(prov, dataset, code, bypass_cache=bypass_cache)
    if provider == "ecb":
        return await sdmx_ecb.fetch_series(sid)
    if provider == "worldbank":
        return await worldbank.fetch_indicator(
            str(opts.get("country") or "USA"), sid, start_year=start_year, end_year=end_year,
        )
    if provider == "eurostat":
        filters = eurostat.parse_filters(str(opts.get("filters") or ""))
        return await eurostat.fetch_dataset(sid, filters)
    if provider == "bls":
        return await bls.fetch_series(sid, start_year=start_year, end_year=end_year)
    if provider == "fred":
        return await fred.fetch_series(sid, start=start)
    if provider == "ons":
        return await national.fetch_ons(sid)
    if provider == "statcan":
        return await national.fetch_statcan(sid)
    if provider == "bcb":
        return await national.fetch_bcb(sid, start=start, today=today)
    if provider == "eia":
        return await national.fetch_eia(sid, start=start)
    country = str(opts.get("country") or "").strip() or None
    if provider == "ilostat":
        return await ilostat.fetch_series(sid, country=country, start_year=start_year, end_year=end_year)
    if provider == "unesco":
        return await unesco.fetch_series(sid, country=country, start_year=start_year, end_year=end_year)
    if provider == "owid":
        return await owid.fetch_series(sid, country=country, start_year=start_year, end_year=end_year)
    if provider == "wto":
        return await wto.fetch_series(sid, start_year=start_year, end_year=end_year)
    raise ProviderError("input_error", f"unknown provider {provider!r}", f"Use one of: {', '.join(PROVIDER_CODES)}.")


async def search(
    provider: str, query: str, *, limit: int = 30, dbn_provider: str | None = None,
    bypass_cache: bool = False,
) -> tuple[list[dict[str, Any]], str, list[str]]:
    """Return ``(rows, source, notes)``. FRED falls back to the DBnomics mirror without a key."""
    if provider == "dbnomics":
        rows = await dbnomics.search(
            query, provider=dbn_provider or None, limit=limit, bypass_cache=bypass_cache,
        )
        return rows, dbnomics.SOURCE, []
    if provider == "worldbank":
        return await worldbank.search_indicators(query, limit=limit), worldbank.SOURCE, []
    if provider == "worldbank-countries":
        # The country catalogue; an empty query lists every country (aggregates last).
        return await worldbank.search_countries(query, limit=limit), worldbank.SOURCE, []
    if provider == "fred":
        try:
            return await fred.search(query, limit=limit), fred.SOURCE + " (search API)", []
        except ProviderError as exc:
            if exc.state != "key_missing":
                raise
            rows = await dbnomics.search(query, provider="FED", limit=limit)
            # Mirror rows are DBnomics rows: address them as PROVIDER/DATASET/SERIES.
            rows = [dict(row, provider="dbnomics", series_id=row["id"]) for row in rows]
            notes = [f"{fred.KEY_ENV} is not set: showing the DBnomics FRED mirror (provider FED) instead"]
            return rows, _DBN_SOURCE, notes
    if provider == "statcan":
        rows, notes = await statcan_finder.find_vectors(query, limit=limit)
        return rows, statcan_finder.SOURCE, notes
    raise ProviderError(
        "input_error",
        f"{provider or 'this provider'} has no text search in the explorer",
        "Use a preset, or DBnomics search (covers IMF, OECD, Eurostat, ECB, BIS, ILO and China NBS).",
    )


def normalise_query(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "").strip())


__all__ = [
    "FetchResult",
    "PRESETS",
    "PROVIDERS",
    "PROVIDER_CODES",
    "ProviderError",
    "dbnomics",
    "fetch",
    "find",
    "normalise_query",
    "preset_keys",
    "provider_status",
    "search",
]
