"""ORDQ read snapshot: registration, honest blocks, corrupt-store reporting, latency order ids.

Everything runs against an isolated SHOWME_HOME; no broker or network is touched.
"""
from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.trade.orderq import ORDQFunction
from showme.manifest.registry import REGISTRY
from showme.manifest.seeds import orderq_seed
from showme.trading_safety import events, queue as approval_queue
from showme.trading_safety.latency import TRACKER, Stopwatch
from showme.trading_safety.limits import RiskLimits, save_limits


@pytest.fixture(autouse=True)
def _isolated_home(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    TRACKER._rings.clear()
    yield tmp_path


def _run() -> dict:
    result = asyncio.run(ORDQFunction().execute())
    return result.data


def test_orderq_is_registered_in_the_function_registry():
    assert FunctionRegistry.get("ORDQ") is not None
    assert FunctionRegistry.get("ORDQ") is ORDQFunction


def test_orderq_manifest_is_registered_and_has_no_dead_inputs():
    assert orderq_seed.orderq.code == "ORDQ"
    assert orderq_seed.orderq.inputs == []
    assert "ORDQ" in {m.code for m in REGISTRY.all()}


def test_orderq_defaults_are_honest_empty_states_with_limits_off():
    data = _run()
    assert data["queue"] == {"pending": [], "recent": [], "pending_count": 0}
    # Defaults are OFF: every numeric limit is null, never zero.
    limits = data["risk_limits"]
    assert limits["max_order_notional"] is None
    assert limits["max_daily_loss"] is None
    assert limits["queue_automated_orders"] is False
    assert {s["name"]: s["status"] for s in data["sources"]} == {
        "approval_queue": "ok",
        "risk_limits": "ok",
        "safety_events": "ok",
        "order_latency": "ok",
    }


def test_orderq_reports_pending_before_decided_items():
    pending = approval_queue.enqueue(
        broker="paper", origin="bot", symbol="AAPL", side="buy", quantity=1.0,
        order_type="market", time_in_force="day", limit_price=None, stop_price=None,
        notes="", reference_price=100.0, expiry_seconds=300,
    )
    rejected = approval_queue.enqueue(
        broker="paper", origin="agent", symbol="MSFT", side="sell", quantity=2.0,
        order_type="limit", time_in_force="gtc", limit_price=300.0, stop_price=None,
        notes="", reference_price=300.0, expiry_seconds=300,
    )
    approval_queue.reject_pending(rejected["id"], "too large for today")
    data = _run()
    assert [row["id"] for row in data["queue"]["pending"]] == [pending["id"]]
    assert data["queue"]["pending_count"] == 1
    assert [row["id"] for row in data["queue"]["recent"]] == [rejected["id"]]
    assert data["queue"]["recent"][0]["status"] == "rejected"


def test_corrupt_limits_file_is_named_and_blocks_null_not_zero(_isolated_home: Path):
    save_limits(RiskLimits(max_order_notional=500.0))
    limits_file = next(_isolated_home.rglob("risk_limits.json"))
    limits_file.write_text("{not json", encoding="utf-8")
    result = asyncio.run(ORDQFunction().execute())
    assert result.data["risk_limits"] is None
    status = {s["name"]: s for s in result.data["sources"]}
    assert status["risk_limits"]["status"] == "error"
    assert result.warnings and "risk limits unreadable" in result.warnings[0]
    # The rest of the snapshot is still served.
    assert result.data["queue"]["pending_count"] == 0


def test_latency_rows_carry_the_order_id_for_the_pane_join():
    watch = Stopwatch()
    watch.mark("risk_checked")
    watch.mark("sent")
    watch.mark("acknowledged")
    TRACKER.record(broker="fakeexch", symbol="AAPL", origin="manual", outcome="submitted",
                   watch=watch, order_id="ord-42")
    data = _run()
    rows = data["latency"]["recent"]
    assert rows[0]["order_id"] == "ord-42"
    assert rows[0]["broker"] == "fakeexch"
    assert rows[0]["round_trip_ms"] is not None


def test_safety_events_are_listed_newest_first():
    events.record_event("limits_changed", limits={})
    events.record_event("kill_switch", accounts=["paper"])
    data = _run()
    kinds = [row["kind"] for row in data["events"]]
    assert kinds[:2] == ["kill_switch", "limits_changed"]
