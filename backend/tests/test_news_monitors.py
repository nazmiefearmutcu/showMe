"""News keyword monitors, news alerts and their routes.

The awareness client is a scripted fake and the SQLite store lives in ``tmp_path``; nothing
touches the network.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.engine.data_sources.awareness import AwarenessResponse, AwarenessUnavailable
from showme.engine.services import alert_engine as ae
from showme.engine.services import news_ai
from showme.engine.services import news_monitors as nm
from showme.server_routes import news_monitors as routes

NOW = datetime(2026, 11, 29, 12, 0, tzinfo=timezone.utc)


@pytest.fixture()
def store(tmp_path, monkeypatch):
    db = tmp_path / "news_monitors.sqlite"
    monkeypatch.setattr(nm, "_db_file", lambda: db)
    return db


class FakeAwareness:
    def __init__(self, items=None, error: str | None = None):
        self.items = items or []
        self.error = error
        self.calls: list[tuple[str, dict]] = []

    async def get(self, path, params=None):
        self.calls.append((path, dict(params or {})))
        if self.error:
            raise AwarenessUnavailable(self.error)
        return AwarenessResponse(data=self.items, meta={"providers": []})


def _story(sid, title, *, minutes_ago=5, topics=None, importance=40, summary=None):
    published = (NOW - timedelta(minutes=minutes_ago)).isoformat()
    return {
        "id": sid,
        "title": title,
        "url": f"https://news.example/{sid}",
        "publisher_name": "Example Wire",
        "published_at": published,
        "summary": summary,
        "topics": topics or [],
        "importance": importance,
    }


def _alert_kinds(result):
    return sorted(a["kind"] for a in result["new_alerts"])


# ----------------------------------------------------------------- keywords


def test_normalise_keywords_trims_lowercases_and_dedupes():
    assert nm.normalise_keywords(["  Fed ", "fed", "", "Rate  Cut"]) == ["fed", "rate cut"]


def test_normalise_keywords_accepts_comma_text():
    assert nm.normalise_keywords("opec, oil,OPEC") == ["opec", "oil"]


def test_normalise_keywords_rejects_empty_and_too_many():
    with pytest.raises(ValueError):
        nm.normalise_keywords(["  ", ""])
    with pytest.raises(ValueError):
        nm.normalise_keywords([f"k{i}" for i in range(nm.MAX_KEYWORDS + 1)])


def test_match_keywords_uses_whole_words_case_insensitively():
    text = "Fed signals rate cut; Federal Reserve minutes out"
    assert nm.match_keywords(text, ["fed", "rate cut", "fedex"]) == ["fed", "rate cut"]
    assert nm.match_keywords("ECB holds", ["ecb"]) == ["ecb"]
    assert nm.match_keywords("Unrelated", ["fed"]) == []


# ----------------------------------------------------------------- store


def test_monitor_crud_round_trip(store):
    made = nm.create_monitor("Central banks", ["Fed", "ECB"], color="warn", now=NOW)
    assert made["keywords"] == ["fed", "ecb"]
    assert made["color"] == "warn"
    assert made["enabled"] is True

    patched = nm.update_monitor(made["id"], label="Banks", enabled=False, now=NOW)
    assert patched["label"] == "Banks"
    assert patched["enabled"] is False
    assert patched["keywords"] == ["fed", "ecb"]

    assert [m["id"] for m in nm.list_monitors()] == [made["id"]]
    assert nm.delete_monitor(made["id"]) is True
    assert nm.get_monitor(made["id"]) is None
    assert nm.update_monitor("000000000000", label="x") is None


def test_colour_is_assigned_from_palette_when_missing(store):
    first = nm.create_monitor("A", ["a"], now=NOW)
    second = nm.create_monitor("B", ["b"], now=NOW)
    assert first["color"] in nm.PALETTE
    assert second["color"] != first["color"]


def test_record_hit_is_once_per_monitor_and_story(store):
    mon = nm.create_monitor("Oil", ["opec"], now=NOW)
    story = _story("s1", "OPEC cuts output")
    assert nm.record_hit(mon["id"], story, ["opec"], now=NOW) is True
    assert nm.record_hit(mon["id"], story, ["opec"], now=NOW) is False
    by_story = nm.hits_in_window(24, now=NOW)
    assert list(by_story) == ["s1"]
    assert by_story["s1"][0]["label"] == "Oil"


def test_hits_of_disabled_monitors_are_hidden(store):
    mon = nm.create_monitor("Oil", ["opec"], now=NOW)
    nm.record_hit(mon["id"], _story("s1", "OPEC"), ["opec"], now=NOW)
    nm.update_monitor(mon["id"], enabled=False, now=NOW)
    assert nm.hits_in_window(24, now=NOW) == {}


def test_add_alert_dedupes_on_key(store):
    assert nm.add_alert("critical:s1", kind="critical", title="t", detail="d", now=NOW) is True
    assert nm.add_alert("critical:s1", kind="critical", title="t", detail="d", now=NOW) is False
    assert [a["dedupe_key"] for a in nm.list_alerts()] == ["critical:s1"]


def test_settings_defaults_and_validation(store):
    assert nm.get_settings() == {
        "monitor_hits": True,
        "critical": True,
        "volume_spikes": True,
        "max_age_hours": 1,
    }
    saved = nm.save_settings({"volume_spikes": False, "max_age_hours": 6, "bogus": 1})
    assert saved["volume_spikes"] is False
    assert saved["max_age_hours"] == 6
    assert "bogus" not in saved
    with pytest.raises(ValueError):
        nm.save_settings({"max_age_hours": 0})


# ----------------------------------------------------------------- pure logic


def test_is_fresh_needs_a_publish_time_inside_the_cutoff():
    recent = (NOW - timedelta(minutes=30)).isoformat()
    old = (NOW - timedelta(hours=3)).isoformat()
    assert nm.is_fresh(recent, now=NOW, max_age_hours=1) is True
    assert nm.is_fresh(old, now=NOW, max_age_hours=1) is False
    assert nm.is_fresh(None, now=NOW, max_age_hours=1) is False
    assert nm.is_fresh("not a date", now=NOW, max_age_hours=1) is False


def test_volume_spike_needs_floor_and_multiple_of_baseline():
    # Baseline: 23 stories spread over the 23 hours before the last hour (1 per hour).
    rows = [_story(f"b{i}", "x", minutes_ago=90 + 60 * i, topics=["energy"]) for i in range(23)]
    # Current hour: 8 energy stories, and 2 finance stories (below the floor).
    rows += [_story(f"c{i}", "x", minutes_ago=i * 5 + 1, topics=["energy"]) for i in range(8)]
    rows += [_story(f"f{i}", "x", minutes_ago=i + 1, topics=["finance"]) for i in range(2)]
    spikes = nm.volume_spikes(rows, now=NOW)
    assert [s["topic"] for s in spikes] == ["energy"]
    assert spikes[0]["count"] == 8
    assert spikes[0]["baseline_per_hour"] == pytest.approx(1.0)


def test_volume_spike_ignores_rows_without_publish_time():
    rows = [{"id": f"n{i}", "topics": ["energy"], "published_at": None} for i in range(10)]
    assert nm.volume_spikes(rows, now=NOW) == []


# ----------------------------------------------------------------- scanner


def test_scan_records_fresh_monitor_hit_and_alert_once(store):
    nm.create_monitor("Oil", ["opec"], now=NOW)
    items = [_story("s1", "OPEC agrees cut", minutes_ago=10)]
    client = FakeAwareness(items)

    first = asyncio.run(nm.scan_once(client, now=NOW))
    assert first["status"] == "ok"
    assert first["new_hits"] == 1
    assert _alert_kinds(first) == ["monitor"]
    assert client.calls[0][0] == "/news"

    second = asyncio.run(nm.scan_once(client, now=NOW))
    assert second["new_hits"] == 0
    assert second["new_alerts"] == []


def test_stale_monitor_hit_is_recorded_but_not_alerted(store):
    nm.create_monitor("Oil", ["opec"], now=NOW)
    client = FakeAwareness([_story("s1", "OPEC agrees cut", minutes_ago=180)])
    result = asyncio.run(nm.scan_once(client, now=NOW))
    assert result["new_hits"] == 1
    assert result["new_alerts"] == []
    assert "s1" in nm.hits_in_window(24, now=NOW)


def test_critical_story_alerts_only_at_or_above_85(store):
    client = FakeAwareness(
        [
            _story("hi", "Bank failure", minutes_ago=5, importance=90),
            _story("mid", "Routine update", minutes_ago=5, importance=84),
        ]
    )
    result = asyncio.run(nm.scan_once(client, now=NOW))
    keys = [a["dedupe_key"] for a in result["new_alerts"]]
    assert keys == ["critical:hi"]


def test_toggles_switch_alert_types_off(store):
    nm.save_settings({"critical": False, "volume_spikes": False})
    nm.create_monitor("Oil", ["opec"], now=NOW)
    client = FakeAwareness([_story("hi", "OPEC bank failure", minutes_ago=5, importance=99)])
    result = asyncio.run(nm.scan_once(client, now=NOW))
    assert _alert_kinds(result) == ["monitor"]


def test_age_cutoff_setting_widens_alerting(store):
    nm.save_settings({"max_age_hours": 6})
    client = FakeAwareness([_story("hi", "Bank failure", minutes_ago=120, importance=95)])
    result = asyncio.run(nm.scan_once(client, now=NOW))
    assert [a["dedupe_key"] for a in result["new_alerts"]] == ["critical:hi"]


def test_provider_unavailable_returns_reason_without_alerts(store):
    client = FakeAwareness(error="awareness is down")
    result = asyncio.run(nm.scan_once(client, now=NOW))
    assert result == {
        "status": "provider_unavailable",
        "reason": "awareness is down",
        "stories": 0,
        "new_hits": 0,
        "new_alerts": [],
    }
    assert nm.list_alerts() == []


def test_scan_due_throttles_to_interval():
    assert nm.scan_due(NOW, None) is True
    assert nm.scan_due(NOW, NOW - timedelta(seconds=30), every_seconds=60) is False
    assert nm.scan_due(NOW, NOW - timedelta(seconds=61), every_seconds=60) is True


def test_news_pass_in_alert_engine_logs_new_alerts_once(store, tmp_path, monkeypatch):
    fires = tmp_path / "alert_fires.jsonl"
    monkeypatch.setattr(ae, "_fires_log", lambda: fires)
    nm.create_monitor("Oil", ["opec"], now=NOW)
    client = FakeAwareness([_story("s1", "OPEC agrees cut", minutes_ago=5)])
    real_scan = nm.scan_once

    async def scan_with_fake(now=None, **_kw):
        return await real_scan(client, now=now)

    monkeypatch.setattr(nm, "scan_once", scan_with_fake)

    engine = ae.AlertEngine(news_scan=True)
    assert asyncio.run(engine._news_monitor_pass(NOW)) == 1
    # A second pass inside the throttle window does nothing.
    assert asyncio.run(engine._news_monitor_pass(NOW + timedelta(seconds=10))) == 0
    rows = [json.loads(line) for line in fires.read_text(encoding="utf-8").splitlines()]
    assert len(rows) == 1
    assert rows[0]["alert_id"] == "news:monitor"
    assert rows[0]["context"]["source"] == "news"


def test_alert_engine_without_news_scan_never_touches_awareness(store, monkeypatch):
    called = []

    async def boom(**kwargs):
        called.append(kwargs)
        raise AssertionError("news scan must be opt-in")

    monkeypatch.setattr(nm, "scan_once", boom)
    engine = ae.AlertEngine()
    assert asyncio.run(engine.tick()) == 0
    assert called == []


# ----------------------------------------------------------------- routes


@pytest.fixture()
def client(store, monkeypatch, tmp_path):
    monkeypatch.setattr(ae, "_alerts_path", lambda: tmp_path / "alerts.json")
    app = FastAPI()
    routes.register(app, deps=None)  # type: ignore[arg-type]
    return TestClient(app)


def test_monitor_routes_create_patch_delete(client):
    created = client.post("/api/news/monitors", json={"label": "Oil", "keywords": ["opec", "brent"]})
    assert created.status_code == 201
    item = created.json()["item"]
    assert item["keywords"] == ["opec", "brent"]

    patched = client.patch(f"/api/news/monitors/{item['id']}", json={"enabled": False, "color": "negative"})
    assert patched.status_code == 200
    assert patched.json()["item"]["enabled"] is False
    assert patched.json()["item"]["color"] == "negative"

    state = client.get("/api/news/monitors/state").json()
    assert state["watches"] == 0
    assert [m["id"] for m in state["monitors"]] == [item["id"]]

    assert client.delete(f"/api/news/monitors/{item['id']}").json() == {"deleted": True}
    assert client.patch(f"/api/news/monitors/{item['id']}", json={"label": "x"}).status_code == 404


def test_monitor_route_validation(client):
    assert client.post("/api/news/monitors", json={"label": "", "keywords": ["x"]}).status_code == 422
    assert client.post("/api/news/monitors", json={"label": "A", "keywords": []}).status_code == 422
    assert client.post(
        "/api/news/monitors", json={"label": "A", "keywords": ["x"], "color": "#ff0000"}
    ).status_code == 422
    assert client.post("/api/news/monitors", json={"label": "A", "keywords": ["  "]}).status_code == 422
    assert client.patch("/api/news/monitors/not-an-id", json={"label": "x"}).status_code == 422


def test_alert_settings_and_alert_list_routes(client):
    assert client.get("/api/news/alert-settings").json()["settings"]["max_age_hours"] == 1
    put = client.put("/api/news/alert-settings", json={"monitor_hits": False, "max_age_hours": 3})
    assert put.status_code == 200
    assert put.json()["settings"]["monitor_hits"] is False
    assert put.json()["settings"]["max_age_hours"] == 3
    assert client.put("/api/news/alert-settings", json={"max_age_hours": 99}).status_code == 422

    body = client.get("/api/news/alerts").json()
    assert body["items"] == []
    assert body["settings"]["monitor_hits"] is False


# ----------------------------------------------------------------- analysis cache key


def test_analysis_cache_key_changes_with_text():
    same = news_ai.analysis_cache_lang("EN", "Headline", "Summary")
    assert same == news_ai.analysis_cache_lang("en", "Headline", "Summary")
    assert same != news_ai.analysis_cache_lang("en", "Headline", "Edited summary")
    assert same != news_ai.analysis_cache_lang("en", "Other headline", "Summary")
    assert news_ai.analysis_cache_lang(None, "H", None).startswith("any#")



def test_volume_spike_stays_quiet_for_a_topic_that_is_always_busy() -> None:
    now = datetime(2026, 11, 29, 12, 0, tzinfo=timezone.utc)
    # Baseline: 3 stories an hour over the 23 hours before the last hour (per-hour baseline 3.0).
    rows = [{"topics": ["ecb"], "published_at": (now - timedelta(hours=1.5 + h)).isoformat()}
            for h in range(23) for _ in range(3)]
    # Window: 5 stories in the last hour. 5 meets the floor but is not more than 3 * 3.0.
    rows += [{"topics": ["ecb"], "published_at": (now - timedelta(hours=0.1 + i * 0.1)).isoformat()}
             for i in range(5)]
    assert nm.volume_spikes(rows, now=now) == []


# ----------------------------------------------------------------- truncated feed baseline


def test_baseline_covers_full_window_when_feed_is_complete():
    assert nm.baseline_hours_covered([], now=NOW, truncated=False) == 23.0


def test_baseline_of_a_truncated_page_stops_at_its_oldest_story():
    # Oldest returned story is 5h old: the 1h window leaves 4h of baseline actually covered.
    rows = [{"published_at": (NOW - timedelta(hours=5)).isoformat()}]
    assert nm.baseline_hours_covered(rows, now=NOW, truncated=True) == pytest.approx(4.0)


def test_baseline_of_a_truncated_page_inside_the_window_is_unknown():
    rows = [{"published_at": (NOW - timedelta(minutes=20)).isoformat()}]
    assert nm.baseline_hours_covered(rows, now=NOW, truncated=True) == 0.0
    assert nm.baseline_hours_covered([{"published_at": None}], now=NOW, truncated=True) == 0.0


def test_full_page_flood_does_not_raise_false_volume_spikes(store):
    # 200 energy stories all inside the last hour: a full page with no older history.
    # Without a known baseline this is not a spike; the old code read it as one.
    rows = [_story(f"x{i}", f"Oil item {i}", minutes_ago=1 + i % 50, topics=["energy"]) for i in range(200)]
    client = FakeAwareness(rows)
    result = asyncio.run(nm.scan_once(client, now=NOW))
    assert result["status"] == "ok"
    assert [a for a in result["new_alerts"] if a["kind"] == "volume"] == []


def test_alerts_route_reports_last_scan_time(client):
    body = client.get("/api/news/alerts").json()
    assert "last_scan_utc" in body
    assert body["last_scan_utc"] is None
