"""Quote crossings (cross_above / cross_below) evaluated server-side.

The background AlertEngine remembers the last observed value per rule, so a
price that moves through a level between two passes fires once. Network is
never touched: quotes are scripted fakes and runtime files live in tmp_path.
"""
from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

_BACKEND = Path(__file__).resolve().parents[1]
if str(_BACKEND) not in sys.path:  # pragma: no cover - local runs without install
    sys.path.insert(0, str(_BACKEND))

from showme.engine.functions.misc.alrt import ALRTFunction  # noqa: E402
from showme.engine.services import alert_engine as ae  # noqa: E402
from showme.engine.services.alert_engine import AlertEngine  # noqa: E402


@pytest.fixture()
def paths(tmp_path, monkeypatch):
    alerts = tmp_path / "alerts.json"
    fires = tmp_path / "alert_fires.jsonl"
    state = tmp_path / "alert_state.json"
    monkeypatch.setattr(ae, "_alerts_path", lambda: alerts)
    monkeypatch.setattr(ae, "_fires_log", lambda: fires)
    monkeypatch.setattr(ae, "_state_path", lambda: state)
    return {"alerts": alerts, "fires": fires, "state": state}


@pytest.fixture()
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setattr(ae, "_ACTIVE", None)
    return tmp_path


def _scripted_prices(monkeypatch, prices: list[float]) -> None:
    """Each evaluation pass reads the next scripted last price."""
    calls = {"i": 0}

    async def fake_instrument(self, sym):
        return object(), None

    async def fake_quote(self, inst):
        i = calls["i"]
        calls["i"] = i + 1
        return SimpleNamespace(last=prices[min(i, len(prices) - 1)], bid=None, ask=None,
                               volume_24h=None, close_prev=None)

    monkeypatch.setattr(AlertEngine, "_resolve_instrument", fake_instrument)
    monkeypatch.setattr(AlertEngine, "_resolve_quote", fake_quote)


def test_quote_rule_grammar_accepts_crossings():
    assert AlertEngine._parse_quote_rule("AAPL.price cross_above 200") == (
        "AAPL", "price", "cross_above", 200.0)
    assert AlertEngine._parse_quote_rule("AAPL.price CROSS_BELOW 150.5") == (
        "AAPL", "price", "cross_below", 150.5)
    # Plain comparisons keep working.
    assert AlertEngine._parse_quote_rule("AAPL.price > 200") == ("AAPL", "price", ">", 200.0)


@pytest.mark.parametrize(
    ("value", "op", "threshold", "prev", "expected"),
    [
        (210.0, "cross_above", 200.0, 195.0, True),
        (210.0, "cross_above", 200.0, None, False),   # no previous pass: not provable
        (210.0, "cross_above", 200.0, 205.0, False),  # already above
        (190.0, "cross_below", 200.0, 205.0, True),
        (190.0, "cross_below", 200.0, None, False),
    ],
)
def test_compare_quote_field_crossings_need_previous_pass(value, op, threshold, prev, expected):
    quote = SimpleNamespace(last=value, bid=None, ask=None, volume_24h=None, close_prev=None)
    ok, ctx = AlertEngine._compare_quote_field("AAPL", "price", op, threshold, quote, prev=prev)
    assert ok is expected
    assert ctx["value"] == value


def test_quote_cross_above_fires_once_when_price_moves_through_level(paths, monkeypatch):
    _scripted_prices(monkeypatch, [190.0, 210.0, 220.0, 230.0])
    paths["alerts"].write_text(json.dumps([{
        "id": "q1", "condition": "AAPL.price cross_above 200", "enabled": True,
        "cooldown_seconds": 0, "actions": [],
    }]), encoding="utf-8")
    engine = AlertEngine(notifiers=[])
    fired = [asyncio.run(engine.tick()) for _ in range(4)]
    # 190 (first observation, no crossing) -> 210 crosses -> 220/230 stay above
    assert fired == [0, 1, 0, 0]


def test_quote_crossing_first_pass_is_never_a_fire(paths, monkeypatch):
    _scripted_prices(monkeypatch, [250.0])
    paths["alerts"].write_text(json.dumps([{
        "id": "q2", "condition": "AAPL.price cross_above 200", "enabled": True,
        "cooldown_seconds": 0, "actions": [],
    }]), encoding="utf-8")
    assert asyncio.run(AlertEngine(notifiers=[]).tick()) == 0


def test_quote_cross_below_fires_on_downward_move(paths, monkeypatch):
    _scripted_prices(monkeypatch, [210.0, 190.0, 180.0])
    paths["alerts"].write_text(json.dumps([{
        "id": "q3", "condition": "AAPL.price cross_below 200", "enabled": True,
        "cooldown_seconds": 0, "actions": [],
    }]), encoding="utf-8")
    engine = AlertEngine(notifiers=[])
    assert [asyncio.run(engine.tick()) for _ in range(3)] == [0, 1, 0]


def test_tick_remembers_last_value_in_edge_state(paths, monkeypatch):
    _scripted_prices(monkeypatch, [190.0])
    paths["alerts"].write_text(json.dumps([{
        "id": "q4", "condition": "AAPL.price cross_above 200", "enabled": True,
        "cooldown_seconds": 0, "actions": [],
    }]), encoding="utf-8")
    asyncio.run(AlertEngine(notifiers=[]).tick())
    state = json.loads(paths["state"].read_text(encoding="utf-8"))
    assert state["q4"]["last_value"] == 190.0


def test_structured_cross_up_is_stored_as_cross_above(home):
    res = asyncio.run(ALRTFunction().execute(
        action="add", symbol="AAPL", field="price", direction="cross_up", threshold=200,
    ))
    assert res.data.get("status") != "input_error", res.data
    assert res.data["condition"] == "AAPL.price cross_above 200"


def test_structured_cross_down_is_stored_as_cross_below(home):
    res = asyncio.run(ALRTFunction().execute(
        action="add", symbol="AAPL", field="price", direction="cross_down", threshold=150.5,
    ))
    assert res.data.get("status") != "input_error", res.data
    assert res.data["condition"] == "AAPL.price cross_below 150.5"


def test_condition_text_cross_quote_is_accepted(home):
    res = asyncio.run(ALRTFunction().execute(action="add", condition="AAPL.price cross_above 200"))
    assert res.data.get("status") != "input_error", res.data


def test_unknown_structured_direction_is_still_refused(home):
    res = asyncio.run(ALRTFunction().execute(
        action="add", symbol="AAPL", field="price", direction="sideways", threshold=200,
    ))
    assert res.data["status"] == "input_error"
