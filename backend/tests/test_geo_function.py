"""GEO function: every upstream is mocked (no network). Covers honest states and filters."""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import httpx
import pytest

from showme.engine.data_sources.news import geo_feeds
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
    monkeypatch.setattr(geo_feeds, "_next_gdelt_call", 0.0)
    monkeypatch.setenv("SHOWME_ACLED_KEY", "")
    monkeypatch.setenv("SHOWME_ACLED_EMAIL", "")
    yield
    geo_feeds.reset_cache()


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
GEO_OK = {"api.gdeltproject.org/api/v2/geo/geo": httpx.Response(200, json=GEO_PAYLOAD)}


def test_geo_returns_country_events_locations_and_hotspots():
    res = _run(_fn({**DOC_OK, **GEO_OK}), window="7d")
    data = res.data
    assert data["status"] == "ok"
    assert data["window"] == "7d"
    assert len(data["events"]) == 2
    assert all(e["precision"] == "country" for e in data["events"])
    assert len(data["locations"]) == 1
    assert data["locations"][0]["count"] == 7
    assert data["locations"][0]["precision"] == "point"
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
        "api.gdeltproject.org/api/v2/geo/geo": httpx.ConnectError("offline"),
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
    routes = {**DOC_OK, "api.gdeltproject.org/api/v2/geo/geo": httpx.ConnectError("offline")}
    res = _run(_fn(routes), window="7d")
    assert res.data["status"] == "ok"
    assert res.data["locations"] == []
    geo_row = next(s for s in res.data["sources"] if s["id"] == "gdelt_geo")
    assert geo_row["status"] == "error"
    assert res.data["events"]


def test_geo_empty_when_upstreams_answer_with_no_rows():
    routes = {
        "api.gdeltproject.org/api/v2/doc/doc": httpx.Response(200, json={"articles": []}),
        "api.gdeltproject.org/api/v2/geo/geo": httpx.Response(200, json={"features": []}),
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
    assert not any("/geo/geo" in c for c in calls)
    geo_row = next(s for s in res.data["sources"] if s["id"] == "gdelt_geo")
    assert geo_row["status"] == "skipped"
    assert all("TR" in e["countries"] for e in res.data["events"])


def test_geo_category_changes_the_gdelt_query():
    calls: list[str] = []
    _run(_fn({**DOC_OK, **GEO_OK}, calls), window="7d", category="conflict", keyword="gas")
    geo_urls = [c for c in calls if "/geo/geo" in c]
    assert geo_urls and "airstrike" in geo_urls[0]
    assert "gas" in geo_urls[0]


def test_geo_city_filter_applies_to_events():
    res = _run(_fn({**DOC_OK, **GEO_OK}), window="7d", city="ankara")
    assert [e["title"] for e in res.data["events"]] == ["Ceasefire talks in Ankara stall"]
    assert res.data["locations"][0]["name"] == "Ankara, Turkey"


def test_geo_rate_limited_geo_feed_is_reported_with_reason():
    routes = {**DOC_OK, "api.gdeltproject.org/api/v2/geo/geo": httpx.Response(429, json={})}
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
    assert len(res.data["locations"]) == 1
    assert res.data["locations"][0]["lon"] == 32.85
