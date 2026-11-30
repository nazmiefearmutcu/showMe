"""Saved scan watches, background re-runs, optional alert channels and quote as-of.

No network: bars come from a scripted loader patched onto ``bars_loader``, the
watch store and the fire log are redirected into ``tmp_path``, and the webhook
transport is a fake ``urlopen``.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pandas as pd
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.engine.core.quote import Quote
from showme.engine.services import alert_engine as ae
from showme.engine.services import scan_watches as sw
from showme.strategies import bars_loader

CLOSES = {"UP": [10.0, 10.0, 20.0, 30.0], "DOWN": [30.0, 20.0, 10.0, 5.0], "BUMP": [10.0, 10.0, 20.0, 30.0]}
NOW = datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc)


def _frame(closes):
    idx = pd.date_range("2026-01-01", periods=len(closes), freq="D", tz="UTC", name="time")
    return pd.DataFrame({"open": closes, "high": closes, "low": closes, "close": closes,
                         "volume": [1.0] * len(closes)}, index=idx)


@pytest.fixture()
def store(tmp_path, monkeypatch):
    path = tmp_path / "scan_watches.json"
    monkeypatch.setattr(sw, "_path", lambda: path)
    return path


@pytest.fixture()
def fires(tmp_path, monkeypatch):
    path = tmp_path / "alert_fires.jsonl"
    monkeypatch.setattr(ae, "_fires_log", lambda: path)
    monkeypatch.setattr(ae, "_alerts_path", lambda: tmp_path / "alerts.json")
    monkeypatch.setattr(ae, "_state_path", lambda: tmp_path / "alert_state.json")
    return path


@pytest.fixture()
def bars(monkeypatch):
    state = {"fail": set(), "unavailable": False}

    async def fake_load(symbol, interval, limit=500):
        if symbol in state["fail"]:
            raise RuntimeError("provider exploded")
        if state["unavailable"]:
            return bars_loader.OhlcvLoad(None, symbol, interval, "yahoo", "t", "yahoo returned 0 bars")
        closes = CLOSES.get(symbol, [1.0, 1.0, 1.0, 1.0])
        return bars_loader.OhlcvLoad(_frame(closes), symbol, interval, "yahoo", "2026-11-30T00:00:00+00:00")

    monkeypatch.setattr(bars_loader, "load_ohlcv", fake_load)
    return state


def _payload(**extra):
    body = {
        "name": "Rising",
        "symbols": ["UP", "DOWN"],
        "interval": "1d",
        "indicators": [{"alias": "fast", "id": "sma", "params": {"period": 2}}],
        "rules": [{"kind": "greater_than", "left": "fast", "right": "literal:20"}],
        "logic": "all",
        "interval_minutes": 60,
    }
    body.update(extra)
    return body


# ── validation and storage ────────────────────────────────────────────────


def test_create_list_and_delete_round_trip(store):
    row = sw.create_watch(_payload(), now=NOW)
    assert row["id"].startswith("scanw-") and row["enabled"] is True
    assert row["symbols"] == ["UP", "DOWN"]
    assert row["next_run_at"] is None  # never ran yet
    assert [r["id"] for r in sw.list_watches()] == [row["id"]]
    assert sw.delete_watch(row["id"]) is True
    assert sw.list_watches() == []
    assert sw.delete_watch(row["id"]) is False


@pytest.mark.parametrize(
    "override, message",
    [
        ({"interval": "5m"}, "interval must be one of"),
        ({"logic": "some"}, "logic must be all or any"),
        ({"indicators": [{"alias": "x", "id": "not_an_indicator", "params": {}}]}, "unknown indicator"),
        ({"rules": []}, "pass 1 to 12 rules"),
        ({"symbols": [], "universe": "NOPE:UNIVERSE"}, "unknown universe"),
        ({"symbols": ["S%d" % i for i in range(41)]}, "at most 40"),
        ({"interval_minutes": True}, "whole number of minutes"),
    ],
)
def test_refuses_invalid_watches(store, override, message):
    with pytest.raises(sw.ScanWatchError, match=message):
        sw.create_watch(_payload(**override), now=NOW)
    assert not store.exists()


def test_interval_is_clamped_to_the_allowed_range(store):
    low = sw.create_watch(_payload(interval_minutes=1), now=NOW)
    high = sw.create_watch(_payload(interval_minutes=10_000), now=NOW)
    assert low["interval_minutes"] == sw.MIN_INTERVAL_MINUTES
    assert high["interval_minutes"] == sw.MAX_INTERVAL_MINUTES


def test_unreadable_store_refuses_a_write_instead_of_overwriting(store):
    store.write_text("{not json", encoding="utf-8")
    with pytest.raises(sw.ScanWatchError, match="unreadable"):
        sw.create_watch(_payload(), now=NOW)
    assert store.read_text(encoding="utf-8") == "{not json"


def test_watch_count_is_capped(store):
    for _ in range(sw.MAX_WATCHES):
        sw.create_watch(_payload(), now=NOW)
    with pytest.raises(sw.ScanWatchError, match="at most"):
        sw.create_watch(_payload(), now=NOW)


def test_due_follows_each_watch_interval(store):
    row = sw.create_watch(_payload(interval_minutes=60), now=NOW)
    assert [r["id"] for r in sw.due_watches(NOW)] == [row["id"]]
    sw._update(row["id"], {"last_run_at": NOW.isoformat()})
    assert sw.due_watches(NOW + timedelta(minutes=59)) == []
    assert [r["id"] for r in sw.due_watches(NOW + timedelta(minutes=60))] == [row["id"]]
    sw.set_enabled(row["id"], False)
    assert sw.due_watches(NOW + timedelta(days=2)) == []


# ── runs and fire edges ───────────────────────────────────────────────────


def _run(watch, now, bars_state=None):
    return asyncio.run(sw.run_watch(watch, now=now))


def test_first_run_is_a_baseline_then_only_new_matches_fire(store, bars):
    row = sw.create_watch(_payload(symbols=["UP", "DOWN"]), now=NOW)
    env = _run(row, NOW)
    assert [m["symbol"] for m in env["matches"]] == ["UP"]
    assert sw.fire_events(row, env, NOW) == []  # baseline: stored, not logged
    stored = sw.list_watches()[0]
    assert stored["matched"] == ["UP"] and stored["baseline_done"] is True

    # DOWN turns into a match on the next run; UP stays matched and is not repeated.
    CLOSES["DOWN"] = [10.0, 10.0, 20.0, 30.0]
    try:
        later = NOW + timedelta(hours=2)
        env2 = _run(sw.list_watches()[0], later)
        events = sw.fire_events(sw.list_watches()[0], env2, later)
    finally:
        CLOSES["DOWN"] = [30.0, 20.0, 10.0, 5.0]
    assert len(events) == 1
    event = events[0]
    assert event["alert_id"].startswith("scan:scanw-")
    assert [m["symbol"] for m in event["context"]["new_matches"]] == ["DOWN"]
    assert event["context"]["rules"] == ["fast > 20"]
    assert sorted(sw.list_watches()[0]["matched"]) == ["DOWN", "UP"]


def test_a_failed_first_run_does_not_turn_the_next_run_into_a_flood(store, bars):
    row = sw.create_watch(_payload(symbols=["UP"]), now=NOW)
    bars["fail"] = {"UP"}
    env = _run(row, NOW)  # every symbol failed: provider_unavailable
    assert env["status"] == "provider_unavailable"
    assert sw.fire_events(row, env, NOW) == []
    bars["fail"] = set()
    env2 = _run(sw.list_watches()[0], NOW + timedelta(hours=2))
    assert sw.fire_events(sw.list_watches()[0], env2, NOW + timedelta(hours=2)) == []  # still baseline


def test_provider_unavailable_keeps_previous_matches_and_fires_nothing(store, bars):
    row = sw.create_watch(_payload(symbols=["UP"]), now=NOW)
    sw.fire_events(row, _run(row, NOW), NOW)
    assert sw.list_watches()[0]["matched"] == ["UP"]
    bars["unavailable"] = True
    later = NOW + timedelta(hours=2)
    env = _run(sw.list_watches()[0], later)
    assert env["status"] == "provider_unavailable"
    assert sw.fire_events(sw.list_watches()[0], env, later) == []
    stored = sw.list_watches()[0]
    assert stored["matched"] == ["UP"]  # kept, not cleared by missing data
    assert stored["last_error"]


def test_failed_run_waits_for_its_interval_before_retrying(store):
    row = sw.create_watch(_payload(interval_minutes=30), now=NOW)
    sw.record_failure(row["id"], NOW, "RuntimeError: boom")
    stored = sw.list_watches()[0]
    assert stored["last_error"] == "RuntimeError: boom"
    assert sw.due_watches(NOW + timedelta(minutes=10)) == []
    assert [r["id"] for r in sw.due_watches(NOW + timedelta(minutes=30))] == [row["id"]]


def test_engine_pass_logs_a_new_match_to_the_fire_history(store, bars, fires):
    row = sw.create_watch(_payload(symbols=["UP"], interval_minutes=5), now=NOW)
    engine = ae.AlertEngine()
    asyncio.run(engine._scan_watch_pass(NOW))  # baseline pass
    assert not fires.exists()
    CLOSES["DOWN"] = [10.0, 10.0, 20.0, 30.0]
    bars["fail"] = set()
    stored_rows = sw._read_strict()
    stored_rows[0]["symbols"] = ["UP", "DOWN"]
    sw._write(stored_rows)
    try:
        count = asyncio.run(engine._scan_watch_pass(NOW + timedelta(minutes=6)))
    finally:
        CLOSES["DOWN"] = [30.0, 20.0, 10.0, 5.0]
    assert count == 1
    rows = [json.loads(line) for line in fires.read_text(encoding="utf-8").splitlines()]
    assert rows[-1]["alert_id"] == f"scan:{row['id']}"
    assert rows[-1]["context"]["source"] == "scan_watch"


# ── HTTP routes ───────────────────────────────────────────────────────────


@pytest.fixture()
def client(store, monkeypatch):
    from showme.server_routes import scanner

    app = FastAPI()
    scanner.register(app, SimpleNamespace(boot_state={}))
    return TestClient(app)


def test_routes_create_toggle_and_delete(client):
    created = client.post("/api/scanner/watches", json=_payload())
    assert created.status_code == 200, created.text
    watch_id = created.json()["watch"]["id"]
    listed = client.get("/api/scanner/watches").json()
    assert listed["count"] == 1 and listed["evaluator_running"] is False
    assert listed["limits"]["max_symbols"] == 40
    off = client.post(f"/api/scanner/watches/{watch_id}/enabled", json={"enabled": False})
    assert off.status_code == 200 and off.json()["watch"]["enabled"] is False
    assert client.post(f"/api/scanner/watches/{watch_id}/enabled", json={"enabled": "yes"}).status_code == 400
    assert client.delete(f"/api/scanner/watches/{watch_id}").status_code == 200
    assert client.delete(f"/api/scanner/watches/{watch_id}").status_code == 404


def test_route_refuses_bad_input_with_a_reason(client):
    res = client.post("/api/scanner/watches", json=_payload(interval="1w"))
    assert res.status_code == 400
    assert "interval" in res.json()["detail"]


# ── universes from ICX ─────────────────────────────────────────────────────


def test_icx_presets_are_listed_and_labelled(monkeypatch):
    from showme import scanner

    listed = {u["key"]: u for u in scanner.list_universes()}
    assert "ICX:DJIA" in listed
    assert listed["ICX:DJIA"]["size"] == 30 and listed["ICX:DJIA"]["coverage"] == "full"
    assert listed["ICX:NDX"]["coverage"] == "partial"
    assert listed["ICX:DJIA"]["asset_class"] == "EQUITY"
    assert len(scanner.resolve_universe("ICX:DJIA")) == 30
    assert scanner.resolve_universe("NOPE") is None
    # Every preset must fit the universe cap (520), or a watch on it could never be saved.
    assert all(row["size"] <= 520 for row in listed.values())


# ── alert channels and quote as-of ─────────────────────────────────────────


def test_webhook_is_configured_only_for_http_urls(monkeypatch):
    monkeypatch.delenv("ALERT_WEBHOOK_URL", raising=False)
    assert ae.webhook_url() is None
    monkeypatch.setenv("ALERT_WEBHOOK_URL", "file:///etc/passwd")
    assert ae.webhook_url() is None
    monkeypatch.setenv("ALERT_WEBHOOK_URL", "https://hooks.example.test/alerts")
    assert ae.webhook_url() == "https://hooks.example.test/alerts"


def test_webhook_notifier_posts_json_and_reports_the_status(monkeypatch):
    sent = {}

    class _Resp:
        status = 204

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def fake_urlopen(req, timeout):
        sent["url"] = req.full_url
        sent["body"] = json.loads(req.data.decode("utf-8"))
        sent["timeout"] = timeout
        return _Resp()

    monkeypatch.setenv("ALERT_WEBHOOK_URL", "https://hooks.example.test/alerts")
    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    assert ae.webhook_notifier({"alert_id": "a1", "condition": "AAPL.price > 1"}) is True
    assert sent["body"]["alert_id"] == "a1" and sent["timeout"] == ae._WEBHOOK_TIMEOUT_S


def test_webhook_failure_is_reported_not_raised(monkeypatch):
    def broken(req, timeout):
        raise OSError("connection refused")

    monkeypatch.setenv("ALERT_WEBHOOK_URL", "https://hooks.example.test/alerts")
    monkeypatch.setattr("urllib.request.urlopen", broken)
    assert ae.webhook_notifier({"alert_id": "a1"}) is False


def test_channel_status_names_what_is_missing(monkeypatch):
    for name in ("ALERT_WEBHOOK_URL", "ALERT_EMAIL_TO", "SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD"):
        monkeypatch.delenv(name, raising=False)
    rows = {c["id"]: c for c in ae.notification_channels()}
    assert rows["history"]["configured"] is True
    assert rows["email"]["configured"] is False and "SMTP_HOST" in rows["email"]["note"]
    assert rows["webhook"]["configured"] is False and "ALERT_WEBHOOK_URL" in rows["webhook"]["note"]


def test_attach_configured_notifiers_adds_only_configured_channels(monkeypatch):
    for name in ("ALERT_WEBHOOK_URL", "ALERT_EMAIL_TO", "SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("ALERT_WEBHOOK_URL", "https://hooks.example.test/alerts")
    engine = ae.AlertEngine()
    assert ae.attach_configured_notifiers(engine) == ["webhook"]
    assert engine.notifiers == [ae.webhook_notifier]


def test_quote_comparison_carries_the_quote_time(monkeypatch):
    stamp = datetime(2026, 11, 30, 14, 30, tzinfo=timezone.utc)
    quote = Quote(symbol="AAPL", timestamp=stamp, last=201.5, timestamp_source="upstream_market_time")
    ok, ctx = ae.AlertEngine._compare_quote_field("AAPL", "price", ">", 200.0, quote)
    assert ok is True
    assert ctx["as_of"] == stamp.isoformat()
    assert ctx["as_of_source"] == "upstream_market_time"


def test_engine_status_reports_the_last_completed_pass(tmp_path, monkeypatch, store, fires):
    ae._ACTIVE = None
    engine = ae.AlertEngine()
    assert engine.is_running() is False
    assert ae.engine_status()["last_tick_at"] is None
    asyncio.run(engine.tick())
    assert engine._last_tick_at is not None
    monkeypatch.setattr(engine, "is_running", lambda: True)
    monkeypatch.setattr(ae, "_ACTIVE", engine)
    assert ae.engine_status()["last_tick_at"] == engine._last_tick_at


def test_alrt_list_reports_channels_and_the_last_pass(store, fires, monkeypatch):
    from showme.engine.functions.misc.alrt import ALRTFunction

    monkeypatch.delenv("ALERT_WEBHOOK_URL", raising=False)
    res = asyncio.run(ALRTFunction().execute(action="list"))
    assert res.data["evaluator_status"] in ("running", "not_running")
    channels = {c["id"]: c for c in res.data["notification_channels"]}
    assert channels["history"]["configured"] is True
    assert channels["webhook"]["configured"] is False
    assert "last_tick_at" in res.data


def test_tick_returns_while_a_slow_scan_watch_is_still_running(store, fires, monkeypatch):
    engine = ae.AlertEngine()
    started: dict[str, bool] = {}

    async def slow_pass(now):
        started["ran"] = True
        await asyncio.sleep(30)
        return 0

    monkeypatch.setattr(engine, "_scan_watch_pass", slow_pass)

    async def go():
        # The 30 s scan must not hold the tick: price and news checks keep their cadence.
        await asyncio.wait_for(engine.tick(), timeout=5)
        assert engine._scan_task is not None and not engine._scan_task.done()
        await asyncio.sleep(0)
        await engine.stop()
        assert engine._scan_task is None

    asyncio.run(go())
    assert started.get("ran") is True
