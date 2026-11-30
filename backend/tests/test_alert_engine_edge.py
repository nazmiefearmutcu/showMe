"""AlertEngine: edge trigger, cooldown, history and test-fire.

Network is never touched: ``evaluate`` is replaced by a scripted fake and all
runtime files are redirected into ``tmp_path``.
"""
from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone

import pytest

from showme.engine.services import alert_engine as ae
from showme.engine.services.alert_engine import AlertEngine, edge_should_fire, read_fire_history


@pytest.fixture()
def paths(tmp_path, monkeypatch):
    alerts = tmp_path / "alerts.json"
    fires = tmp_path / "alert_fires.jsonl"
    state = tmp_path / "alert_state.json"
    monkeypatch.setattr(ae, "_alerts_path", lambda: alerts)
    monkeypatch.setattr(ae, "_fires_log", lambda: fires)
    monkeypatch.setattr(ae, "_state_path", lambda: state)
    return {"alerts": alerts, "fires": fires, "state": state}


def _script(monkeypatch, sequences: dict[str, list[bool]]):
    """Each condition consumes its own scripted truth values, one per pass."""
    calls: dict[str, int] = {}

    async def fake_evaluate(self, condition, prev_value=None):
        i = calls.get(condition, 0)
        calls[condition] = i + 1
        seq = sequences[condition]
        ok = seq[min(i, len(seq) - 1)]
        return ok, {"value": 1.0, "condition": condition}

    monkeypatch.setattr(AlertEngine, "evaluate", fake_evaluate)
    return calls


def _write_alerts(paths, alerts):
    paths["alerts"].write_text(json.dumps(alerts), encoding="utf-8")


def _alert(aid="a1", condition="AAPL.price > 10", cooldown=0, **extra):
    row = {"id": aid, "condition": condition, "actions": ["notify"], "cooldown_seconds": cooldown}
    row.update(extra)
    return row


@pytest.mark.parametrize(
    "prev, now, expected",
    [(False, True, True), (True, True, False), (True, False, False), (False, False, False)],
)
def test_edge_truth_table(prev, now, expected):
    assert edge_should_fire(prev, now) is expected


def test_fires_once_on_crossing_not_while_above(paths, monkeypatch):
    _script(monkeypatch, {"AAPL.price > 10": [False, True, True, True]})
    _write_alerts(paths, [_alert()])
    engine = AlertEngine(notifiers=[])
    fired = [asyncio.run(engine.tick()) for _ in range(4)]
    assert fired == [0, 1, 0, 0]


def test_rearms_after_condition_goes_false_again(paths, monkeypatch):
    _script(monkeypatch, {"c": [True, False, True]})
    _write_alerts(paths, [_alert(condition="c")])
    engine = AlertEngine(notifiers=[])
    fired = [asyncio.run(engine.tick()) for _ in range(3)]
    # first pass is a crossing from the unknown (False) state; second pass resets;
    # third pass is a new crossing.
    assert fired == [1, 0, 1]


def test_cooldown_suppresses_fire_but_state_still_tracks_truth(paths, monkeypatch):
    _script(monkeypatch, {"c": [False, True, False, True]})
    recent = (datetime.now(timezone.utc) - timedelta(seconds=10)).isoformat()
    _write_alerts(paths, [_alert(condition="c", cooldown=3600, last_fired=recent)])
    engine = AlertEngine(notifiers=[])
    fired = [asyncio.run(engine.tick()) for _ in range(4)]
    assert fired == [0, 0, 0, 0]
    # edge memory was updated even though the cooldown blocked the fire
    assert json.loads(paths["state"].read_text())["a1"]["last_ok"] is True


def test_disabled_alert_is_not_evaluated(paths, monkeypatch):
    calls = _script(monkeypatch, {"c": [True]})
    _write_alerts(paths, [_alert(condition="c", enabled=False)])
    assert asyncio.run(AlertEngine(notifiers=[]).tick()) == 0
    assert "c" not in calls


def test_fire_writes_history_and_notifies(paths, monkeypatch):
    _script(monkeypatch, {"c": [True]})
    _write_alerts(paths, [_alert(condition="c")])
    seen = []
    engine = AlertEngine(notifiers=[lambda ev: seen.append(ev)])
    assert asyncio.run(engine.tick()) == 1
    rows = read_fire_history(10)
    assert len(rows) == 1 and rows[0]["alert_id"] == "a1"
    assert seen and seen[0]["alert_id"] == "a1"
    stored = json.loads(paths["alerts"].read_text())
    assert stored[0]["last_fired"]


def test_test_fire_dispatches_without_touching_real_state(paths):
    alert = _alert(condition="c")
    _write_alerts(paths, [alert])
    seen = []
    engine = AlertEngine(notifiers=[lambda ev: seen.append(ev), lambda ev: False])
    result = asyncio.run(engine.test_fire(alert))
    assert result["delivered"] == 1
    assert result["notifiers"] == 2
    assert seen[0]["test"] is True
    assert read_fire_history(5)[0]["test"] is True
    stored = json.loads(paths["alerts"].read_text())
    assert not stored[0].get("last_fired")
    assert not paths["state"].exists()


def test_read_fire_history_newest_first_and_skips_garbage(paths):
    paths["fires"].write_text(
        '{"n": 1}\nnot json\n{"n": 2}\n[1,2]\n{"n": 3}\n', encoding="utf-8"
    )
    assert [r["n"] for r in read_fire_history(10)] == [3, 2, 1]
    assert [r["n"] for r in read_fire_history(2)] == [3, 2]


def test_read_fire_history_missing_file_is_empty(paths):
    assert read_fire_history(10) == []


def test_resolve_instrument_without_registry_detects_crypto():
    from types import SimpleNamespace

    engine = AlertEngine(deps=SimpleNamespace(symbol_registry=None))
    inst, err = asyncio.run(engine._resolve_instrument("btcusdt"))
    assert err is None
    assert inst.symbol == "BTCUSDT"
    assert inst.asset_class.value == "CRYPTO"
    inst2, _ = asyncio.run(engine._resolve_instrument("aapl"))
    assert inst2.asset_class.value == "EQUITY"


def test_resolve_instrument_without_deps_reports_error():
    inst, err = asyncio.run(AlertEngine(deps=None)._resolve_instrument("AAPL"))
    assert inst is None and err == {"error": "no deps"}


def test_crossing_inside_cooldown_fires_once_cooldown_passes(paths, monkeypatch):
    _script(monkeypatch, {"c": [True, True, True]})
    recent = (datetime.now(timezone.utc) - timedelta(seconds=10)).isoformat()
    _write_alerts(paths, [_alert(condition="c", cooldown=3600, last_fired=recent)])
    engine = AlertEngine(notifiers=[])
    # crossing happens during the cooldown: nothing fires, but the crossing is pending
    assert asyncio.run(engine.tick()) == 0
    assert json.loads(paths["state"].read_text())["a1"]["pending"] is True
    # cooldown passes (last_fired moved back) while the condition still holds: fires once
    stored = json.loads(paths["alerts"].read_text())
    stored[0]["last_fired"] = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
    paths["alerts"].write_text(json.dumps(stored), encoding="utf-8")
    assert asyncio.run(engine.tick()) == 1
    assert asyncio.run(engine.tick()) == 0


def test_pending_crossing_is_dropped_if_condition_falls_back(paths, monkeypatch):
    _script(monkeypatch, {"c": [True, False]})
    recent = (datetime.now(timezone.utc) - timedelta(seconds=10)).isoformat()
    _write_alerts(paths, [_alert(condition="c", cooldown=3600, last_fired=recent)])
    engine = AlertEngine(notifiers=[])
    assert asyncio.run(engine.tick()) == 0
    assert json.loads(paths["state"].read_text())["a1"]["pending"] is True
    assert asyncio.run(engine.tick()) == 0
    assert json.loads(paths["state"].read_text())["a1"]["pending"] is False


def test_provider_error_does_not_rearm_edge(paths, monkeypatch):
    seq = [(True, {"value": 1.0}), (False, {"error": "no quote"}), (True, {"value": 1.0})]
    calls = {"i": 0}

    async def fake_evaluate(self, condition, prev_value=None):
        i = calls["i"]
        calls["i"] = i + 1
        return seq[min(i, len(seq) - 1)]

    monkeypatch.setattr(AlertEngine, "evaluate", fake_evaluate)
    _write_alerts(paths, [_alert(condition="c")])
    engine = AlertEngine(notifiers=[])
    fired = [asyncio.run(engine.tick()) for _ in range(3)]
    # the outage pass is neither a fire nor a re-arm: the alert stays armed as "above"
    assert fired == [1, 0, 0]


# --- Indicator-crossing grammar, _compare cross ops, and cooldown mapping ----

from showme.engine.services.alert_engine import (  # noqa: E402
    _compare,
    parse_indicator_condition,
)


@pytest.mark.parametrize(
    "text, expected",
    [
        ("AAPL.rsi14 cross_above 30", ("AAPL", "rsi", 14, "cross_above", 30.0)),
        ("aapl.ema20 cross_below 150.5", ("AAPL", "ema", 20, "cross_below", 150.5)),
        ("MSFT.rsi14 > 70", ("MSFT", "rsi", 14, ">", 70.0)),
        ("AAPL.macd cross_below 0", ("AAPL", "macd", None, "cross_below", 0.0)),
    ],
)
def test_indicator_grammar_parses(text, expected):
    assert parse_indicator_condition(text) == expected


@pytest.mark.parametrize(
    "text",
    ["AAPL.price > 200", "AAPL.rsi14 sideways 30", "AAPL.bogus14 > 3", "NEWS(AAPL).importance >= 70"],
)
def test_non_indicator_text_is_not_an_indicator_condition(text):
    assert parse_indicator_condition(text) is None


@pytest.mark.parametrize(
    "value, op, threshold, prev, expected",
    [
        (31.0, "cross_above", 30.0, 29.0, True),    # moved through upward
        (31.0, "cross_above", 30.0, 31.0, False),   # already above: no new crossing
        (29.0, "cross_above", 30.0, 29.0, False),
        (29.0, "cross_below", 30.0, 31.0, True),
        (29.0, "cross_below", 30.0, None, False),   # no previous bar: not provable
        (31.0, "cross_above", 30.0, None, False),
        (31.0, ">", 30.0, None, True),              # plain comparisons ignore prev
    ],
)
def test_compare_handles_crossings(value, op, threshold, prev, expected):
    assert _compare(value, op, threshold, prev=prev) is expected


def _bars(closes):
    import pandas as pd

    idx = pd.date_range("2026-01-01", periods=len(closes), freq="D", tz="UTC")
    return pd.DataFrame(
        {"open": closes, "high": closes, "low": closes, "close": closes, "volume": [1.0] * len(closes)},
        index=idx,
    )


def _fake_bars(monkeypatch, closes):
    from showme.strategies import bars_loader

    async def fake_load(symbol, interval, limit=500):
        return bars_loader.OhlcvLoad(_bars(closes), symbol, interval, "yahoo", "2026-11-30T00:00:00+00:00")

    monkeypatch.setattr(bars_loader, "load_ohlcv", fake_load)


def test_indicator_crossing_evaluates_on_bars_and_fires_once(paths, monkeypatch):
    # SMA(2) of closes: [nan, 10, 15, 25]. Crossing 20 upward happens on the last bar.
    _fake_bars(monkeypatch, [10.0, 10.0, 20.0, 30.0])
    _write_alerts(paths, [_alert(aid="x1", condition="AAPL.sma2 cross_above 20")])
    engine = AlertEngine(notifiers=[])
    ok, ctx = asyncio.run(engine.evaluate("AAPL.sma2 cross_above 20"))
    assert ok is True
    assert ctx["value"] == pytest.approx(25.0)
    assert ctx["prev_value"] == pytest.approx(15.0)
    assert ctx["source"] == "yahoo" and ctx["interval"] == "1d"
    # Edge trigger through tick(): one fire, not one per pass while still above.
    fired = [asyncio.run(engine.tick()) for _ in range(3)]
    assert fired == [1, 0, 0]


def test_indicator_without_bars_reports_error_not_a_value(paths, monkeypatch):
    from showme.strategies import bars_loader

    async def no_bars(symbol, interval, limit=500):
        return bars_loader.OhlcvLoad(None, symbol, interval, "yahoo", "t", "yahoo fetch failed")

    monkeypatch.setattr(bars_loader, "load_ohlcv", no_bars)
    ok, ctx = asyncio.run(AlertEngine(notifiers=[]).evaluate("AAPL.rsi14 cross_above 30"))
    assert ok is False
    assert ctx == {"error": "yahoo fetch failed", "symbol": "AAPL"}


def test_cooldown_window_is_per_row(paths, monkeypatch):
    # The client sends cooldown in seconds (minutes x 60). Same crossing, same
    # last fire 10 minutes ago: a 15 minute cooldown holds it, a 5 minute one lets it through.
    _script(monkeypatch, {"c15": [False, True], "c5": [False, True]})
    recent = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat()
    _write_alerts(paths, [
        _alert(aid="long", condition="c15", cooldown=15 * 60, last_fired=recent),
        _alert(aid="short", condition="c5", cooldown=5 * 60, last_fired=recent),
    ])
    engine = AlertEngine(notifiers=[])
    assert asyncio.run(engine.tick()) == 0  # both see False first
    assert asyncio.run(engine.tick()) == 1  # only the 5 minute row fires
    stored = {a["id"]: a for a in json.loads(paths["alerts"].read_text())}
    assert stored["short"]["last_fired"] != recent
    assert stored["long"]["last_fired"] == recent
