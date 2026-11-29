"""Background monitors: condition grammar, RSI evaluation, per-alert interval and the pane sync route.

No network: the OHLCV source is a fake adapter and the alert store lives in a temp directory.
"""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pandas as pd
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.engine.functions.misc import alrt as alrt_mod
from showme.engine.services import alert_dsl as dsl
from showme.engine.services import alert_engine as ae
from showme.engine.services.alert_engine import AlertEngine
from showme.server_routes import alerts_feed


@pytest.fixture()
def store(tmp_path, monkeypatch):
    alerts = tmp_path / "alerts.json"
    monkeypatch.setattr(ae, "_alerts_path", lambda: alerts)
    monkeypatch.setattr(ae, "_fires_log", lambda: tmp_path / "alert_fires.jsonl")
    monkeypatch.setattr(ae, "_state_path", lambda: tmp_path / "alert_state.json")
    monkeypatch.setattr(alrt_mod, "_store", lambda: alerts)
    return alerts


# ── grammar ─────────────────────────────────────────────────────────────

@pytest.mark.parametrize("text,kind", [
    ("AAPL.price > 200", "quote"),
    ("NEWS(AAPL).importance >= 70", "news"),
    ("BTC.RSI(1h) < 30", "rsi"),
    ("btc.rsi(15m, 21) >= 70", "rsi"),
])
def test_valid_conditions_parse_to_their_kind(text, kind):
    parsed, why = dsl.parse_condition(text)
    assert why is None
    assert parsed is not None and parsed.kind == kind


def test_rsi_defaults_and_describe():
    parsed, _ = dsl.parse_condition("btc.RSI(1h) < 30")
    assert parsed.symbol == "BTC"
    assert parsed.period == dsl.RSI_DEFAULT_PERIOD
    assert parsed.describe() == "RSI(1h,14) < 30"


@pytest.mark.parametrize("text,fragment", [
    ("", "empty"),
    ("BTC.RSI(4h) < 30", "unsupported timeframe"),
    ("BTC.RSI(1h, 1) < 30", "RSI period"),
    ("AAPL.colour > 3", "unknown field"),
    ("AAPL.vwap > 3", "unknown field"),
    ("BTC.MACD(1h) > 0", "use AAPL.price"),
])
def test_invalid_conditions_are_refused_with_a_reason(text, fragment):
    parsed, why = dsl.parse_condition(text)
    assert parsed is None
    assert fragment in why


@pytest.mark.parametrize("raw,ok", [(30, True), (60, True), (86400, True), (29, False), (86401, False), (30.5, False), ("60", False), (True, False)])
def test_interval_must_be_whole_seconds_inside_the_range(raw, ok):
    seconds, why = dsl.validate_interval(raw)
    assert (why is None) is ok
    if ok:
        assert seconds == raw


def test_alrt_function_accepts_the_indicator_grammar():
    assert alrt_mod._condition_is_parseable("BTC.RSI(1h) < 30")
    assert not alrt_mod._condition_is_parseable("BTC.RSI(7h) < 30")


# ── RSI ────────────────────────────────────────────────────────────────

def test_wilder_rsi_extremes_and_balance():
    assert dsl.rsi_wilder([1, 2, 3, 4, 5, 6], period=3) == pytest.approx(100.0)
    assert dsl.rsi_wilder([6, 5, 4, 3, 2, 1], period=3) == pytest.approx(0.0)
    # Hand-checked Wilder smoothing: seed gain/loss 0.5/0.5, then 0.375/0.625 -> RS 0.6 -> 37.5.
    assert dsl.rsi_wilder([10, 11, 10, 11, 10], period=2) == pytest.approx(37.5)


def test_wilder_rsi_needs_enough_closes():
    assert dsl.rsi_wilder([1, 2, 3], period=14) is None


# ── evaluation with a fake OHLCV source ─────────────────────────────────

class FakeBars:
    timeout_seconds = 5

    def __init__(self, closes=None, error: Exception | None = None):
        self.closes = closes
        self.error = error
        self.calls = []

    async def fetch(self, request):
        self.calls.append(request)
        if self.error is not None:
            raise self.error
        return pd.DataFrame({"close": self.closes}, index=pd.date_range("2026-11-01", periods=len(self.closes), freq="h", tz="UTC"))


def _engine(bars) -> AlertEngine:
    return AlertEngine(deps=SimpleNamespace(yfinance=bars, symbol_registry=None))


def test_rsi_condition_fires_only_when_the_threshold_is_met(store):
    rising = FakeBars(closes=[float(i) for i in range(1, 40)])
    ok, ctx = asyncio.run(_engine(rising).evaluate("BTC.RSI(1h) > 90"))
    assert ok is True
    assert ctx["value"] == pytest.approx(100.0)
    assert ctx["field"] == "RSI(1h,14)"
    assert ctx["as_of"] is not None
    assert rising.calls[0].interval == "1h"

    ok, ctx = asyncio.run(_engine(FakeBars(closes=[float(i) for i in range(1, 40)])).evaluate("BTC.RSI(1h) < 30"))
    assert ok is False
    assert "error" not in ctx


def test_rsi_fetch_failure_is_an_error_not_a_value(store):
    bars = FakeBars(error=ConnectionError("upstream down"))
    ok, ctx = asyncio.run(_engine(bars).evaluate("BTC.RSI(1h) < 30"))
    assert ok is False
    assert ctx == {"error": "bars unavailable: ConnectionError"}


def test_rsi_with_too_few_bars_reports_no_value(store):
    ok, ctx = asyncio.run(_engine(FakeBars(closes=[1.0, 2.0])).evaluate("BTC.RSI(1h) < 30"))
    assert ok is False
    assert ctx["error"] == "not enough bars for RSI"


def test_rsi_without_an_ohlcv_source_is_honest(store):
    ok, ctx = asyncio.run(AlertEngine(deps=SimpleNamespace(yfinance=None)).evaluate("BTC.RSI(1h) < 30"))
    assert ok is False
    assert ctx == {"error": "no OHLCV source configured"}


# ── per-alert interval ─────────────────────────────────────────────────

def test_monitor_with_an_interval_is_checked_once_per_interval(store):
    store.write_text(json.dumps([{
        "id": "m1", "condition": "BTC.RSI(1h) > 90", "actions": ["notify"],
        "cooldown_seconds": 300, "enabled": True, "interval_seconds": 3600, "source": "pane",
    }]))
    bars = FakeBars(closes=[float(i) for i in range(1, 40)])
    engine = _engine(bars)
    first = asyncio.run(engine.tick())
    second = asyncio.run(engine.tick())
    assert first == 1
    assert second == 0
    assert len(bars.calls) == 1


def test_alert_without_an_interval_is_still_checked_every_pass(store):
    store.write_text(json.dumps([{
        "id": "legacy", "condition": "BTC.RSI(1h) > 90", "actions": ["notify"],
        "cooldown_seconds": 300, "enabled": True,
    }]))
    bars = FakeBars(closes=[float(i) for i in range(1, 40)])
    engine = _engine(bars)
    asyncio.run(engine.tick())
    asyncio.run(engine.tick())
    assert len(bars.calls) == 2


# ── pane sync route ─────────────────────────────────────────────────────

@pytest.fixture()
def client(store):
    app = FastAPI()
    alerts_feed.register(app, None)
    return TestClient(app)


def _rule(rid, condition="AAPL.price > 200", **extra):
    return {"id": rid, "condition": condition, "interval_seconds": 60, "cooldown_seconds": 300, "active": True, **extra}


def test_sync_stores_pane_rules_and_refuses_bad_ones(client, store):
    body = client.put("/api/alerts/monitors", json={"rules": [
        _rule("a-1"),
        _rule("a-2", "BTC.RSI(1h) < 30", interval_seconds=10),
        _rule("a-3", "NEWS(AAPL).importance >= 70"),
        _rule("a-3", "AAPL.price < 100"),
        _rule("bad id!", "AAPL.price > 1"),
    ]}).json()
    assert body["synced"] == 2
    reasons = {r["id"]: r["reason"] for r in body["rejected"]}
    assert "at least 30 seconds" in reasons["a-2"]
    assert reasons["a-3"] == "duplicate id"
    assert "id must be" in reasons["bad id!"]
    stored = json.loads(store.read_text())
    assert sorted(r["id"] for r in stored) == ["a-1", "a-3"]
    assert all(r["source"] == "pane" for r in stored)


def test_sync_keeps_last_fired_and_leaves_alrt_rules_alone(client, store):
    store.write_text(json.dumps([
        {"id": "u-1", "condition": "AAPL.price > 1", "actions": ["notify"], "cooldown_seconds": 300,
         "enabled": True, "last_fired": None, "source": "alrt"},
        {"id": "a-1", "condition": "AAPL.price > 200", "actions": ["notify"], "cooldown_seconds": 300,
         "enabled": True, "last_fired": "2026-11-28T09:00:00+00:00", "source": "pane", "interval_seconds": 60},
    ]))
    client.put("/api/alerts/monitors", json={"rules": [_rule("a-1")]})
    stored = {r["id"]: r for r in json.loads(store.read_text())}
    assert stored["a-1"]["last_fired"] == "2026-11-28T09:00:00+00:00"
    assert "u-1" in stored and stored["u-1"]["source"] == "alrt"


def test_sync_with_no_rules_removes_only_pane_rules(client, store):
    store.write_text(json.dumps([
        {"id": "u-1", "condition": "AAPL.price > 1", "actions": ["notify"], "cooldown_seconds": 300,
         "enabled": True, "source": "alrt"},
        {"id": "a-1", "condition": "AAPL.price > 200", "actions": ["notify"], "cooldown_seconds": 300,
         "enabled": True, "source": "pane", "interval_seconds": 60},
    ]))
    body = client.put("/api/alerts/monitors", json={"rules": []}).json()
    assert body["synced"] == 0
    assert [r["id"] for r in json.loads(store.read_text())] == ["u-1"]


def test_sync_refuses_to_overwrite_an_unreadable_store(client, store):
    store.write_text("{not json")
    response = client.put("/api/alerts/monitors", json={"rules": [_rule("a-1")]})
    assert response.status_code == 409
    assert store.read_text() == "{not json"


def test_sync_rejects_a_non_list_body(client):
    assert client.put("/api/alerts/monitors", json={"rules": "x"}).status_code == 400


def test_sync_reports_the_evaluator_honestly(client):
    body = client.put("/api/alerts/monitors", json={"rules": [_rule("a-1")]}).json()
    assert body["armed"] is False  # no background engine runs under test
    assert body["evaluator"]["running"] is False
