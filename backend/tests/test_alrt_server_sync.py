"""ALRT sidecar store: the rule grammar the pane writes, the cooldown the pane
sends (seconds), enable/disable through toggle, and the test-fire action.

The runtime store is redirected into tmp_path through SHOWME_HOME, and no
network is touched (indicator bars are faked where a condition is evaluated).
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

from showme.engine.functions.misc.alrt import ALRTFunction  # noqa: E402
from showme.engine.services import alert_engine as ae  # noqa: E402


@pytest.fixture()
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setattr(ae, "_ACTIVE", None)
    return tmp_path


def _run(**params):
    return asyncio.run(ALRTFunction().execute(**params))


def test_indicator_crossing_rule_is_accepted_and_stored(home):
    res = _run(action="add", condition="AAPL.rsi14 cross_above 30", cooldown=900)
    assert res.data.get("status") != "input_error", res.data
    assert res.data["condition"] == "AAPL.rsi14 cross_above 30"
    assert res.data["cooldown_seconds"] == 900


def test_unknown_crossing_operator_is_refused(home):
    res = _run(action="add", condition="AAPL.rsi14 sideways 30")
    assert res.data["status"] == "input_error"
    assert "cross_above" in res.data["next_actions"][0]
    assert not (home / "runtime" / "alerts.json").exists()


def test_cooldown_seconds_sent_by_pane_are_stored_as_given(home):
    # The pane sends minutes x 60; 1440 minutes is the largest accepted window.
    res = _run(action="add", condition="AAPL.price > 200", cooldown=1440 * 60)
    assert res.data["cooldown_seconds"] == 86400
    assert not any("cooldown" in w for w in res.warnings), res.warnings


def test_add_reports_not_armed_when_evaluator_is_not_running(home):
    res = _run(action="add", condition="AAPL.price > 200")
    assert res.data["evaluator_status"] == "not_running"
    assert res.data["armed"] is False
    assert res.warnings


def test_list_reports_evaluator_and_last_fired(home):
    _run(action="add", condition="AAPL.price > 200")
    res = _run(action="list")
    assert res.data["evaluator_status"] == "not_running"
    row = res.data["alerts"][0]
    assert row["condition"] == "AAPL.price > 200"
    assert row["last_fired"] is None


def test_toggle_with_explicit_enabled_sets_state(home):
    rid = _run(action="add", condition="AAPL.price > 200").data["id"]
    _run(action="toggle", id=rid, enabled="false")
    stored = json.loads((home / "runtime" / "alerts.json").read_text())
    assert stored[0]["enabled"] is False
    _run(action="toggle", id=rid, enabled="true")
    stored = json.loads((home / "runtime" / "alerts.json").read_text())
    assert stored[0]["enabled"] is True


def test_toggle_without_enabled_keeps_legacy_flip(home):
    rid = _run(action="add", condition="AAPL.price > 200").data["id"]
    _run(action="toggle", id=rid)
    stored = json.loads((home / "runtime" / "alerts.json").read_text())
    assert stored[0]["enabled"] is False


def test_test_action_logs_flagged_fire_without_touching_last_fired(home):
    rid = _run(action="add", condition="AAPL.price > 200").data["id"]
    res = _run(action="test", id=rid)
    assert res.data["test_fired"] is True
    assert res.data["event"]["test"] is True
    fires = ae.read_fire_history(5)
    assert fires and fires[0]["alert_id"] == rid and fires[0]["test"] is True
    stored = json.loads((home / "runtime" / "alerts.json").read_text())
    assert not stored[0].get("last_fired")


def test_test_action_unknown_id_is_an_input_error(home):
    res = _run(action="test", id="nope")
    assert res.data["status"] == "input_error"


def test_test_action_requires_id(home):
    res = _run(action="test")
    assert res.data["status"] == "input_required"
