"""GEO function: every upstream is mocked (no network). Covers honest states and filters."""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import httpx
import pytest

from showme.engine.data_sources.news import gdelt_events, geo_feeds
from showme.engine.data_sources.news.gdelt_adapter import GDELTAdapter
from showme.engine.functions.news.geo import GEOFunction


def _seen(hours_ago: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(hours=hours_ago)).strftime("%Y%m%dT%H%M%SZ")


def _articles() -> dict:
    return {
        "articles": [
            {"title": "Ceasefire talks in Ankara stall", "url": "https://news.example/a", "seendate": _seen(1),
             "domain": "news.example", "sourcecountry": "Turkey"},
            {"title": "Missile strike reported near Kyiv", "url": "https://news.example/b", "seendate": _seen(3),
             "domain": "news.example"},
        ]
    }


GEO_PAYLOAD = {
    "features": [
        {"geometry": {"type": "Point", "coordinates": [32.85, 39.93]},
         "properties": {"name": "Ankara, Turkey", "count": 7, "url": "https://news.example/geo"}},
        {"geometry": {"type": "Point", "coordinates": [200, 0]}, "properties": {"name": "bad"}},
    ]
}


@pytest.fixture(autouse=True)
def _reset_feeds(monkeypatch):
    geo_feeds.reset_cache()
    gdelt_events._file_cache.clear()
    monkeypatch.setattr(geo_feeds, "_next_gdelt_call", 0.0)
    monkeypatch.setenv("SHOWME_ACLED_KEY", "")
    monkeypatch.setenv("SHOWME_ACLED_EMAIL", "")
    yield
    geo_feeds.reset_cache()
    gdelt_events._file_cache.clear()


def _router(routes: dict[str, httpx.Response | Exception], calls: list[str] | None = None):
    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if calls is not None:
            calls.append(url)
        for prefix, resp in routes.items():
            if prefix in url:
                if isinstance(resp, Exception):
                    raise resp
                return resp
        return httpx.Response(404, json={"error": "no route"})

    return httpx.MockTransport(handler)


def _fn(routes: dict, calls: list[str] | None = None) -> GEOFunction:
    fn = GEOFunction()
    transport = _router(routes, calls)
    doc = GDELTAdapter()
    doc._client = httpx.AsyncClient(transport=transport)  # DOC API through the mock transport
    doc._next_request = 0.0
    fn._gdelt = doc
    fn._http = httpx.AsyncClient(transport=transport)
    return fn


def _run(fn: GEOFunction, **params):
    return asyncio.run(fn.execute(**params))


DOC_OK = {"api.gdeltproject.org/api/v2/doc/doc": httpx.Response(200, json=_articles())}
def _export_row(root: str, lat: str, lon: str, name: str, url: str) -> str:
    cols = [""] * 61
    cols[1], cols[28], cols[30], cols[31], cols[34] = "20261128", root, "-5.0", "7", "-2.0"
    cols[52], cols[56], cols[57], cols[59], cols[60] = name, lat, lon, "20261129033000", url
    return "\t".join(cols)


def _export_zip(rows: list[str]) -> bytes:
    import io
    import zipfile

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("20261129033000.export.CSV", "\n".join(rows))
    return buf.getvalue()


LASTUPDATE = "data.gdeltproject.org/gdeltv2/lastupdate.txt"
EXPORT = ".export.CSV.zip"
_LASTUPDATE_BODY = "21686 x https://data.gdeltproject.org/gdeltv2/20261129033000.export.CSV.zip\n"
GEO_OK = {
    LASTUPDATE: httpx.Response(200, text=_LASTUPDATE_BODY),
    EXPORT: httpx.Response(200, content=_export_zip([
        _export_row("19", "39.93", "32.85", "Ankara, Turkey", "https://news.example/geo"),
        _export_row("04", "38.9", "-77.03", "Washington, District of Columbia, United States", "https://news.example/dc"),
        _export_row("19", "0", "200", "bad", "https://news.example/bad"),
    ])),
}


def test_geo_returns_country_events_locations_and_hotspots():
    res = _run(_fn({**DOC_OK, **GEO_OK}), window="7d")
    data = res.data
    assert data["status"] == "ok"
    assert data["window"] == "7d"
    assert len(data["events"]) == 2
    assert all(e["precision"] == "country" for e in data["events"])
    assert {loc["name"] for loc in data["locations"]} == {
        "Ankara, Turkey", "Washington, District of Columbia, United States"}
    # the mock answers every one of the eight 15-minute files with the same rows
    assert all(loc["precision"] == "point" and loc["count"] == gdelt_events.DEFAULT_FILES for loc in data["locations"])
    assert data["places_window"]["files_read"] == gdelt_events.DEFAULT_FILES
    ankara = next(loc for loc in data["locations"] if loc["name"] == "Ankara, Turkey")
    assert ankara["category"] == "conflict" and ankara["url"] == "https://news.example/geo"
    assert data["kpis"]["geocoded_share"] == 0.0
    assert data["hotspots"], "hotspots derived from the event rows"
    assert {s["id"]: s["status"] for s in data["sources"]}["gdelt_geo"] == "ok"
    assert "gdelt_doc" in res.sources and "gdelt_geo" in res.sources


def test_geo_acled_is_key_missing_and_never_sampled():
    res = _run(_fn({**DOC_OK, **GEO_OK}), window="7d")
    assert res.data["acled"]["status"] == "key_missing"
    assert "SHOWME_ACLED_KEY" in res.data["acled"]["reason"]
    assert not any(e["source"] == "acled" for e in res.data["events"])
    acled_row = next(s for s in res.data["sources"] if s["id"] == "acled")
    assert acled_row["status"] == "key_missing"


def test_geo_acled_events_are_used_when_configured(monkeypatch):
    monkeypatch.setenv("SHOWME_ACLED_KEY", "k")
    monkeypatch.setenv("SHOWME_ACLED_EMAIL", "analyst@example.org")
    acled = {
        "data": [{"event_id_cnty": "TUR9", "event_type": "Battles", "latitude": "37.0", "longitude": "38.0",
                  "country": "Turkey", "event_date": (datetime.now(timezone.utc) - timedelta(hours=2)).date().isoformat(), "fatalities": "1"}]
    }
    routes = {**DOC_OK, **GEO_OK, "api.acleddata.com/acled/read": httpx.Response(200, json=acled)}
    res = _run(_fn(routes), window="7d")
    acled_events = [e for e in res.data["events"] if e["source"] == "acled"]
    assert len(acled_events) == 1
    assert (acled_events[0]["lat"], acled_events[0]["lon"]) == (37.0, 38.0)
    assert res.data["kpis"]["geocoded_events"] == 1


def test_geo_all_upstreams_down_is_provider_unavailable_not_sample():
    routes = {
        "api.gdeltproject.org/api/v2/doc/doc": httpx.Response(429, json={}),
        LASTUPDATE: httpx.ConnectError("offline"),
    }
    res = _run(_fn(routes), window="24h")
    assert res.data["status"] == "provider_unavailable"
    assert res.data["events"] == []
    assert res.data["locations"] == []
    assert res.data["hotspots"] == []
    assert res.data["kpis"]["events"] == 0
    assert any(s["status"] == "error" for s in res.data["sources"])
    assert res.warnings


def test_geo_one_upstream_down_keeps_the_other():
    routes = {**DOC_OK, LASTUPDATE: httpx.ConnectError("offline")}
    res = _run(_fn(routes), window="7d")
    assert res.data["status"] == "ok"
    assert res.data["locations"] == []
    geo_row = next(s for s in res.data["sources"] if s["id"] == "gdelt_geo")
    assert geo_row["status"] == "error"
    assert res.data["events"]


def test_geo_empty_when_upstreams_answer_with_no_rows():
    routes = {
        "api.gdeltproject.org/api/v2/doc/doc": httpx.Response(200, json={"articles": []}),
        LASTUPDATE: httpx.Response(200, text=_LASTUPDATE_BODY),
        EXPORT: httpx.Response(200, content=_export_zip([])),
    }
    res = _run(_fn(routes), window="7d")
    assert res.data["status"] == "empty"
    assert res.data["events"] == []


def test_geo_invalid_window_and_category_are_input_errors():
    fn = _fn({})
    bad_window = _run(fn, window="90d")
    assert bad_window.data["status"] == "input_error"
    bad_cat = _run(fn, window="7d", category="weather")
    assert bad_cat.data["status"] == "input_error"


def test_geo_country_filter_hides_locations_and_is_reported():
    calls: list[str] = []
    res = _run(_fn({**DOC_OK, **GEO_OK}, calls), window="7d", country="Turkey")
    assert res.data["locations"] == []
    assert not any("gdeltv2" in c for c in calls)
    geo_row = next(s for s in res.data["sources"] if s["id"] == "gdelt_geo")
    assert geo_row["status"] == "skipped"
    assert all("TR" in e["countries"] for e in res.data["events"])


def test_geo_category_filters_event_pins_by_cameo_root():
    calls: list[str] = []
    res = _run(_fn({**DOC_OK, **GEO_OK}, calls), window="7d", category="conflict", keyword="gas")
    assert any(EXPORT in c for c in calls)
    assert [loc["name"] for loc in res.data["locations"]] == ["Ankara, Turkey"]
    assert all(loc["category"] == "conflict" for loc in res.data["locations"])
    doc_urls = [c for c in calls if "/doc/doc" in c]
    assert doc_urls and "gas" in doc_urls[0]


def test_geo_city_filter_applies_to_events():
    res = _run(_fn({**DOC_OK, **GEO_OK}), window="7d", city="ankara")
    assert [e["title"] for e in res.data["events"]] == ["Ceasefire talks in Ankara stall"]
    assert res.data["locations"][0]["name"] == "Ankara, Turkey"


def test_geo_rate_limited_geo_feed_is_reported_with_reason():
    routes = {**DOC_OK, LASTUPDATE: httpx.Response(429, text="")}
    res = _run(_fn(routes), window="7d")
    geo_row = next(s for s in res.data["sources"] if s["id"] == "gdelt_geo")
    assert "rate limited" in geo_row["reason"]
    assert res.data["status"] == "ok"


def test_geo_limit_is_clamped_and_events_are_newest_first():
    # limit is clamped to a floor of 20, so two rows both come back; the total is always reported.
    res = _run(_fn({**DOC_OK, **GEO_OK}), window="7d", limit=1)
    assert len(res.data["events"]) == 2
    assert res.data["events_total"] == 2
    assert res.data["events"][0]["title"] == "Ceasefire talks in Ankara stall"


def test_geo_methodology_and_as_of_present():
    res = _run(_fn({**DOC_OK, **GEO_OK}), window="7d")
    assert "methodology" in res.data and res.data["methodology"]
    assert res.data["as_of"]
    assert res.metadata["as_of"] == res.data["as_of"]


def test_geo_parse_points_drops_invalid_coordinates_in_function():
    res = _run(_fn({**DOC_OK, **GEO_OK}), window="7d")
    names = [loc["name"] for loc in res.data["locations"]]
    assert "bad" not in names and len(names) == 2
    assert 32.85 in {loc["lon"] for loc in res.data["locations"]}


def _acled_event(event_id: str, notes: str, lat: str = "37.0", lon: str = "38.0") -> dict:
    return {
        "event_id_cnty": event_id,
        "event_type": "Battles",
        "latitude": lat,
        "longitude": lon,
        "country": "Turkey",
        "event_date": (datetime.now(timezone.utc) - timedelta(hours=2)).date().isoformat(),
        "fatalities": "0",
        "notes": notes,
    }


def test_geo_unknown_country_is_an_input_error_not_an_unfiltered_map():
    res = _run(_fn({**DOC_OK, **GEO_OK}), window="7d", country="Narnia")
    assert res.data["status"] == "input_error"
    assert "Narnia" in res.data["reason"]
    assert res.data["events"] == [] and res.data["locations"] == []


def test_geo_country_name_resolves_and_is_reported():
    res = _run(_fn({**DOC_OK, **GEO_OK}), window="7d", country="Turkey")
    assert res.data["status"] == "ok"
    assert res.data["filters"]["country"] == "Turkey"


def test_geo_keyword_is_applied_to_acled_rows_that_the_query_never_matches(monkeypatch):
    monkeypatch.setenv("SHOWME_ACLED_KEY", "k")
    monkeypatch.setenv("SHOWME_ACLED_EMAIL", "analyst@example.org")
    acled = {"data": [_acled_event("T1", "Clash near Ankara market"), _acled_event("U1", "Shelling in Kharkiv", "49.9", "36.2")]}
    routes = {**DOC_OK, **GEO_OK, "api.acleddata.com/acled/read": httpx.Response(200, json=acled)}
    res = _run(_fn(routes), window="7d", keyword="Ankara")
    acled_rows = [e for e in res.data["events"] if e["source"] == "acled"]
    assert [e["id"] for e in acled_rows] == ["acled:T1"]


def test_geo_acled_at_the_row_cap_is_disclosed_as_possibly_incomplete(monkeypatch):
    monkeypatch.setenv("SHOWME_ACLED_KEY", "k")
    monkeypatch.setenv("SHOWME_ACLED_EMAIL", "analyst@example.org")
    rows = [_acled_event(f"E{i}", "event") for i in range(geo_feeds.ACLED_LIMIT)]
    routes = {**DOC_OK, **GEO_OK, "api.acleddata.com/acled/read": httpx.Response(200, json={"data": rows})}
    res = _run(_fn(routes), window="7d")
    assert any("maximum" in n and str(geo_feeds.ACLED_LIMIT) in n for n in res.data["notes"])


def test_geo_acled_below_the_cap_has_no_truncation_note(monkeypatch):
    monkeypatch.setenv("SHOWME_ACLED_KEY", "k")
    monkeypatch.setenv("SHOWME_ACLED_EMAIL", "analyst@example.org")
    routes = {**DOC_OK, **GEO_OK, "api.acleddata.com/acled/read": httpx.Response(200, json={"data": [_acled_event("T1", "x")]})}
    res = _run(_fn(routes), window="7d")
    assert not any("maximum" in n for n in res.data["notes"])


def test_geo_payload_carries_country_counts_beyond_the_hotspot_ranking():
    res = _run(_fn({**DOC_OK, **GEO_OK}), window="7d")
    counts = res.data["country_counts"]
    assert isinstance(counts, dict)
    assert all(isinstance(v, int) and v > 0 for v in counts.values())
    assert sum(counts.values()) == sum(h["count"] for h in res.data["hotspots"])


def test_geo_slow_source_is_reported_and_the_rest_still_renders(monkeypatch):
    import showme.engine.functions.news.geo as geo_mod

    monkeypatch.setattr(geo_mod, "SOURCE_BUDGET_S", 0.3)
    fn = _fn({**DOC_OK, **GEO_OK})

    async def slow_geo_rows(category):
        await asyncio.sleep(5)
        return []

    fn._geo_rows = slow_geo_rows  # type: ignore[method-assign]
    res = _run(fn, window="7d")
    geo_row = next(s for s in res.data["sources"] if s["id"] == "gdelt_geo")
    assert geo_row["status"] == "error"
    assert "no answer within" in geo_row["reason"]
    assert res.data["status"] == "ok" and res.data["events"]
