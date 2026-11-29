"""Alert fire feed: the fire log, the summary the health probe reads and the
/api/alerts/fires route the notification centre polls. Everything is local
and the fire log is isolated under a temporary SHOWME_HOME."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from showme.engine.services import alert_engine as ae


@pytest.fixture
def home(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    return tmp_path


def _write_fires(rows):
    path = ae._fires_log()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")


def _event(ts: datetime, cond: str) -> dict:
    return {"ts": ts.isoformat(), "alert_id": cond, "condition": cond, "actions": [], "context": {}}


def test_summary_is_zero_without_any_store(home):
    assert ae.alert_summary() == {"active": 0, "fired_today": 0}


def test_summary_counts_active_rules_and_todays_fires(home):
    now = datetime.now(timezone.utc)
    ae._alerts_path().parent.mkdir(parents=True, exist_ok=True)
    ae._alerts_path().write_text(
        json.dumps([{"id": "a", "active": True}, {"id": "b", "active": False}]), encoding="utf-8"
    )
    _write_fires([_event(now - timedelta(days=2), "old"), _event(now, "today")])
    assert ae.alert_summary() == {"active": 1, "fired_today": 1}


def test_fires_since_returns_only_newer_events_oldest_first(home):
    base = datetime(2026, 1, 1, tzinfo=timezone.utc)
    events = [_event(base + timedelta(minutes=i), f"c{i}") for i in range(4)]
    _write_fires(events)
    cursor = events[1]["ts"]
    got = ae.fires_since(cursor, limit=50)
    assert [g["condition"] for g in got] == ["c2", "c3"]


def test_fires_since_without_cursor_returns_newest_limit(home):
    base = datetime(2026, 1, 1, tzinfo=timezone.utc)
    _write_fires([_event(base + timedelta(minutes=i), f"c{i}") for i in range(5)])
    got = ae.fires_since(None, limit=2)
    assert [g["condition"] for g in got] == ["c3", "c4"]


def test_unparsable_cursor_is_ignored_not_fatal(home):
    base = datetime(2026, 1, 1, tzinfo=timezone.utc)
    _write_fires([_event(base, "only")])
    assert [g["condition"] for g in ae.fires_since("not-a-date", limit=10)] == ["only"]


def test_route_returns_fires_and_evaluator_state(home, monkeypatch):
    from showme.server import build_app

    base = datetime(2026, 1, 1, tzinfo=timezone.utc)
    _write_fires([_event(base, "first"), _event(base + timedelta(hours=1), "second")])
    client = TestClient(build_app(engine_root=None))
    body = client.get("/api/alerts/fires", params={"since": base.isoformat()}).json()
    assert [f["condition"] for f in body["fires"]] == ["second"]
    assert body["evaluator"]["running"] is False
    assert "source" in body
