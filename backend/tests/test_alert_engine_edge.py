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

    async def fake_evaluate(self, condition):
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

    async def fake_evaluate(self, condition):
        i = calls["i"]
        calls["i"] = i + 1
        return seq[min(i, len(seq) - 1)]

    monkeypatch.setattr(AlertEngine, "evaluate", fake_evaluate)
    _write_alerts(paths, [_alert(condition="c")])
    engine = AlertEngine(notifiers=[])
    fired = [asyncio.run(engine.tick()) for _ in range(3)]
    # the outage pass is neither a fire nor a re-arm: the alert stays armed as "above"
    assert fired == [1, 0, 0]
