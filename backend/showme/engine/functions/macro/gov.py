"""GOV — Open Government Data (CKAN catalogues, US Treasury, Census ACS, Congress).

One function, four sources selected by ``source``:

* ``ckan``: dataset and organisation search on a curated CKAN portal (data.gov,
  data.gov.uk, open.canada.ca, HDX) or a user CKAN base URL, plus a preview of
  one CSV or JSON resource as a table. ``view=humanitarian`` is the HDX preset:
  datasets per location, crisis-theme text counts, publishers and the dataset
  list for one HDX location code.
* ``treasury``: US Treasury Fiscal Data (keyless) average interest rates or the
  Debt to the Penny series.
* ``census``: Census ACS 5-year state estimates (API key optional).
* ``congress``: Congress.gov bill list (API key required; without it the
  answer is a ``needs_key`` state, never invented rows).

A missing value is null, never zero. Every answer names its source and an
as-of date (the fetch time for catalogues, the data date otherwise). A failed
or unreachable provider is reported as ``provider_unavailable`` with the reason.
"""

from __future__ import annotations

import asyncio
import json
import re
from collections import Counter
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlparse

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.macro import govdata_adapter as gd
from showme.engine.functions.calendar._common import parse_int

SOURCES = ("ckan", "treasury", "census", "congress")
CENSUS_DEFAULT_YEAR = 2023

_METHODOLOGY = (
    "GOV reads public open-data APIs. CKAN answers list datasets, publishers and resources exactly as the portal "
    "publishes them; the preview downloads one CSV or JSON resource (capped at 2 MB and 200 rows) and parses it "
    "without inventing columns. Treasury values come from Fiscal Data as reported. Census ACS estimates are 5-year "
    "vintages; suppressed or sentinel cells are gaps. Congress bills need a Congress.gov key. Cached answers last "
    "15 minutes for catalogues and up to a day for static reference tables. Failures are reported, not filled."
)
_FIELD_DICTIONARY = {
    "datasets[].resources[].format": "Resource format as the publisher labels it.",
    "datasets[].modified": "Portal metadata_modified timestamp.",
    "rows[].value": "Reported value in the dataset unit; null when the source has no value.",
    "states[].value": "ACS estimate for the state; null when suppressed or unavailable.",
    "bills[].latest_action_date": "Date of the latest recorded bill action.",
}


def _iso_now() -> str:
    return datetime.now(UTC).isoformat()


def _envelope(
    *,
    status: str,
    reason: str | None,
    source: str,
    as_of: str | None,
    source_key: str,
    **extra: Any,
) -> dict[str, Any]:
    ok = status == "ok"
    data: dict[str, Any] = {
        "status": status,
        "reason": reason,
        "source": source,
        "source_key": source_key,
        "as_of": as_of if ok else None,
        "fetched_at": _iso_now(),
        "source_mode": "live_official" if ok else status,
        "methodology": _METHODOLOGY,
        "field_dictionary": _FIELD_DICTIONARY,
    }
    data.update(extra)
    return data


def _result(code: str, data: dict[str, Any], *, warnings: list[str], from_cache: bool) -> FunctionResult:
    ok = data["status"] == "ok"
    return FunctionResult(
        code=code,
        instrument=None,
        data=data,
        sources=[data["source_key"]] if ok else [],
        warnings=warnings,
        metadata={
            "live": ok,
            "data_mode": data["source_mode"],
            "source": data["source"],
            "cache_hit": from_cache,
            "view": data.get("view"),
        },
    )


def _text(value: Any, limit: int = 240) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text[:limit] if text else None


def _http_url(value: Any, limit: int = 800) -> str | None:
    """A link the UI may place in an href: http or https only (a portal can publish javascript: links)."""
    text = _text(value, limit)
    if text is None:
        return None
    return text if urlparse(text).scheme.lower() in ("http", "https") and urlparse(text).netloc else None


# ── CKAN ────────────────────────────────────────────────────────────────


def _dataset_row(pkg: dict[str, Any], portal: dict[str, str]) -> dict[str, Any]:
    org = pkg.get("organization") if isinstance(pkg.get("organization"), dict) else {}
    resources = []
    for res in pkg.get("resources") or []:
        if not isinstance(res, dict):
            continue
        size = res.get("size")
        resources.append({
            "id": _text(res.get("id"), 80),
            "name": _text(res.get("name") or res.get("description") or res.get("id"), 160),
            "format": (_text(res.get("format"), 20) or "").upper(),
            "size_bytes": int(size) if isinstance(size, (int, float)) and not isinstance(size, bool) else None,
            "url": _http_url(res.get("url")),
            "last_modified": _text(res.get("last_modified"), 40),
        })
    formats = sorted({r["format"] for r in resources if r["format"]})
    slug = str(pkg.get("name") or pkg.get("id") or "")
    dataset_url = portal["dataset_url"].format(name=slug, id=pkg.get("id") or slug)
    return {
        "id": _text(pkg.get("id"), 80),
        "name": slug,
        "title": _text(pkg.get("title") or slug, 240),
        "organization": _text(org.get("title") or org.get("name"), 160),
        "modified": _text(pkg.get("metadata_modified"), 40),
        "tags": [str(t.get("name")) for t in (pkg.get("tags") or []) if isinstance(t, dict) and t.get("name")][:8],
        "resource_count": len(resources),
        "formats": formats,
        "resources": resources,
        "url": dataset_url,
        "notes": _text(pkg.get("notes"), 400),
    }


# ── HDX humanitarian preset ─────────────────────────────────────────────

HDX_LABEL = "Humanitarian Data Exchange (HDX) · humanitarian"
# Crisis themes are counted as HDX text matches. Checked against live HDX (package_search fq=tags:<name>
# returns 0 for crisis tags such as floods, cholera and food security, while q=<word> matches), so the tag
# filter is not used until a tag filter is verified against the live API.
HDX_THEMES: tuple[tuple[str, str], ...] = (
    ("conflict", "Conflict and violence"),
    ("flood", "Floods"),
    ("drought", "Drought"),
    ("earthquake", "Earthquakes"),
    ("cholera", "Cholera and disease"),
    ("refugee", "Refugees and displacement"),
    ("food security", "Food security"),
    ("population", "Population"),
)
HDX_COUNTRY_LIMIT = 60
HDX_PUBLISHER_LIMIT = 12
HDX_MAX_START = 10000  # CKAN/Solr refuses deeper offsets; the pane pages within this window.
_HDX_LOCATION = re.compile(r"^[a-z]{3}$")
# Curated location sets: showMe's selection, not an HDX classification. Each count is HDX's own
# package_search answer for fq=groups:(<iso3> OR ...), so the membership is ours and the datasets are HDX's.
HDX_CURATED_GROUPS: tuple[tuple[str, str, tuple[str, ...], str], ...] = (
    (
        "crisis_watchlist",
        "Crisis watchlist",
        ("afg", "cod", "eth", "hti", "mmr", "ssd", "sdn", "som", "syr", "ukr", "yem"),
        "showMe's watchlist of protracted humanitarian crises. The selection is ours; the counts are HDX's.",
    ),
    ("sahel", "Sahel", ("bfa", "mli", "ner", "tcd"), "Sahel countries, selected by showMe."),
    ("horn_of_africa", "Horn of Africa", ("dji", "eth", "ken", "som", "ssd"), "Horn of Africa, selected by showMe."),
    ("middle_east", "Middle East", ("irq", "jor", "lbn", "pse", "syr", "yem"), "Middle East crisis locations, selected by showMe."),
    ("latin_america", "Latin America and Caribbean", ("col", "gtm", "hnd", "hti", "slv", "ven"), "Latin America and Caribbean locations, selected by showMe."),
)
HDX_CURATED_GROUP_KEYS: tuple[str, ...] = tuple(key for key, _label, _members, _note in HDX_CURATED_GROUPS)


def _curated_fq(members: tuple[str, ...]) -> str:
    return "groups:(" + " OR ".join(members) + ")"


def _count(result: Any) -> int | None:
    value = result.get("count") if isinstance(result, dict) else None
    return value if isinstance(value, int) and not isinstance(value, bool) else None


async def _humanitarian(params: dict[str, Any]) -> tuple[dict[str, Any], list[str], bool]:
    """HDX humanitarian preset: datasets by location, crisis themes, publishers and a dataset list.

    Every number is an HDX count at fetch time; a failed section names its own error and the others still
    answer. ``country`` is an HDX location code (ISO3, lower case), for example ``syr``.
    """
    api = gd.resolve_portal("hdx", None)[0]["api"]
    country = str(params.get("country") or "").strip().lower()
    theme = str(params.get("theme") or "").strip()[:120]
    group_key = str(params.get("group") or "").strip().lower()[:40]
    limit = parse_int(params.get("rows"), default=20, floor=1, ceiling=100)
    start = parse_int(params.get("start"), default=0, floor=0, ceiling=HDX_MAX_START)
    if country and not _HDX_LOCATION.match(country):
        msg = f"Location must be an HDX code such as syr or ukr, got '{country}'."
        return _envelope(status="input_error", reason=msg, source=HDX_LABEL, as_of=None,
                         source_key="hdx_humanitarian", view="humanitarian"), [msg], False
    if group_key and group_key not in HDX_CURATED_GROUP_KEYS:
        msg = f"Curated group must be one of {', '.join(HDX_CURATED_GROUP_KEYS)}, got '{group_key}'."
        return _envelope(status="input_error", reason=msg, source=HDX_LABEL, as_of=None,
                         source_key="hdx_humanitarian", view="humanitarian"), [msg], False
    if group_key and country:
        msg = "Choose a location or a curated group, not both."
        return _envelope(status="input_error", reason=msg, source=HDX_LABEL, as_of=None,
                         source_key="hdx_humanitarian", view="humanitarian"), [msg], False
    group_members = next((m for k, _l, m, _n in HDX_CURATED_GROUPS if k == group_key), ())

    facet_params = {"q": "*:*", "rows": 0, "facet.field": json.dumps(["groups"]), "facet.limit": HDX_COUNTRY_LIMIT}
    calls: list[Any] = [
        gd.ckan_action(api, "package_search", facet_params),
        gd.ckan_organizations(api, HDX_PUBLISHER_LIMIT),
    ]
    calls.extend(gd.ckan_action(api, "package_search", {"q": term, "rows": 0}) for term, _ in HDX_THEMES)
    calls.extend(
        gd.ckan_action(api, "package_search", {"q": "*:*", "rows": 0, "fq": _curated_fq(members)})
        for _key, _label, members, _note in HDX_CURATED_GROUPS
    )
    if country or group_key:
        dataset_params = {
            "q": theme or "*:*",
            "fq": f"groups:{country}" if country else _curated_fq(group_members),
            "rows": limit,
            "start": start,
            "sort": "metadata_modified desc",
        }
        calls.append(gd.ckan_action(api, "package_search", dataset_params))
    answers = await asyncio.gather(*calls)

    facets, facet_error, facet_cached = answers[0]
    orgs, org_error, org_cached = answers[1]
    theme_answers = answers[2 : 2 + len(HDX_THEMES)]
    group_start = 2 + len(HDX_THEMES)
    group_answers = answers[group_start : group_start + len(HDX_CURATED_GROUPS)]
    dataset_answer = answers[-1] if (country or group_key) else (None, None, False)

    countries: list[dict[str, Any]] = []
    groups = (
        (facets or {}).get("search_facets", {}).get("groups", {}).get("items", [])
        if isinstance(facets, dict) else []
    )
    for item in groups:
        if isinstance(item, dict) and item.get("name"):
            countries.append({
                "code": _text(item.get("name"), 12),
                "name": _text(item.get("display_name") or item.get("name"), 120),
                "dataset_count": item.get("count") if isinstance(item.get("count"), int) else None,
            })
    # HDX does not guarantee facet order; the most-published locations come first, gaps last.
    countries.sort(key=lambda c: (c["dataset_count"] is None, -(c["dataset_count"] or 0), c["code"] or ""))

    themes: list[dict[str, Any]] = []
    for (term, title), (result, error, _cached) in zip(HDX_THEMES, theme_answers, strict=True):
        themes.append({
            "term": term,
            "label": title,
            "dataset_count": _count(result),
            "gap_reason": None if _count(result) is not None else (error or "HDX did not return a count"),
        })

    curated_groups: list[dict[str, Any]] = []
    for (key, label, members, note), (result, error, _cached) in zip(
        HDX_CURATED_GROUPS, group_answers, strict=True,
    ):
        curated_groups.append({
            "key": key,
            "label": label,
            "members": list(members),
            "note": note,
            "dataset_count": _count(result),
            "gap_reason": None if _count(result) is not None else (error or "HDX did not return a count"),
        })

    publishers = [{
        "name": _text(o.get("name"), 120),
        "title": _text(o.get("title") or o.get("name"), 200),
        "package_count": o.get("package_count") if isinstance(o.get("package_count"), int) else None,
    } for o in (orgs or []) if isinstance(o, dict)]

    datasets: list[dict[str, Any]] = []
    dataset_count: int | None = None
    dataset_error: str | None = None
    if country or group_key:
        result, dataset_error, _ = dataset_answer
        if isinstance(result, dict):
            hdx_portal = gd.resolve_portal("hdx", None)[0]
            datasets = [_dataset_row(pkg, hdx_portal) for pkg in (result.get("results") or [])
                        if isinstance(pkg, dict)]
            dataset_count = _count(result)
        elif dataset_error is None:
            dataset_error = "HDX returned no dataset list"

    sections_ok = [
        facet_error is None and isinstance(facets, dict),
        org_error is None and orgs is not None,
        any(_count(r) is not None for r, _e, _c in theme_answers),
    ]
    if not any(sections_ok):
        reason = f"HDX did not answer ({facet_error or org_error or 'no section returned'})."
        return _envelope(status="provider_unavailable", reason=reason, source=HDX_LABEL, as_of=None,
                         source_key="hdx_humanitarian", view="humanitarian", country=country or None,
                         theme=theme or None), [reason], False
    cached = bool(facet_cached and org_cached)
    notes = {
        "countries": None if facet_error is None else f"HDX location counts did not answer ({facet_error}).",
        "organizations": None if org_error is None else f"HDX publishers did not answer ({org_error}).",
        "datasets": dataset_error and f"HDX datasets did not answer ({dataset_error}).",
    }
    data = _envelope(
        status="ok",
        reason=None,
        source=HDX_LABEL,
        as_of=_iso_now(),
        source_key="hdx_humanitarian",
        view="humanitarian",
        country=country or None,
        group=group_key or None,
        theme=theme or None,
        start=start,
        rows=limit,
        countries=countries,
        themes=themes,
        curated_groups=curated_groups,
        organizations=publishers,
        datasets=datasets,
        dataset_count=dataset_count,
        section_notes={k: v for k, v in notes.items() if v},
    )
    return data, [v for v in notes.values() if v], cached


async def _ckan(params: dict[str, Any]) -> tuple[dict[str, Any], list[str], bool]:
    if str(params.get("view") or "").strip().lower() == "humanitarian":
        if not str(params.get("resource_url") or "").strip():
            return await _humanitarian(params)
        # A resource preview ignores the view; keep the preset's other inputs out of the way.
        params = {**params, "view": "datasets"}
    portal, error = gd.resolve_portal(str(params.get("portal") or "data_gov"), params.get("base_url"))
    if portal is None:
        return _envelope(status="input_error", reason=error, source="CKAN", as_of=None, source_key="ckan",
                         view=None), [error or ""], False
    label = f"{'Catalog' if portal.get('flavor') == 'datagov_catalog' else 'CKAN'} · {portal['label']}"
    view = str(params.get("view") or "datasets").strip().lower()
    if view not in ("datasets", "organizations"):
        msg = f"View must be datasets or organizations, got '{view}'."
        return _envelope(status="input_error", reason=msg, source=label, as_of=None, source_key="ckan",
                         view=view), [msg], False
    limit = parse_int(params.get("rows"), default=20, floor=1, ceiling=100)

    preview_url = str(params.get("resource_url") or "").strip()
    if preview_url:
        preview, perr = await gd.ckan_preview(preview_url)
        if preview is None:
            return _envelope(status="provider_unavailable", reason=perr, source=label, as_of=None,
                             source_key="ckan", view="preview"), [perr or ""], False
        return _envelope(status="ok", reason=None, source=label, as_of=_iso_now(), source_key="ckan",
                         view="preview", preview=preview), [], False

    if view == "organizations":
        if portal.get("flavor") == "datagov_catalog":
            orgs, oerr, cached = await gd.datagov_organizations(limit)
        else:
            orgs, oerr, cached = await gd.ckan_organizations(portal["api"], limit)
        if oerr is not None or orgs is None:
            reason = f"{portal['label']} did not answer ({oerr})."
            return _envelope(status="provider_unavailable", reason=reason, source=label, as_of=None,
                             source_key="ckan", view=view), [reason], False
        rows = [{
            "name": _text(o.get("name"), 120),
            "title": _text(o.get("title") or o.get("name"), 200),
            "package_count": o.get("package_count") if isinstance(o.get("package_count"), int) else None,
            "description": _text(o.get("description"), 300),
        } for o in orgs]
        status = "ok" if rows else "no_data"
        reason = None if rows else f"{portal['label']} lists no publishers."
        return _envelope(status=status, reason=reason, source=label, as_of=_iso_now(), source_key="ckan",
                         view=view, organizations=rows), [], cached

    query = str(params.get("query") or "").strip()[:200]
    if portal.get("flavor") == "datagov_catalog":
        result, serr, cached = await gd.datagov_search(query, limit)
    else:
        result, serr, cached = await gd.ckan_search(portal["api"], query, limit)
    if serr is not None or not isinstance(result, dict):
        reason = f"{portal['label']} did not answer ({serr})."
        return _envelope(status="provider_unavailable", reason=reason, source=label, as_of=None,
                         source_key="ckan", view=view, query=query), [reason], False
    datasets = [_dataset_row(pkg, portal) for pkg in (result.get("results") or []) if isinstance(pkg, dict)]
    # The data.gov catalog pages with a cursor and reports no total: count stays None.
    count = result.get("count") if isinstance(result.get("count"), int) else (
        None if portal.get("flavor") == "datagov_catalog" else len(datasets)
    )
    if not datasets:
        reason = f"No datasets match '{query}' on {portal['label']}." if query else f"{portal['label']} returned no datasets."
        return _envelope(status="no_data", reason=reason, source=label, as_of=_iso_now(), source_key="ckan",
                         view=view, query=query, count=count, datasets=[]), [], cached
    return _envelope(status="ok", reason=None, source=label, as_of=_iso_now(), source_key="ckan",
                     view=view, query=query, count=count, datasets=datasets), [], cached


# ── US Treasury Fiscal Data ─────────────────────────────────────────────


async def _treasury(params: dict[str, Any]) -> tuple[dict[str, Any], list[str], bool]:
    dataset = str(params.get("dataset") or "avg_interest_rates").strip().lower()
    label = "US Treasury Fiscal Data"
    if dataset not in gd.FISCAL_DATASETS:
        msg = f"Dataset must be one of {', '.join(gd.FISCAL_DATASETS)}, got '{dataset}'."
        return _envelope(status="input_error", reason=msg, source=label, as_of=None,
                         source_key="treasury_fiscal_data", view=dataset), [msg], False
    cfg = gd.FISCAL_DATASETS[dataset]
    limit = parse_int(params.get("limit"), default=60, floor=1, ceiling=500)
    raw, error, cached = await gd.fiscal_rows(dataset, limit)
    title = f"{label} · {cfg['label']}"
    if error is not None or raw is None:
        reason = f"Fiscal Data did not answer ({error})."
        return _envelope(status="provider_unavailable", reason=reason, source=title, as_of=None,
                         source_key="treasury_fiscal_data", view=dataset), [reason], False
    rows: list[dict[str, Any]] = []
    for row in raw:
        out: dict[str, Any] = {"date": _text(row.get("record_date"), 20), "unit": cfg["unit"]}
        if cfg["group_field"]:
            out["group"] = _text(row.get(cfg["group_field"]), 120)
        for field in cfg["fields"].split(","):
            if field in ("record_date", cfg["group_field"]):
                continue
            value = row.get(field)
            if field.endswith("_amt"):
                try:
                    out[field] = float(value) if value not in (None, "", "null") else None
                except (TypeError, ValueError):
                    out[field] = None
            else:
                # Text fields (for example security_type_desc) stay text; they are never coerced to numbers.
                out[field] = _text(value, 120) if value not in (None, "", "null") else None
        rows.append(out)
    dates = [r["date"] for r in rows if r["date"]]
    as_of = max(dates) if dates else None
    if not rows:
        return _envelope(status="no_data", reason=f"{cfg['label']} returned no rows.", source=title,
                         as_of=None, source_key="treasury_fiscal_data", view=dataset), [], cached
    return _envelope(status="ok", reason=None, source=title, as_of=as_of, source_key="treasury_fiscal_data",
                     view=dataset, value_field=cfg["value_field"], unit=cfg["unit"], rows=rows), [], cached


# ── Census ACS ──────────────────────────────────────────────────────────


CENSUS_PRESETS = ("acs", "business", "trade")
CENSUS_DEFAULT_CBP_YEAR = 2022


def _shift_month(year: int, month: int, delta: int) -> tuple[int, int]:
    index = year * 12 + (month - 1) + delta
    return index // 12, index % 12 + 1


def _states_from(result: dict[str, Any]) -> list[dict[str, Any]]:
    return sorted(
        (
            {"name": _text(r["name"], 80), "fips": _text(r["fips"], 4), "value": r["value"]}
            for r in result["rows"]
        ),
        key=lambda r: (r["value"] is None, -(r["value"] or 0.0), r["name"] or ""),
    )


async def _census(params: dict[str, Any]) -> tuple[dict[str, Any], list[str], bool]:
    preset = str(params.get("preset") or "acs").strip().lower()
    if preset == "business":
        return await _census_business(params)
    if preset == "trade":
        return await _census_trade(params)
    if preset != "acs":
        msg = f"Preset must be one of {', '.join(CENSUS_PRESETS)}, got '{preset}'."
        return _envelope(status="input_error", reason=msg, source="US Census", as_of=None,
                         source_key="census_acs", view=preset, preset=preset), [msg], False
    return await _census_acs(params)


async def _census_acs(params: dict[str, Any]) -> tuple[dict[str, Any], list[str], bool]:
    year = parse_int(params.get("year"), default=CENSUS_DEFAULT_YEAR, floor=gd.CENSUS_MIN_YEAR, ceiling=gd.CENSUS_MAX_YEAR)
    variable = str(params.get("variable") or "B01003_001E").strip().upper()
    label = f"US Census ACS 5-year {year}"
    if variable not in gd.CENSUS_VARIABLES:
        msg = f"Variable must be one of {', '.join(gd.CENSUS_VARIABLES)}, got '{variable}'."
        return _envelope(status="input_error", reason=msg, source=label, as_of=None,
                         source_key="census_acs", view=variable, preset="acs"), [msg], False
    key = gd.census_key()
    result, error, cached = await gd.census_state_values(year, variable, key)
    if error is not None or result is None:
        reason = f"Census API did not answer ({error})."
        return _envelope(status="provider_unavailable", reason=reason, source=label, as_of=None,
                         source_key="census_acs", view=variable, preset="acs"), [reason], False
    curated = gd.CENSUS_VARIABLES[variable]
    variable_label = await gd.census_variable_label(year, variable) or curated["label"]
    states = _states_from(result)
    key_note = "API key used" if key else f"No {gd.CENSUS_KEY_ENV} set: light keyless use, may be rate limited"
    if not states:
        return _envelope(status="no_data", reason=f"Census returned no state rows for {variable}.",
                         source=label, as_of=None, source_key="census_acs", view=variable, preset="acs"), [], cached
    if all(r["value"] is None for r in states):
        return _envelope(status="no_data", reason="Every state value is suppressed or unavailable for this vintage.",
                         source=label, as_of=f"ACS 5-year {year}", source_key="census_acs", view=variable,
                         preset="acs", variable=variable, variable_label=variable_label, unit=curated["unit"],
                         key_note=key_note, states=states), [], cached
    return _envelope(status="ok", reason=None, source=label, as_of=f"ACS 5-year {year}",
                     source_key="census_acs", view=variable, preset="acs", variable=variable,
                     variable_label=variable_label, unit=curated["unit"], key_note=key_note, states=states,
                     year=year), [], cached


async def _census_business(params: dict[str, Any]) -> tuple[dict[str, Any], list[str], bool]:
    """County Business Patterns: one NAICS sector and metric by state (establishments, employees, payroll)."""
    year = parse_int(params.get("year"), default=CENSUS_DEFAULT_CBP_YEAR,
                     floor=gd.CENSUS_CBP_MIN_YEAR, ceiling=gd.CENSUS_CBP_MAX_YEAR)
    naics = str(params.get("naics") or "72").strip()
    metric = str(params.get("metric") or "ESTAB").strip().upper()
    label = f"County Business Patterns {year}"
    if naics not in gd.CBP_NAICS:
        msg = f"NAICS sector must be one of {', '.join(gd.CBP_NAICS)}, got '{naics}'."
        return _envelope(status="input_error", reason=msg, source=label, as_of=None,
                         source_key="census_cbp", view=metric, preset="business"), [msg], False
    if metric not in gd.CBP_METRICS:
        msg = f"Metric must be one of {', '.join(gd.CBP_METRICS)}, got '{metric}'."
        return _envelope(status="input_error", reason=msg, source=label, as_of=None,
                         source_key="census_cbp", view=metric, preset="business"), [msg], False
    key = gd.census_key()
    result, error, cached = await gd.census_cbp_states(year, naics, metric, key)
    if error is not None or result is None:
        reason = f"Census County Business Patterns did not answer ({error})."
        return _envelope(status="provider_unavailable", reason=reason, source=label, as_of=None,
                         source_key="census_cbp", view=metric, preset="business"), [reason], False
    curated = gd.CBP_METRICS[metric]
    metric_label = await gd.census_variable_label(year, metric, "cbp") or curated["label"]
    sector = f"NAICS {naics} {gd.CBP_NAICS[naics]}"
    states = _states_from(result)
    key_note = "API key used" if key else f"No {gd.CENSUS_KEY_ENV} set: light keyless use, may be rate limited"
    common: dict[str, Any] = {
        "source": label,
        "as_of": f"County Business Patterns {year}",
        "source_key": "census_cbp",
        "view": metric,
        "preset": "business",
        "variable": metric,
        "variable_label": f"{metric_label} · {sector}",
        "unit": curated["unit"],
        "naics": naics,
        "naics_label": gd.CBP_NAICS[naics],
        "year": year,
        "key_note": key_note,
        "states": states,
    }
    if not states:
        return _envelope(status="no_data", reason=f"Census returned no state rows for {sector}.",
                         **{**common, "as_of": None}), [], cached
    if all(r["value"] is None for r in states):
        return _envelope(status="no_data",
                         reason=f"Every state value for {sector} is suppressed or unavailable in {year}.",
                         **common), [], cached
    return _envelope(status="ok", reason=None, **common), [], cached


async def _census_trade(params: dict[str, Any]) -> tuple[dict[str, Any], list[str], bool]:
    """Monthly all-country US exports, imports and balance (USD, not seasonally adjusted)."""
    months = parse_int(params.get("months"), default=12, floor=3, ceiling=60)
    label = "US international trade (Census)"
    today = datetime.now(UTC).date()
    # Monthly trade is published with about a two-month lag.
    end_year, end_month = _shift_month(today.year, today.month, -2)
    start_year, start_month = _shift_month(end_year, end_month, -(months - 1))
    start = f"{start_year:04d}-{start_month:02d}"
    end = f"{end_year:04d}-{end_month:02d}"
    key = gd.census_key()
    exports, export_error, c1 = await gd.census_trade_series("exports", start, end, key)
    imports, import_error, c2 = await gd.census_trade_series("imports", start, end, key)
    common: dict[str, Any] = {
        "source": label,
        "source_key": "census_trade",
        "view": "trade",
        "preset": "trade",
        "unit": "USD",
        "window": {"start": start, "end": end},
        "months": months,
    }
    if exports is None and imports is None:
        reason = f"Census trade API did not answer (exports: {export_error}; imports: {import_error})."
        return _envelope(status="provider_unavailable", reason=reason, as_of=None, **common), [reason], False
    export_by = {r["period"]: r["value"] for r in exports or []}
    import_by = {r["period"]: r["value"] for r in imports or []}
    rows: list[dict[str, Any]] = []
    for period in sorted(set(export_by) | set(import_by)):
        exp = export_by.get(period)
        imp = import_by.get(period)
        rows.append({
            "period": period,
            "exports": exp,
            "imports": imp,
            "balance": (exp - imp) if exp is not None and imp is not None else None,
        })
    warnings: list[str] = []
    partial: list[str] = []
    if exports is None:
        partial.append(f"exports unavailable ({export_error})")
    if imports is None:
        partial.append(f"imports unavailable ({import_error})")
    if partial:
        warnings.append("; ".join(partial))
    observed = [r for r in rows if r["exports"] is not None or r["imports"] is not None]
    if not observed:
        return _envelope(status="no_data", reason=f"Census trade returned no monthly values for {start} to {end}.",
                         as_of=None, rows=rows, **common), warnings, c1 and c2
    as_of = observed[-1]["period"]
    return _envelope(status="ok", reason=None, as_of=f"Trade through {as_of}", rows=rows,
                     partial_reason="; ".join(partial) or None, **common), warnings, c1 and c2


# ── Congress.gov ────────────────────────────────────────────────────────

_CHAMBER_SLUG = {
    "HR": "house-bill", "S": "senate-bill", "HRES": "house-resolution", "SRES": "senate-resolution",
    "HJRES": "house-joint-resolution", "SJRES": "senate-joint-resolution",
    "HCONRES": "house-concurrent-resolution", "SCONRES": "senate-concurrent-resolution",
}


def _ordinal(n: int) -> str:
    if 10 <= n % 100 <= 20:
        suffix = "th"
    else:
        suffix = {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")
    return f"{n}{suffix}"


def _bill_url(congress: Any, bill_type: str | None, number: Any) -> str | None:
    slug = _CHAMBER_SLUG.get(str(bill_type or "").upper())
    if not slug or not isinstance(congress, int) or number in (None, ""):
        return None
    return f"https://www.congress.gov/bill/{_ordinal(congress)}-congress/{slug}/{number}"


async def _congress(params: dict[str, Any]) -> tuple[dict[str, Any], list[str], bool]:
    label = "Congress.gov bills"
    key = gd.congress_key()
    if key is None:
        reason = (
            f"Congress.gov needs a free API key. Set {gd.CONGRESS_KEY_ENV} in the environment "
            "(key from api.data.gov) and reopen this pane. No bill rows are shown without it."
        )
        return _envelope(status="needs_key", reason=reason, source=label, as_of=None,
                         source_key="congress_gov", view="bills"), [], False
    limit = parse_int(params.get("limit"), default=20, floor=1, ceiling=250)
    payload, error, cached = await gd.congress_bills(limit, key)
    if error is not None or payload is None:
        reason = f"Congress.gov did not answer ({error})."
        return _envelope(status="provider_unavailable", reason=reason, source=label, as_of=None,
                         source_key="congress_gov", view="bills"), [reason], False
    bills: list[dict[str, Any]] = []
    for raw in payload.get("bills") or []:
        if not isinstance(raw, dict):
            continue
        action = raw.get("latestAction") if isinstance(raw.get("latestAction"), dict) else {}
        bill_type = _text(raw.get("type"), 16)
        bills.append({
            "congress": raw.get("congress") if isinstance(raw.get("congress"), int) else None,
            "type": bill_type,
            "number": _text(raw.get("number"), 16),
            "title": _text(raw.get("title"), 300),
            "origin_chamber": _text(raw.get("originChamber"), 40),
            "latest_action_date": _text(action.get("actionDate"), 20),
            "latest_action": _text(action.get("text"), 300),
            "update_date": _text(raw.get("updateDate"), 40),
            "url": _bill_url(raw.get("congress"), bill_type, raw.get("number")),
        })
    counts = Counter(b["type"] or "unknown" for b in bills)
    type_summary = [{"type": t, "count": n} for t, n in counts.most_common()]
    pagination = payload.get("pagination") if isinstance(payload.get("pagination"), dict) else {}
    total = pagination.get("count") if isinstance(pagination.get("count"), int) else None
    if not bills:
        return _envelope(status="no_data", reason="Congress.gov returned no bills.", source=label, as_of=None,
                         source_key="congress_gov", view="bills"), [], cached
    return _envelope(status="ok", reason=None, source=label, as_of=_iso_now(), source_key="congress_gov",
                     view="bills", bills=bills, type_summary=type_summary, total_count=total), [], cached


@FunctionRegistry.register
class GOVFunction(BaseFunction):
    code = "GOV"
    name = "Open Government Data"
    category = "macro"
    description = (
        "Open government data: CKAN dataset and publisher search with CSV/JSON resource preview (data.gov, "
        "data.gov.uk, open.canada.ca, HDX or a custom CKAN portal), US Treasury Fiscal Data series, Census ACS "
        "state estimates and Congress.gov bills (key required)."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        source = str(params.get("source") or "ckan").strip().lower()
        if source not in SOURCES:
            msg = f"Source must be one of {', '.join(SOURCES)}, got '{source}'."
            data = _envelope(status="input_error", reason=msg, source="Open Government Data", as_of=None,
                             source_key="gov", view=source)
            return _result(self.code, data, warnings=[msg], from_cache=False)
        handler = {"ckan": _ckan, "treasury": _treasury, "census": _census, "congress": _congress}[source]
        data, warnings, from_cache = await handler(params)
        data["source_selector"] = source
        return _result(self.code, data, warnings=[w for w in warnings if w], from_cache=from_cache)
