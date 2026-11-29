"""GEO - Geopolitical Events Map.

One response feeds the map pane, its filters, KPIs, hotspot ranking and linked table:

* ``events``: GDELT DOC headlines tagged by country (no coordinates, country-level precision),
  plus ACLED coded events with coordinates when a free key is configured.
* ``locations``: places from the GDELT 2.0 event export (last two hours, CAMEO-coded, real coordinates).
* ``hotspots``: countries ranked by event count with a bucketed sparkline.
* ``kpis``: counts derived from the rows shown, including the geocoded share.
* ``sources``: one entry per upstream with its status and reason. A failed or unconfigured
  source is named here; no sample or estimated event is ever produced.

Every upstream is keyless except ACLED, which is optional. The same GDELT DOC adapter that
backs MEET is reused, so GEO and MEET share one rate-limited, cached DOC path.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any

import httpx

from showme.engine.core.base_function import BaseFunction, FunctionDeps, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.core.base_data_source import DataSourceError
from showme.engine.data_sources.news import gdelt_events, geo_feeds
from showme.engine.data_sources.news.gdelt_adapter import GDELTAdapter
from showme.engine.services import geo_events as ge
from showme.engine.services import world_events as we

DOC_MAX_RECORDS = 250
DEFAULT_LIMIT = 300
MAX_LIMIT = 1000
HOTSPOT_LIMIT = 15
# Each upstream gets its own budget inside the server's 14 s function limit,
# so a slow source is reported as such instead of blanking the whole map.
SOURCE_BUDGET_S = 11.0
EVENT_EXPORT_BUDGET_S = 9.0
UNAVAILABLE_NEXT_ACTIONS = [
    "GDELT is rate limited or unreachable; retry in a few minutes.",
    "Add SHOWME_ACLED_KEY and SHOWME_ACLED_EMAIL for coded conflict events (optional).",
]

METHODOLOGY = (
    "GEO combines three upstreams, each labelled with its own source. GDELT DOC headlines are "
    "matched to countries by a keyword gazetteer and carry country-level precision only. "
    "Map pins come from the GDELT 2.0 event export (the newest eight 15-minute files, about two hours): CAMEO-coded events with the action's place and coordinates, grouped by place with event count, mentions, mean Goldstein scale and tone. Economy, regulation and crypto are not CAMEO concepts, so those categories have no pins. "
    "ACLED coded events are shown only when the user configured a free key. Categories come from "
    "keyword rules on the headline; a category filter also changes the GEO query. Counts are the "
    "number of rows shown, never estimated. Undated headlines count toward totals but not the "
    "daily sparkline. Missing values are null, never zero."
)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _as_int(value: Any, default: int) -> int:
    try:
        return int(float(str(value)))
    except (TypeError, ValueError):
        return default


def _event_public(row: dict[str, Any]) -> dict[str, Any]:
    details = row.get("details") or {}
    return {
        "id": row.get("id"),
        "title": row.get("title"),
        "category": row.get("category"),
        "summary": row.get("summary"),
        "countries": row.get("countries") or [],
        "country_names": row.get("country_names") or [],
        "when_utc": row.get("when_utc"),
        "undated": bool(row.get("undated")) or not row.get("when_utc"),
        "lat": row.get("lat"),
        "lon": row.get("lon"),
        "precision": row.get("precision"),
        "impact": row.get("impact"),
        "fatalities": row.get("fatalities"),
        "url": details.get("article_url") or details.get("url"),
        "publisher": details.get("publisher"),
        "source": row.get("kind"),
    }


def _location_public(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row.get("id"),
        "name": row.get("name"),
        "lat": row.get("lat"),
        "lon": row.get("lon"),
        "count": row.get("count"),
        "url": row.get("url"),
        "precision": "point",
        "source": "gdelt_geo",
        "category": row.get("category"),
        "event_type": (row.get("details") or {}).get("event_type"),
        "mentions": (row.get("details") or {}).get("mentions"),
        "goldstein": (row.get("details") or {}).get("goldstein"),
        "tone": (row.get("details") or {}).get("tone"),
        "when_utc": row.get("when_utc"),
    }


@FunctionRegistry.register
class GEOFunction(BaseFunction):
    code = "GEO"
    name = "Geopolitical Events Map"
    category = "news"
    description = (
        "Geopolitical events on a world map: GDELT headlines tagged by country, GDELT event-export places "
        "with coordinates and optional ACLED conflict events, with hotspot ranking."
    )

    def __init__(self, deps: FunctionDeps | None = None) -> None:
        super().__init__(deps)
        self._gdelt: GDELTAdapter | None = None
        self._events_coverage: dict[str, Any] | None = None
        self._http: httpx.AsyncClient | None = None

    def _doc(self) -> GDELTAdapter:
        if self._gdelt is None:
            self._gdelt = GDELTAdapter()
        return self._gdelt

    def _client(self) -> httpx.AsyncClient:
        if self._http is None:
            self._http = httpx.AsyncClient(timeout=httpx.Timeout(25.0, connect=10.0))
        return self._http

    async def _doc_rows(self, query: str, start: datetime, now: datetime, limit: int) -> list[dict[str, Any]]:
        articles = await self._doc().search(query, start=start, end=now, max_records=DOC_MAX_RECORDS)
        return ge.normalize_world_rows(we.world_rows(articles, now=now, source="gdelt", limit=limit))

    async def _geo_rows(self, category: str) -> list[dict[str, Any]]:
        # GDELT GEO 2.0 (api/v2/geo/geo) now answers 404; the pins come from the
        # keyless 15-minute GDELT event export (last two hours, CAMEO-coded,
        # with the action's coordinates).
        rows, coverage = await gdelt_events.latest_rows(self._client(), budget=EVENT_EXPORT_BUDGET_S)
        self._events_coverage = coverage
        out: list[dict[str, Any]] = []
        for place in gdelt_events.aggregate_places(rows, category=category):
            name = place["name"]
            out.append({
                "id": f"evt:{place['lat']}:{place['lon']}:{name or ''}",
                "kind": "location",
                "title": name or "Unnamed place",
                "name": name,
                "summary": f"{place['count']} {place['event_type'].lower()} event(s), {place['mentions']} mentions",
                "lat": place["lat"],
                "lon": place["lon"],
                "count": place["count"],
                "url": place["url"],
                "precision": "point",
                "countries": [],
                "country_names": [],
                "when_utc": place["when_utc"],
                "category": place["category"],
                "details": {
                    "url": place["url"],
                    "publisher": None,
                    "event_type": place["event_type"],
                    "goldstein": place["goldstein"],
                    "tone": place["tone"],
                    "mentions": place["mentions"],
                },
                "spot": False,
            })
        return out

    async def _acled_rows(self, start: datetime, now: datetime) -> tuple[list[dict[str, Any]], bool]:
        payload = await geo_feeds.fetch_acled(start, now, client=self._client())
        raw = payload.get("data")
        # ACLED answers at most ACLED_LIMIT rows per request and has no paging here.
        truncated = isinstance(raw, list) and len(raw) >= geo_feeds.ACLED_LIMIT
        return ge.parse_acled(payload), truncated

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        now = _utc_now()
        window = str(params.get("window") or ge.DEFAULT_WINDOW).strip().lower()
        category = str(params.get("category") or "all").strip().lower()
        country = str(params.get("country") or "").strip()
        city = str(params.get("city") or "").strip()
        keyword = str(params.get("keyword") or params.get("query") or "").strip()
        limit = max(20, min(_as_int(params.get("limit"), DEFAULT_LIMIT), MAX_LIMIT))

        if window not in ge.WINDOWS:
            return self._input_error(instrument, f"window must be one of 24h, 7d, 30d (got {window!r})")
        if category not in ge.CATEGORIES:
            return self._input_error(instrument, f"category must be one of {', '.join(ge.CATEGORIES)}")
        # An unknown country must not silently widen the result to every country.
        if country and not ge.resolve_iso(country):
            return self._input_error(
                instrument,
                f"country not recognised: {country!r}. Use an ISO2 code or an English country name.",
            )

        start = ge.window_start(window, now)
        timespan = ge.WINDOWS[window]["gdelt_timespan"]
        acled = geo_feeds.acled_status()
        want_acled = acled["status"] == "configured" and category in ("all", "conflict") and not country
        # Location markers carry no country code, so a country filter hides them.
        want_geo = not country

        doc_query = ge.geo_query(keyword, category, english=True)
        geo_query = ge.geo_query(keyword, category, english=False)
        tasks: dict[str, Any] = {
            "gdelt_doc": self._doc_rows(doc_query, start, now, limit=DOC_MAX_RECORDS),
        }
        if want_geo:
            tasks["gdelt_geo"] = self._geo_rows(category)
        if want_acled:
            tasks["acled"] = self._acled_rows(start, now)
        results = await asyncio.gather(
            *(asyncio.wait_for(task, SOURCE_BUDGET_S) for task in tasks.values()),
            return_exceptions=True,
        )

        sources: list[dict[str, Any]] = []
        warnings: list[str] = []
        chunks: dict[str, list[dict[str, Any]]] = {}
        acled_truncated = False
        for name, outcome in zip(tasks, results, strict=True):
            if isinstance(outcome, BaseException):
                readable = isinstance(outcome, (geo_feeds.GeoFeedError, DataSourceError))
                if isinstance(outcome, (asyncio.TimeoutError, TimeoutError)):
                    reason = f"no answer within {SOURCE_BUDGET_S:.0f} s; shown without this source"
                elif readable:
                    reason = str(outcome)[:200]
                else:
                    reason = f"{type(outcome).__name__}: {str(outcome)[:160]}"
                sources.append({"id": name, "status": "error", "count": None, "reason": reason})
                warnings.append(f"{name} unavailable: {reason}")
                chunks[name] = []
            else:
                rows = outcome
                if name == "acled":
                    rows, acled_truncated = outcome
                chunks[name] = list(rows)
                sources.append({"id": name, "status": "ok", "count": len(chunks[name]), "reason": None})

        if not want_geo:
            sources.append({"id": "gdelt_geo", "status": "skipped", "count": None,
                            "reason": "Country filter set: GEO places carry no country code."})
        if not want_acled:
            reason = acled["reason"] if acled["status"] != "configured" else "ACLED covers only the conflict category and no country filter."
            sources.append({"id": "acled", "status": acled["status"], "count": None, "reason": reason})

        doc_failed = any(s["id"] == "gdelt_doc" and s["status"] == "error" for s in sources)
        any_ok = any(s["status"] == "ok" for s in sources)

        # The keyword and the category are part of each upstream query; the rows are not
        # re-filtered on headline text, so a body-only match is not dropped.
        # ACLED is not queried by keyword, so its rows are matched on the keyword here.
        acled_rows = ge.filter_events(chunks.get("acled", []), keyword=keyword)
        events = ge.filter_events(
            chunks.get("gdelt_doc", []) + acled_rows,
            category=category, country=country, city=city, window_from=start,
        )
        events.sort(key=lambda r: str(r.get("when_utc") or ""), reverse=True)
        locations = ge.filter_events(chunks.get("gdelt_geo", []), city=city)
        locations.sort(key=lambda r: -(r.get("count") or 0))

        shown_events = events[:limit]
        hotspots = ge.country_hotspots(events, now=now, window=window, limit=HOTSPOT_LIMIT)
        kpis = ge.summarize(events, locations)

        if not any_ok:
            status = "provider_unavailable"
            next_actions = UNAVAILABLE_NEXT_ACTIONS
        elif not events and not locations:
            status = "empty"
            next_actions = ["Widen the window or clear the filters."]
        else:
            status = "ok"
            next_actions = []

        notes: list[str] = []
        if doc_failed and any_ok:
            notes.append("Headline source unavailable; the map shows only the remaining sources.")
        cov = self._events_coverage or {}
        if cov and cov.get("files_read", 0) < cov.get("files_requested", 0):
            notes.append(
                f"GDELT event export: {cov.get('files_read', 0)} of {cov.get('files_requested', 0)} "
                "15-minute files read in time; places cover part of the last two hours."
            )
        if acled_truncated:
            notes.append(
                f"ACLED returned the maximum of {geo_feeds.ACLED_LIMIT} rows for this window; "
                "some coded events may be missing."
            )

        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={
                "status": status,
                "as_of": now.isoformat(),
                "window": window,
                "filters": {
                    "category": category,
                    "country": country or None,
                    "city": city or None,
                    "keyword": keyword or None,
                },
                "kpis": kpis,
                "events": [_event_public(r) for r in shown_events],
                "events_total": len(events),
                "locations": [_location_public(r) for r in locations[:limit]],
                "places_window": self._events_coverage,
                "hotspots": hotspots,
                "country_counts": ge.country_counts(events),
                "sources": sources,
                "acled": acled,
                "notes": notes,
                "next_actions": next_actions,
                "methodology": METHODOLOGY,
            },
            sources=[
                s["id"] for s in sources if s["status"] == "ok"
            ],
            warnings=warnings + notes,
            metadata={
                "live": any_ok and not warnings,
                "as_of": now.isoformat(),
                "data_mode": status,
                "window": window,
                "category": category,
            },
        )

    def _input_error(self, instrument: Instrument | None, reason: str) -> FunctionResult:
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={
                "status": "input_error",
                "reason": reason,
                "events": [],
                "locations": [],
                "hotspots": [],
                "kpis": None,
                "sources": [],
                "next_actions": [reason],
                "methodology": METHODOLOGY,
            },
            sources=[],
            warnings=[reason],
            metadata={"live": False, "data_mode": "unavailable"},
        )


__all__ = ["GEOFunction"]
