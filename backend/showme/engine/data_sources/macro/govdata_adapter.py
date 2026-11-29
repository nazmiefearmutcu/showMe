"""Open government data clients: CKAN portals, US Treasury Fiscal Data, Census ACS, Congress.

Every call is a plain public GET. Successful, parseable answers are cached on
disk under the app runtime folder for a short TTL; failures are never cached,
so a rate-limited or unreachable portal is retried on the next request.

API keys are read from the environment (``CENSUS_API_KEY`` optional,
``CONGRESS_API_KEY`` required). A key is sent only as a query parameter and is
never part of a cache key, a returned payload or an error message.

Network errors are reported by exception class name only: an httpx error text
can contain the full request URL, which would leak a key.
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import math
import os
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx

from showme.app_paths import runtime_path

TIMEOUT_S = 20.0
USER_AGENT = "showme-terminal/1.0"
CKAN_TTL_S = 900
STATIC_TTL_S = 24 * 3600
FISCAL_TTL_S = 6 * 3600
PREVIEW_MAX_BYTES = 2_000_000
PREVIEW_MAX_ROWS = 200

# Test seam: a directory used instead of the app runtime folder.
CACHE_DIR: Path | None = None

CENSUS_KEY_ENV = "CENSUS_API_KEY"
CONGRESS_KEY_ENV = "CONGRESS_API_KEY"

# Curated CKAN portals. ``api`` is the CKAN action API root, ``dataset_url`` the
# public landing page template for one dataset (``{name}`` or ``{id}``).
CKAN_PORTALS: dict[str, dict[str, str]] = {
    "data_gov": {
        "label": "data.gov (United States)",
        "api": "https://catalog.data.gov/api/3/action",
        "dataset_url": "https://catalog.data.gov/dataset/{name}",
        "host": "catalog.data.gov",
        # data.gov retired its CKAN action API (every action answers 404); the
        # new catalog serves search and publishers as plain JSON instead.
        "flavor": "datagov_catalog",
    },
    "data_gov_uk": {
        "label": "data.gov.uk (United Kingdom)",
        "api": "https://ckan.publishing.service.gov.uk/api/3/action",
        "dataset_url": "https://www.data.gov.uk/dataset/{name}",
        "host": "ckan.publishing.service.gov.uk",
    },
    "open_canada": {
        "label": "open.canada.ca (Canada)",
        "api": "https://open.canada.ca/data/api/3/action",
        "dataset_url": "https://open.canada.ca/data/en/dataset/{id}",
        "host": "open.canada.ca",
    },
    "hdx": {
        "label": "Humanitarian Data Exchange (HDX)",
        "api": "https://data.humdata.org/api/3/action",
        "dataset_url": "https://data.humdata.org/dataset/{name}",
        "host": "data.humdata.org",
    },
}

FISCAL_BASE = "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od"
FISCAL_DATASETS: dict[str, dict[str, Any]] = {
    "avg_interest_rates": {
        "label": "Average interest rates on Treasury securities",
        "path": "avg_interest_rates",
        "fields": "record_date,security_desc,security_type_desc,avg_interest_rate_amt",
        "value_field": "avg_interest_rate_amt",
        "unit": "%",
        "group_field": "security_desc",
    },
    "debt_to_the_penny": {
        "label": "Debt to the Penny (total public debt outstanding)",
        "path": "debt_to_the_penny",
        "fields": "record_date,tot_pub_debt_out_amt,debt_held_public_amt,intragov_hold_amt",
        "value_field": "tot_pub_debt_out_amt",
        "unit": "USD",
        "group_field": None,
    },
}

CENSUS_BASE = "https://api.census.gov/data"
CENSUS_VARIABLES: dict[str, dict[str, str]] = {
    "B01003_001E": {"label": "Total population", "unit": "persons"},
    "B19013_001E": {"label": "Median household income", "unit": "USD"},
    "B25001_001E": {"label": "Total housing units", "unit": "units"},
}
CENSUS_MIN_YEAR = 2009
CENSUS_MAX_YEAR = 2024
CENSUS_CBP_MIN_YEAR = 2017
CENSUS_CBP_MAX_YEAR = 2022
# County Business Patterns metrics (state rows for one NAICS 2017 sector).
CBP_METRICS: dict[str, dict[str, str]] = {
    "ESTAB": {"label": "Establishments", "unit": "establishments"},
    "EMP": {"label": "Paid employees", "unit": "employees"},
    "PAYANN": {"label": "Annual payroll", "unit": "USD thousands"},
}
CBP_NAICS: dict[str, str] = {
    "23": "Construction",
    "31-33": "Manufacturing",
    "44-45": "Retail trade",
    "52": "Finance and insurance",
    "54": "Professional, scientific and technical services",
    "62": "Health care and social assistance",
    "72": "Accommodation and food services",
}
TRADE_BASE = "https://api.census.gov/data/timeseries/intltrade"
TRADE_FLOWS: dict[str, dict[str, str]] = {
    "exports": {"field": "ALL_VAL_MO", "label": "Exports"},
    "imports": {"field": "GEN_VAL_MO", "label": "Imports"},
}
# Census country code for the all-countries total in the international trade API.
TRADE_ALL_COUNTRIES = "0000"

CONGRESS_BASE = "https://api.congress.gov/v3"


# ── cache ────────────────────────────────────────────────────────────────


def _cache_dir() -> Path:
    if CACHE_DIR is not None:
        return CACHE_DIR
    return runtime_path("govdata_cache.json").parent / "govdata"


def _cache_file(key: dict[str, Any]) -> Path:
    raw = json.dumps(key, sort_keys=True, default=str)
    return _cache_dir() / f"gov-{hashlib.sha256(raw.encode('utf-8')).hexdigest()[:24]}.json"


def cache_get(key: dict[str, Any], ttl: float) -> Any | None:
    """Return a cached payload younger than ``ttl`` seconds, else ``None``."""
    try:
        path = _cache_file(key)
        if not path.exists():
            return None
        stored = json.loads(path.read_text(encoding="utf-8"))
        if time.time() - float(stored.get("ts", 0)) < ttl:
            return stored.get("payload")
    except Exception:  # noqa: BLE001 - a corrupt entry is a miss
        return None
    return None


def cache_put(key: dict[str, Any], payload: Any) -> None:
    try:
        path = _cache_file(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"ts": int(time.time()), "payload": payload}), encoding="utf-8")
    except Exception:  # noqa: BLE001 - a read-only disk must not break the panel
        return


# ── transport ────────────────────────────────────────────────────────────


async def _get_json(url: str, params: dict[str, Any] | None = None) -> tuple[Any | None, str | None]:
    """GET one JSON document. Returns (payload, error); errors never carry the URL."""
    try:
        async with httpx.AsyncClient(
            timeout=TIMEOUT_S, headers={"User-Agent": USER_AGENT}, follow_redirects=True
        ) as client:
            response = await client.get(url, params=params)
    except httpx.HTTPError as exc:
        return None, f"unreachable ({type(exc).__name__})"
    if response.status_code != 200:
        return None, f"HTTP {response.status_code}"
    try:
        return response.json(), None
    except ValueError:
        return None, "response was not JSON"


async def _stream_text(url: str) -> tuple[str | None, bool, str | None]:
    """Fetch a resource body up to PREVIEW_MAX_BYTES. Returns (text, truncated, error)."""
    if urlparse(url).scheme not in ("http", "https"):
        return None, False, "resource URL must be http or https"
    try:
        async with httpx.AsyncClient(
            timeout=TIMEOUT_S, headers={"User-Agent": USER_AGENT}, follow_redirects=True
        ) as client:
            async with client.stream("GET", url) as response:
                if response.status_code != 200:
                    return None, False, f"HTTP {response.status_code}"
                buffer = bytearray()
                truncated = False
                async for chunk in response.aiter_bytes():
                    buffer.extend(chunk)
                    if len(buffer) > PREVIEW_MAX_BYTES:
                        truncated = True
                        break
    except httpx.HTTPError as exc:
        return None, False, f"unreachable ({type(exc).__name__})"
    return bytes(buffer).decode("utf-8", errors="replace"), truncated, None


# ── CKAN ────────────────────────────────────────────────────────────────


def resolve_portal(portal: str, base_url: str | None) -> tuple[dict[str, str] | None, str | None]:
    """Return the portal config for a preset or a user CKAN base URL (https only)."""
    key = (portal or "data_gov").strip().lower()
    if key in CKAN_PORTALS:
        return CKAN_PORTALS[key], None
    if key != "custom":
        return None, f"Unknown portal '{portal}'. Use data_gov, data_gov_uk, open_canada, hdx or custom."
    raw = (base_url or "").strip().rstrip("/")
    parsed = urlparse(raw)
    if parsed.scheme != "https" or not parsed.netloc:
        return None, "A custom portal needs an https base URL, for example https://example.org."
    api = raw if raw.endswith("/api/3/action") else f"{raw}/api/3/action"
    return {
        "label": parsed.netloc,
        "api": api,
        "dataset_url": f"{raw}/dataset/{{name}}",
        "host": parsed.netloc,
    }, None


async def ckan_action(
    api: str, action: str, params: dict[str, Any], *, ttl: float = CKAN_TTL_S
) -> tuple[Any | None, str | None, bool]:
    """Call one CKAN action. Returns (result, error, from_cache)."""
    key = {"api": api, "action": action, "params": sorted((k, str(v)) for k, v in params.items())}
    cached = cache_get(key, ttl)
    if cached is not None:
        return cached, None, True
    payload, error = await _get_json(f"{api}/{action}", params)
    if error is not None:
        return None, error, False
    if not isinstance(payload, dict) or payload.get("success") is not True:
        return None, "portal did not return a successful CKAN answer", False
    result = payload.get("result")
    if result is not None:
        cache_put(key, result)
    return result, None, False


async def ckan_search(api: str, query: str, rows: int) -> tuple[dict[str, Any] | None, str | None, bool]:
    params: dict[str, Any] = {"q": query or "*:*", "rows": rows, "sort": "metadata_modified desc"}
    return await ckan_action(api, "package_search", params)


# ── data.gov catalog (replaced CKAN in 2026) ────────────────────────────

DATAGOV_SEARCH_URL = "https://catalog.data.gov/search"
DATAGOV_ORGS_URL = "https://catalog.data.gov/api/organizations"


def _datagov_package(rec: dict[str, Any]) -> dict[str, Any]:
    """One catalog record shaped like a CKAN package (fields the GOV pane reads)."""
    dcat = rec.get("dcat") if isinstance(rec.get("dcat"), dict) else {}
    org = rec.get("organization") if isinstance(rec.get("organization"), dict) else {}
    resources = []
    for dist in dcat.get("distribution") or []:
        if not isinstance(dist, dict):
            continue
        media = str(dist.get("mediaType") or "")
        fmt = dist.get("format") or (media.rsplit("/", 1)[-1] if media else None)
        resources.append({
            "id": None,
            "name": dist.get("title") or dist.get("description"),
            "format": fmt,
            "size": None,
            "url": dist.get("downloadURL") or dist.get("accessURL"),
            "last_modified": None,
        })
    return {
        "id": rec.get("identifier"),
        "name": rec.get("slug") or rec.get("identifier"),
        "title": rec.get("title") or dcat.get("title"),
        "organization": {"title": org.get("name") or rec.get("publisher"), "name": org.get("slug")},
        "metadata_modified": dcat.get("modified") or rec.get("last_harvested_date"),
        "tags": [{"name": k} for k in (rec.get("keyword") or dcat.get("keyword") or []) if isinstance(k, str)],
        "notes": rec.get("description") or dcat.get("description"),
        "resources": resources,
    }


async def datagov_search(query: str, rows: int) -> tuple[dict[str, Any] | None, str | None, bool]:
    """Search the data.gov catalog; returns a CKAN-like {count, results} (count unknown: None)."""
    params: dict[str, Any] = {"q": query or "", "per_page": rows}
    if not query:
        params["sort"] = "last_harvested_date"
    key = {"api": DATAGOV_SEARCH_URL, "params": sorted((k, str(v)) for k, v in params.items())}
    cached = cache_get(key, CKAN_TTL_S)
    if cached is not None:
        return cached, None, True
    payload, error = await _get_json(DATAGOV_SEARCH_URL, params)
    if error is not None:
        return None, error, False
    if not isinstance(payload, dict) or not isinstance(payload.get("results"), list):
        return None, "catalog did not return a search answer", False
    result = {
        "count": None,
        "results": [_datagov_package(r) for r in payload["results"] if isinstance(r, dict)],
    }
    cache_put(key, result)
    return result, None, False


async def datagov_organizations(limit: int) -> tuple[list[dict[str, Any]] | None, str | None, bool]:
    """Publishers of the data.gov catalog, largest first, shaped like CKAN organization_list rows."""
    key = {"api": DATAGOV_ORGS_URL}
    cached = cache_get(key, STATIC_TTL_S)
    if cached is None:
        payload, error = await _get_json(DATAGOV_ORGS_URL)
        if error is not None:
            return None, error, False
        orgs = payload.get("organizations") if isinstance(payload, dict) else None
        if not isinstance(orgs, list):
            return None, "catalog did not return a publisher list", False
        cached_rows = [
            {
                "name": o.get("slug"),
                "title": o.get("name"),
                "package_count": o.get("dataset_count"),
                "description": o.get("organization_type"),
            }
            for o in orgs
            if isinstance(o, dict)
        ]
        cache_put(key, cached_rows)
        from_cache = False
    else:
        cached_rows, from_cache = cached, True
    rows = sorted(cached_rows, key=lambda r: -(r.get("package_count") or 0))
    return rows[:limit], None, from_cache


async def ckan_organizations(api: str, limit: int) -> tuple[list[dict[str, Any]] | None, str | None, bool]:
    params: dict[str, Any] = {"all_fields": "true", "limit": limit, "sort": "package_count desc"}
    result, error, cached = await ckan_action(api, "organization_list", params, ttl=STATIC_TTL_S)
    if error is not None:
        return None, error, False
    return [row for row in (result or []) if isinstance(row, dict)], None, cached


async def ckan_preview(url: str) -> tuple[dict[str, Any] | None, str | None]:
    """Download a CSV or JSON resource and parse the first rows for a grid preview."""
    text, truncated, error = await _stream_text(url)
    if error is not None or text is None:
        return None, error or "resource could not be downloaded"
    stripped = text.lstrip()
    if stripped.startswith("<"):
        # HTML or XML is never a table, even though it parses as one CSV column.
        return None, "The resource is an HTML or XML page, not a CSV or JSON table. Open the raw download instead."
    if stripped.startswith("[") or stripped.startswith("{"):
        parsed = _parse_json_table(text)
        fmt = "JSON"
    else:
        parsed = _parse_csv_table(text, truncated)
        fmt = "CSV"
    if parsed is None:
        return None, f"The resource is not a readable {fmt} table. Open the raw download instead."
    columns, rows, total = parsed
    return {
        "format": fmt,
        "columns": columns,
        "rows": rows[:PREVIEW_MAX_ROWS],
        "row_count_seen": total,
        "truncated": truncated or total > PREVIEW_MAX_ROWS,
    }, None


def _parse_csv_table(text: str, truncated: bool) -> tuple[list[str], list[dict[str, Any]], int] | None:
    lines = text.splitlines()
    if truncated and lines:
        # The last line of a cut-off download is usually partial; drop it.
        lines = lines[:-1]
    reader = csv.reader(io.StringIO("\n".join(lines)))
    try:
        header = next(reader)
    except (StopIteration, csv.Error):
        return None
    columns: list[str] = []
    for i, raw_name in enumerate(header):
        base = raw_name.strip() or f"column_{i + 1}"
        name, suffix = base, 2
        # Duplicate headers get a numbered name; otherwise one column's values would overwrite another's.
        while name in columns:
            name = f"{base}_{suffix}"
            suffix += 1
        columns.append(name)
    if not columns:
        return None
    rows: list[dict[str, Any]] = []
    total = 0
    try:
        for record in reader:
            if not record:
                continue
            total += 1
            if len(rows) < PREVIEW_MAX_ROWS:
                rows.append({c: _csv_cell(record, i) for i, c in enumerate(columns)})
    except csv.Error:
        return None
    return columns, rows, total


def _csv_cell(record: list[str], index: int) -> str | None:
    """An empty or missing CSV cell is a gap (None), never an empty string."""
    if index >= len(record):
        return None
    value = record[index].strip()
    return value or None


def _parse_json_table(text: str) -> tuple[list[str], list[dict[str, Any]], int] | None:
    try:
        payload = json.loads(text)
    except ValueError:
        return None
    if isinstance(payload, dict):
        for value in payload.values():
            if isinstance(value, list) and value and isinstance(value[0], dict):
                payload = value
                break
        else:
            return None
    if not isinstance(payload, list) or not payload or not all(isinstance(r, dict) for r in payload):
        return None
    columns: list[str] = []
    for record in payload[:PREVIEW_MAX_ROWS]:
        for key in record:
            if key not in columns:
                columns.append(str(key))
    rows = [{c: _json_cell(record.get(c)) for c in columns} for record in payload[:PREVIEW_MAX_ROWS]]
    return columns, rows, len(payload)


def _json_cell(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    return json.dumps(value, default=str)[:200]


# ── US Treasury Fiscal Data (keyless) ────────────────────────────────────


async def fiscal_rows(dataset: str, limit: int) -> tuple[list[dict[str, Any]] | None, str | None, bool]:
    cfg = FISCAL_DATASETS[dataset]
    params = {"fields": cfg["fields"], "sort": "-record_date", "page[size]": limit}
    key = {"fiscal": dataset, "params": sorted((k, str(v)) for k, v in params.items())}
    cached = cache_get(key, FISCAL_TTL_S)
    if cached is not None:
        return cached, None, True
    payload, error = await _get_json(f"{FISCAL_BASE}/{cfg['path']}", params)
    if error is not None:
        return None, error, False
    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, list):
        return None, "Fiscal Data answer had an unexpected shape", False
    rows = [row for row in data if isinstance(row, dict)]
    cache_put(key, rows)
    return rows, None, False


# ── Census ACS 5-year, County Business Patterns and trade (key optional) ──


def _census_number(raw: Any) -> float | None:
    """A Census cell as a number. Suppressed or unavailable cells are gaps (null).

    ACS uses large negative sentinels; County Business Patterns uses letter codes
    such as "N" or "S" for suppressed cells. Both become None, never zero.
    """
    try:
        number: float = float(raw)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(number) or number < 0:
        return None
    return number


async def _census_state_rows(
    dataset_path: str,
    year: int,
    variable: str,
    extra: dict[str, str],
    api_key: str | None,
) -> tuple[dict[str, Any] | None, str | None, bool]:
    """One state-level Census query: ``{"rows": [{name, fips, value}]}``; suppressed cells are None."""
    params: dict[str, Any] = {"get": f"NAME,{variable}", "for": "state:*", **extra}
    key = {"census": dataset_path, "year": year, "variable": variable, "params": sorted(params.items())}
    cached = cache_get(key, STATIC_TTL_S)
    if cached is not None:
        payload: Any = cached
        cache_hit = True
    else:
        request_params = dict(params)
        if api_key:
            request_params["key"] = api_key
        payload, error = await _get_json(f"{CENSUS_BASE}/{year}/{dataset_path}", request_params)
        if error is not None:
            return None, error, False
        cache_hit = False
        if isinstance(payload, list) and len(payload) > 1:
            cache_put(key, payload)
    if not isinstance(payload, list) or len(payload) < 2 or not isinstance(payload[0], list):
        return None, "Census answer had an unexpected shape", cache_hit
    header = payload[0]
    try:
        name_i = header.index("NAME")
        value_i = header.index(variable)
        state_i = header.index("state")
    except ValueError:
        return None, "Census answer is missing the requested variable", cache_hit
    rows: list[dict[str, Any]] = []
    for record in payload[1:]:
        if not isinstance(record, list) or len(record) <= max(name_i, value_i, state_i):
            continue
        rows.append({"name": record[name_i], "fips": record[state_i], "value": _census_number(record[value_i])})
    return {"rows": rows}, None, cache_hit


async def census_state_values(
    year: int, variable: str, api_key: str | None
) -> tuple[dict[str, Any] | None, str | None, bool]:
    """ACS 5-year state estimates for one variable. Census sentinels become gaps."""
    return await _census_state_rows("acs/acs5", year, variable, {}, api_key)


async def census_cbp_states(
    year: int, naics: str, metric: str, api_key: str | None
) -> tuple[dict[str, Any] | None, str | None, bool]:
    """County Business Patterns by state for one NAICS 2017 sector and one metric (ESTAB, EMP or PAYANN)."""
    return await _census_state_rows("cbp", year, metric, {"NAICS2017": naics}, api_key)


async def census_variable_label(year: int, variable: str, dataset_path: str = "acs/acs5") -> str | None:
    payload, error = await _get_json(f"{CENSUS_BASE}/{year}/{dataset_path}/variables/{variable}.json")
    if error is not None or not isinstance(payload, dict):
        return None
    label = payload.get("label")
    return str(label) if label else None


async def census_trade_series(
    flow: str, start: str, end: str, api_key: str | None
) -> tuple[list[dict[str, Any]] | None, str | None, bool]:
    """Monthly all-country US trade value (``exports`` or ``imports``) between two YYYY-MM months.

    Returns ``[{"period": "YYYY-MM", "value": float | None}]`` in USD. A month with no
    usable total is a null value, never zero. Commodity-level rows are not summed:
    the total-for-all-commodities row is the one kept.
    """
    cfg = TRADE_FLOWS[flow]
    commodity_field = "E_COMMODITY" if flow == "exports" else "I_COMMODITY"
    params: dict[str, Any] = {
        "get": f"{cfg['field']},CTY_CODE,CTY_NAME,{commodity_field}",
        "CTY_CODE": TRADE_ALL_COUNTRIES,
        "time": f"from {start} to {end}",
    }
    key = {"trade": flow, "params": sorted((k, str(v)) for k, v in params.items())}
    cached = cache_get(key, FISCAL_TTL_S)
    if cached is not None:
        return cached, None, True
    request_params = dict(params)
    if api_key:
        request_params["key"] = api_key
    payload, error = await _get_json(f"{TRADE_BASE}/{flow}/hs", request_params)
    if error is not None:
        return None, error, False
    if not isinstance(payload, list) or len(payload) < 2 or not isinstance(payload[0], list):
        return None, "Census trade answer had an unexpected shape", False
    header = payload[0]
    try:
        value_i = header.index(cfg["field"])
        time_i = header.index("time")
        commodity_i = header.index(commodity_field)
    except ValueError:
        return None, "Census trade answer is missing the requested field or the commodity total column", False
    by_period: dict[str, float | None] = {}
    for record in payload[1:]:
        if not isinstance(record, list) or len(record) <= max(value_i, time_i, commodity_i):
            continue
        # Only the all-commodities total row is a trade total. Any other row is one commodity
        # and must never stand in for the month's total; a month without a total row is a gap.
        if "TOTAL" not in str(record[commodity_i]).upper():
            continue
        period = str(record[time_i])
        if period in by_period:
            continue
        by_period[period] = _census_number(record[value_i])
    rows = [{"period": period, "value": value} for period, value in sorted(by_period.items())]
    cache_put(key, rows)
    return rows, None, False


# ── Congress.gov (key required) ─────────────────────────────────────────


def congress_key() -> str | None:
    value = os.environ.get(CONGRESS_KEY_ENV, "").strip()
    return value or None


def census_key() -> str | None:
    value = os.environ.get(CENSUS_KEY_ENV, "").strip()
    return value or None


async def congress_bills(limit: int, api_key: str) -> tuple[dict[str, Any] | None, str | None, bool]:
    params: dict[str, Any] = {"format": "json", "limit": limit, "sort": "updateDate+desc"}
    key = {"congress": "bill", "params": sorted((k, str(v)) for k, v in params.items())}
    cached = cache_get(key, CKAN_TTL_S)
    if cached is not None:
        return cached, None, True
    request_params = dict(params, api_key=api_key)
    payload, error = await _get_json(f"{CONGRESS_BASE}/bill", request_params)
    if error is not None:
        return None, error, False
    if not isinstance(payload, dict) or not isinstance(payload.get("bills"), list):
        return None, "Congress.gov answer had an unexpected shape", False
    cache_put(key, payload)
    return payload, None, False


__all__ = [
    "CKAN_PORTALS",
    "FISCAL_DATASETS",
    "CENSUS_VARIABLES",
    "census_key",
    "congress_key",
    "resolve_portal",
    "ckan_search",
    "ckan_organizations",
    "ckan_preview",
    "fiscal_rows",
    "CBP_METRICS",
    "CBP_NAICS",
    "TRADE_FLOWS",
    "census_state_values",
    "census_cbp_states",
    "census_trade_series",
    "census_variable_label",
    "congress_bills",
]
