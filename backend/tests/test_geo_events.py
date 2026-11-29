"""GEO pure service: parsing, categories, filters, hotspots and KPIs (no network)."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from showme.engine.services import geo_events as ge

NOW = datetime(2026, 11, 20, 12, 0, tzinfo=timezone.utc)


def _row(title: str, countries: list[str], hours_ago: float | None, **extra):
    when = None if hours_ago is None else (NOW - timedelta(hours=hours_ago)).isoformat()
    base = {
        "id": title,
        "title": title,
        "countries": countries,
        "country_names": [f"name-{c}" for c in countries],
        "when_utc": when,
        "category": "diplomacy",
        "lat": None,
        "lon": None,
        "details": {},
        "spot": False,
    }
    base.update(extra)
    return base


def test_parse_geo_points_keeps_valid_coordinates_only():
    payload = {
        "features": [
            {"geometry": {"coordinates": [28.97, 41.01]}, "properties": {"name": "Istanbul", "count": 12, "url": "https://x"}},
            {"geometry": {"coordinates": [200, 10]}, "properties": {"name": "bad lon"}},
            {"geometry": {"coordinates": [10, 95]}, "properties": {"name": "bad lat"}},
            {"geometry": {"coordinates": ["a", "b"]}, "properties": {"name": "nan"}},
            {"geometry": None, "properties": {"name": "none"}},
            "not-a-feature",
        ]
    }
    points = ge.parse_geo_points(payload)
    assert len(points) == 1
    p = points[0]
    assert (p["lat"], p["lon"]) == (41.01, 28.97)
    assert p["count"] == 12
    assert p["precision"] == "point"
    assert p["category"] == "location"
    assert p["url"] == "https://x"


def test_parse_geo_points_missing_count_is_none_not_zero():
    payload = {"features": [{"geometry": {"coordinates": [1, 2]}, "properties": {"name": "A"}}]}
    assert ge.parse_geo_points(payload)[0]["count"] is None


def test_parse_geo_points_rejects_non_dict_payload():
    assert ge.parse_geo_points(None) == []
    assert ge.parse_geo_points([1, 2]) == []


def test_parse_acled_requires_coordinates():
    payload = {
        "data": [
            {"event_id_cnty": "TUR1", "event_type": "Battles", "latitude": "36.5", "longitude": "36.9",
             "country": "Turkey", "event_date": "2026-11-18", "fatalities": "3", "notes": "clash"},
            {"event_id_cnty": "TUR2", "event_type": "Riots", "latitude": "", "longitude": "1", "country": "Turkey"},
        ]
    }
    rows = ge.parse_acled(payload)
    assert len(rows) == 1
    assert rows[0]["id"] == "acled:TUR1"
    assert rows[0]["category"] == "conflict"
    assert rows[0]["fatalities"] == 3
    assert rows[0]["countries"] == ["TR"]
    assert rows[0]["precision"] == "point"


def test_parse_acled_error_payload_is_empty():
    assert ge.parse_acled({"success": False}) == []
    assert ge.parse_acled({"data": "nope"}) == []


def test_geo_query_category_and_keyword():
    q = ge.geo_query("gas", "conflict", english=True)
    assert "airstrike" in q and '"gas"' in q and q.endswith("sourcelang:english")
    plain = ge.geo_query("", "conflict", english=False)
    assert "sourcelang" not in plain
    world = ge.geo_query("", "all", english=False)
    assert "war" in world and "bitcoin" in world


def test_geo_query_strips_quotes_from_keyword():
    assert '""' not in ge.geo_query('a"b', "all", english=False).replace('"gas"', "")


def test_category_for_row_rules():
    assert ge.category_for_row({"spot": True}) == "conflict"
    assert ge.category_for_row({"details": {"asset_tags": ["BTC"]}}) == "crypto"
    assert ge.category_for_row({"details": {"event_type": "geopolitics"}}) == "diplomacy"
    assert ge.category_for_row({"details": {"event_type": "inflation_print"}}) == "economy"
    assert ge.category_for_row({"details": {"event_type": "regulation"}}) == "regulation"
    assert ge.category_for_row({"details": {"event_type": "hack"}}) == "security"
    assert ge.category_for_row({"details": {}}) == "other"


def test_normalize_world_rows_marks_country_precision_without_coordinates():
    rows = ge.normalize_world_rows([{"id": "a", "countries": ["TR"], "details": {}, "spot": False}])
    assert rows[0]["precision"] == "country"
    assert rows[0]["lat"] is None and rows[0]["lon"] is None
    no_country = ge.normalize_world_rows([{"id": "b", "countries": [], "details": {}}])
    assert no_country[0]["precision"] == "none"


def test_filter_by_category_country_city_and_window():
    rows = [
        _row("Talks in Ankara", ["TR"], 2, category="diplomacy"),
        _row("Strikes near Kyiv", ["UA"], 3, category="conflict"),
        _row("Old story", ["TR"], 200, category="diplomacy"),
    ]
    start = NOW - timedelta(days=7)
    assert [r["id"] for r in ge.filter_events(rows, category="conflict", window_from=start)] == ["Strikes near Kyiv"]
    assert [r["id"] for r in ge.filter_events(rows, country="tr", window_from=start)] == ["Talks in Ankara"]
    assert [r["id"] for r in ge.filter_events(rows, country="Turkey", window_from=start)] == ["Talks in Ankara"]
    assert [r["id"] for r in ge.filter_events(rows, city="ankara", window_from=start)] == ["Talks in Ankara"]
    assert ge.filter_events(rows, category="all", window_from=start) != []


def test_filter_keeps_undated_rows_when_window_is_set():
    rows = [_row("Undated wire", ["FR"], None)]
    assert len(ge.filter_events(rows, window_from=NOW - timedelta(days=1))) == 1


def test_country_hotspots_ranks_counts_and_builds_daily_sparkline():
    rows = [
        _row("a", ["TR"], 1),
        _row("b", ["TR"], 30),
        _row("c", ["UA"], 2),
        _row("d", ["TR"], None),
    ]
    spots = ge.country_hotspots(rows, now=NOW, window="7d", limit=5)
    assert spots[0]["iso2"] == "TR"
    assert spots[0]["count"] == 3
    assert spots[0]["undated"] == 1
    assert spots[0]["bucket"] == "day"
    # 7d spans 8 UTC days when the window start falls on an earlier day than now: the first
    # (partial) day is kept so events in it are plotted, not dropped from the sparkline.
    assert len(spots[0]["sparkline"]) == 8
    # 1h and 30h old rows are inside 7d; the undated row is not in the sparkline.
    assert sum(p["count"] for p in spots[0]["sparkline"]) == 2
    assert spots[1]["iso2"] == "UA"


def test_country_hotspots_hourly_sparkline_for_24h():
    spots = ge.country_hotspots([_row("a", ["TR"], 1)], now=NOW, window="24h")
    assert spots[0]["bucket"] == "hour"
    # 24 hours back from 12:00 touches 25 hourly buckets (the window start hour is kept).
    assert len(spots[0]["sparkline"]) == 25
    assert sum(p["count"] for p in spots[0]["sparkline"]) == 1


def test_country_hotspots_sparkline_keeps_the_first_partial_bucket():
    # 6.5 days back is inside the 7d window, in the window's first UTC day (Nov 13).
    spots = ge.country_hotspots([_row("early", ["TR"], 6.5 * 24)], now=NOW, window="7d")
    assert spots[0]["count"] == 1
    assert sum(p["count"] for p in spots[0]["sparkline"]) == 1
    assert spots[0]["sparkline"][0]["t"] == "2026-11-13"


def test_country_hotspots_hourly_sparkline_keeps_the_window_start_hour():
    # 23h30m back is inside 24h, in the hour bucket 12:00 of the previous day's window start.
    spots = ge.country_hotspots([_row("edge", ["TR"], 23.5)], now=NOW, window="24h")
    assert sum(p["count"] for p in spots[0]["sparkline"]) == 1
    assert spots[0]["sparkline"][0]["t"] == "2026-11-19T12:00Z"


def test_country_counts_covers_every_tagged_country_not_only_the_ranking():
    rows = [_row("a", ["TR", "UA"], 1), _row("b", ["TR"], 2), _row("c", [], 3)]
    assert ge.country_counts(rows) == {"TR": 2, "UA": 1}


def test_summarize_geocoded_share_is_none_without_events():
    out = ge.summarize([], [])
    assert out["events"] == 0
    assert out["geocoded_share"] is None


def test_summarize_counts_geocoded_and_country_level():
    events = [
        {"countries": ["TR"], "lat": 39.9, "lon": 32.8, "category": "conflict"},
        {"countries": ["UA"], "lat": None, "lon": None, "category": "diplomacy"},
        {"countries": [], "lat": None, "lon": None, "category": "other"},
    ]
    out = ge.summarize(events, [{"id": "x"}])
    assert out["events"] == 3
    assert out["geocoded_events"] == 1
    assert out["geocoded_share"] == round(1 / 3, 4)
    assert out["country_level_events"] == 1
    assert out["countries"] == 2
    assert out["locations"] == 1
    cats = {c["category"]: c["count"] for c in out["categories"]}
    assert cats == {"conflict": 1, "diplomacy": 1, "other": 1}
