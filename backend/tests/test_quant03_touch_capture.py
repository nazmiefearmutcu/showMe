"""quant-slippage-walk-book (wave 5): submit-time touch on every order path, and TCA on that basis.

The touch (best ask for a buy, best bid for a sell, read at submit) is what TCA's touch-basis
slippage measures fills against. The EMSX path already recorded it; the algo engine and the
execution agent now record it too, and the TCA function reports it per fill and as a
summary. The quote lookup is replaced, the order store is a temp SQLite file, and no broker
or network is touched.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from showme.engine.agents.execution import ExecutionAgent
from showme.engine.core.base_agent import AgentTask
from showme.engine.core.broker import OrderSide
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.trade.tca import TCAFunction
from showme.engine.services import algo_engine as ae
from showme.engine.services import order_history, order_touch


@pytest.fixture()
def db(tmp_path, monkeypatch):
    monkeypatch.setattr(order_history, "_db_file", lambda: tmp_path / "orders.sqlite")
    # The bot ledger is a separate store; keep these tests off it.
    from showme.bots.store import BotStore

    monkeypatch.setattr(BotStore, "fresh", staticmethod(lambda *a, **k: SimpleNamespace(list=lambda: [])))
    return tmp_path


class FakeBroker:
    name = "fake_broker"

    def __init__(self) -> None:
        self.placed: list = []

    async def connect(self) -> None:
        return None

    async def place_order(self, order):
        self.placed.append(order)
        return f"child-{len(self.placed)}"


def _instrument() -> Instrument:
    return Instrument(symbol="BTCUSDT", asset_class=AssetClass.CRYPTO)


def _metadata(row: dict) -> dict:
    md = row["metadata"]
    return md if isinstance(md, dict) else {}


def _touch_fetcher(value):
    async def _fake(symbol, side):
        _fake.calls.append((symbol, side))
        return value

    _fake.calls = []
    return _fake


# ── capture helper ───────────────────────────────────────────────────────────


def test_touch_at_submit_passes_the_side_to_the_guard_helper(monkeypatch) -> None:
    import showme.trading_safety.guard as guard

    seen: list = []

    async def _guard_touch(symbol, side):
        seen.append((symbol, side))
        return 100.2

    monkeypatch.setattr(guard, "fetch_touch_price", _guard_touch)
    assert asyncio.run(order_touch.touch_at_submit("BTCUSDT", OrderSide.BUY)) == pytest.approx(100.2)
    assert seen == [("BTCUSDT", OrderSide.BUY)]


def test_touch_at_submit_is_none_when_the_quote_fails(monkeypatch) -> None:
    import showme.trading_safety.guard as guard

    async def _boom(symbol, side):
        raise RuntimeError("quote source down")

    monkeypatch.setattr(guard, "fetch_touch_price", _boom)
    assert asyncio.run(order_touch.touch_at_submit("BTCUSDT", "BUY")) is None


# ── algo engine child orders ─────────────────────────────────────────────────


def _capture_audit(monkeypatch) -> list[dict]:
    entries: list[dict] = []
    monkeypatch.setattr(ae.AlgoEngine, "_audit", staticmethod(lambda e: entries.append(e)))
    return entries


def test_algo_child_is_recorded_with_its_submit_touch(db, monkeypatch) -> None:
    monkeypatch.setattr(order_touch, "touch_at_submit", _touch_fetcher(100.2))
    _capture_audit(monkeypatch)
    engine = ae.AlgoEngine(FakeBroker())
    parent = ae.ParentOrder(instrument=_instrument(), side=OrderSide.BUY, quantity=2.0, algo="TWAP")

    asyncio.run(engine._run_schedule(parent, [{"offset_s": 0, "qty": 1.0}, {"offset_s": 0, "qty": 1.0}]))

    rows = {r["order_id"]: r for r in order_history.list_orders(limit=50)}
    assert set(rows) == {"child-1", "child-2"}
    for row in rows.values():
        assert row["broker"] == "fake_broker"
        assert row["symbol"] == "BTCUSDT"
        assert row["side"] == "BUY"
        assert row["tif"] == "IOC"
        md = _metadata(row)
        assert md["touch_price"] == pytest.approx(100.2)
        assert md["algo"] == "TWAP"
        assert md["parent_id"] == parent.parent_id


def test_algo_child_without_a_quote_records_a_null_touch(db, monkeypatch) -> None:
    monkeypatch.setattr(order_touch, "touch_at_submit", _touch_fetcher(None))
    _capture_audit(monkeypatch)
    engine = ae.AlgoEngine(FakeBroker())
    parent = ae.ParentOrder(instrument=_instrument(), side=OrderSide.SELL, quantity=1.0, algo="TWAP")

    asyncio.run(engine._run_schedule(parent, [{"offset_s": 0, "qty": 1.0}]))

    (row,) = order_history.list_orders(limit=5)
    assert _metadata(row)["touch_price"] is None


def test_a_failed_row_write_keeps_the_live_child_and_audits_the_gap(db, monkeypatch) -> None:
    monkeypatch.setattr(order_touch, "touch_at_submit", _touch_fetcher(100.2))
    audit = _capture_audit(monkeypatch)

    def _disk_full(**kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(order_history, "record_order", _disk_full)
    broker = FakeBroker()
    engine = ae.AlgoEngine(broker)
    parent = ae.ParentOrder(instrument=_instrument(), side=OrderSide.BUY, quantity=1.0, algo="TWAP")

    asyncio.run(engine._run_schedule(parent, [{"offset_s": 0, "qty": 1.0}]))

    assert len(broker.placed) == 1
    record_errors = [e for e in audit if "record_error" in e]
    assert len(record_errors) == 1
    assert "disk full" in record_errors[0]["record_error"]
    assert record_errors[0]["child_id"] == "child-1"
    # The child itself was audited as placed, not as an error.
    assert any(e.get("child_id") == "child-1" and "error" not in e for e in audit)


def test_the_touch_is_read_for_the_child_side_before_submission(db, monkeypatch) -> None:
    fetch = _touch_fetcher(99.8)
    monkeypatch.setattr(order_touch, "touch_at_submit", fetch)
    _capture_audit(monkeypatch)
    engine = ae.AlgoEngine(FakeBroker())
    parent = ae.ParentOrder(instrument=_instrument(), side=OrderSide.SELL, quantity=1.0, algo="TWAP")

    asyncio.run(engine._run_schedule(parent, [{"offset_s": 0, "qty": 1.0}]))

    assert fetch.calls == [("BTCUSDT", OrderSide.SELL)]


# ── execution agent ──────────────────────────────────────────────────────────


class _FakeRouter:
    async def complete(self, request):
        return SimpleNamespace(text="YES_OK")


def test_execution_agent_records_the_placed_order_with_its_touch(db, monkeypatch) -> None:
    monkeypatch.setattr(order_touch, "touch_at_submit", _touch_fetcher(100.2))
    broker = FakeBroker()
    agent = ExecutionAgent(deps=SimpleNamespace(binance_broker=broker), router=_FakeRouter())
    task = AgentTask(
        role="execution",
        instruction="place",
        inputs={
            "order": {
                "symbol": "BTCUSDT",
                "asset_class": "CRYPTO",
                "side": "BUY",
                "quantity": 0.5,
                "type": "MARKET",
                "tif": "GTC",
            },
            "broker": "binance_broker",
        },
    )

    result = asyncio.run(agent.run(task))

    assert result.output["status"] == "placed"
    assert result.output["order_id"] == "child-1"
    (row,) = order_history.list_orders(limit=5)
    assert row["order_id"] == "child-1"
    assert row["broker"] == "fake_broker"
    assert row["type"] == "MARKET"
    assert _metadata(row)["touch_price"] == pytest.approx(100.2)


def test_execution_agent_surfaces_a_failed_row_write(db, monkeypatch) -> None:
    monkeypatch.setattr(order_touch, "touch_at_submit", _touch_fetcher(100.2))

    def _locked(**kwargs):
        raise RuntimeError("database is locked")

    monkeypatch.setattr(order_history, "record_order", _locked)
    broker = FakeBroker()
    agent = ExecutionAgent(deps=SimpleNamespace(binance_broker=broker), router=_FakeRouter())
    task = AgentTask(
        role="execution",
        instruction="place",
        inputs={"order": {"symbol": "BTCUSDT", "asset_class": "CRYPTO", "side": "BUY", "quantity": 0.5}},
    )

    result = asyncio.run(agent.run(task))

    assert result.output["status"] == "placed"
    assert len(broker.placed) == 1
    assert "database is locked" in result.output["record_error"]


# ── TCA: touch-basis slippage per fill and in the summary ────────────────────


def _record(order_id: str, *, avg_fill: float, touch: float | None) -> None:
    order_history.record_order(
        broker="binance_broker",
        order_id=order_id,
        symbol="BTCUSDT",
        asset_class="CRYPTO",
        side="BUY",
        quantity=1.0,
        price=100.0,
        type="MARKET",
        tif="GTC",
        metadata={
            "fills": [{"px": avg_fill, "qty": 1.0}],
            "arrival_price": 100.0,
            "touch_price": touch,
        },
    )


def _tca(monkeypatch) -> dict:
    async def _no_vwap(self, symbol, instrument, *, kind="VWAP", session_day=None):
        return {}, None, "none", False

    monkeypatch.setattr(TCAFunction, "_live_vwap", _no_vwap)
    result = asyncio.run(TCAFunction().execute(symbol="BTCUSDT", benchmark="VWAP"))
    return result.data


def test_tca_reports_touch_slippage_on_the_micro_formula(db, monkeypatch) -> None:
    _record("tc-1", avg_fill=100.25, touch=100.0)
    data = _tca(monkeypatch)
    row = next(r for r in data["rows"] if r["order_id"] == "tc-1")
    # BUY: (100.25 - 100.0) / 100.0 * 10000 = 25 bp, positive = worse.
    assert row["touch_price"] == pytest.approx(100.0)
    assert row["touch_slippage_bps"] == pytest.approx(25.0)
    assert data["summary"]["touch_n"] == 1
    assert data["summary"]["mean_touch_slippage_bps"] == pytest.approx(25.0)


def test_tca_keeps_a_fill_without_a_touch_as_a_gap(db, monkeypatch) -> None:
    _record("tc-with", avg_fill=100.25, touch=100.0)
    _record("tc-without", avg_fill=100.5, touch=None)
    data = _tca(monkeypatch)
    without = next(r for r in data["rows"] if r["order_id"] == "tc-without")
    assert without["touch_price"] is None
    assert without["touch_slippage_bps"] is None
    # The mean is taken over the one fill that recorded a touch, not diluted by the gap.
    assert data["summary"]["touch_n"] == 1
    assert data["summary"]["mean_touch_slippage_bps"] == pytest.approx(25.0)
    assert data["summary"]["fill_count"] == 2


def test_tca_summary_has_no_touch_mean_when_no_fill_recorded_one(db, monkeypatch) -> None:
    _record("tc-none", avg_fill=100.25, touch=None)
    data = _tca(monkeypatch)
    assert data["summary"]["touch_n"] == 0
    assert data["summary"]["mean_touch_slippage_bps"] is None


def test_sell_touch_slippage_is_positive_when_the_fill_is_worse(db, monkeypatch) -> None:
    order_history.record_order(
        broker="binance_broker",
        order_id="tc-sell",
        symbol="BTCUSDT",
        asset_class="CRYPTO",
        side="SELL",
        quantity=1.0,
        price=100.0,
        type="MARKET",
        tif="GTC",
        metadata={"fills": [{"px": 99.9, "qty": 1.0}], "arrival_price": 100.0, "touch_price": 100.0},
    )
    data = _tca(monkeypatch)
    row = next(r for r in data["rows"] if r["order_id"] == "tc-sell")
    # SELL below the bid touch: -(99.9 - 100) / 100 * 10000 = +10 bp (worse).
    assert row["touch_slippage_bps"] == pytest.approx(10.0)


def test_order_history_loader_carries_only_a_positive_touch(db) -> None:
    _record("tc-zero", avg_fill=100.25, touch=0.0)
    _record("tc-good", avg_fill=100.25, touch=100.0)
    fills = {f["order_id"]: f for f in TCAFunction()._load_fills(symbol="BTCUSDT", broker=None, limit=50)}
    assert fills["tc-zero"]["touch_px"] is None
    assert fills["tc-good"]["touch_px"] == pytest.approx(100.0)


# ── algo child fills: broker fill ingestion matches the child by order_id ───


class FillingBroker(FakeBroker):
    """A broker whose open and closed order reads report the children it placed."""

    def __init__(self) -> None:
        super().__init__()
        self.open_rows: list[dict] = []
        self.closed_rows: list[dict] = []

    async def get_open_orders(self):
        return list(self.open_rows)

    async def get_closed_orders(self, limit: int = 200):
        return list(self.closed_rows)


def test_algo_child_fill_from_open_orders_reaches_touch_tca(db, monkeypatch) -> None:
    """An algo child's broker fill lands on its own row and TCA measures it on the touch basis."""
    from showme.engine.functions.trade import _funcs

    monkeypatch.setattr(order_touch, "touch_at_submit", _touch_fetcher(100.2))
    _capture_audit(monkeypatch)
    broker = FillingBroker()
    engine = ae.AlgoEngine(broker)
    parent = ae.ParentOrder(instrument=_instrument(), side=OrderSide.BUY, quantity=2.0, algo="TWAP")
    asyncio.run(engine._run_schedule(parent, [{"offset_s": 0, "qty": 1.0}, {"offset_s": 0, "qty": 1.0}]))
    assert {r["order_id"] for r in order_history.list_orders(limit=50)} == {"child-1", "child-2"}

    # The orders view polls the adapter; child-1 is listed with its broker execution average.
    broker.open_rows = [
        {"order_id": "child-1", "status": "filled", "filled_qty": 1.0, "avg_fill_px": 100.5},
    ]
    asyncio.run(_funcs.AIMFunction()._ingest_fills("fake_broker", broker, list(broker.open_rows)))

    data = _tca(monkeypatch)
    rows = {r["order_id"]: r for r in data["rows"]}
    # child-1 is a fill with a touch: (100.5 - 100.2) / 100.2 * 10000 bp, positive = worse.
    assert rows["child-1"]["touch_slippage_bps"] == pytest.approx((100.5 - 100.2) / 100.2 * 1e4, abs=0.01)
    assert rows["child-1"]["touch_price"] == pytest.approx(100.2)
    # child-2 has no execution yet, so it is not a fill and is not counted on the touch basis.
    assert "child-2" not in rows
    assert data["summary"]["touch_n"] == 1


def test_algo_child_fill_from_closed_orders_reaches_touch_tca(db, monkeypatch) -> None:
    """A child that left the open list is matched by order_id in the closed-order read."""
    from showme.engine.functions.trade import _funcs

    monkeypatch.setattr(order_touch, "touch_at_submit", _touch_fetcher(100.2))
    _capture_audit(monkeypatch)
    monkeypatch.setattr(_funcs, "_CLOSED_LOOKUP_LAST", {})
    broker = FillingBroker()
    engine = ae.AlgoEngine(broker)
    parent = ae.ParentOrder(instrument=_instrument(), side=OrderSide.SELL, quantity=1.0, algo="TWAP")
    asyncio.run(engine._run_schedule(parent, [{"offset_s": 0, "qty": 1.0}]))

    broker.open_rows = []
    broker.closed_rows = [
        {"order_id": "child-1", "status": "filled", "filled_qty": 1.0, "avg_fill_px": 100.0},
    ]
    asyncio.run(_funcs.AIMFunction()._ingest_fills("fake_broker", broker, []))

    data = _tca(monkeypatch)
    row = next(r for r in data["rows"] if r["order_id"] == "child-1")
    # SELL: a fill below the touch is worse, so the sign flips: (100.2 - 100.0) / 100.2 * 1e4.
    assert row["touch_slippage_bps"] == pytest.approx((100.2 - 100.0) / 100.2 * 1e4, abs=0.01)
    assert row["touch_slippage_bps"] > 0


def test_algo_child_with_no_matching_broker_identity_stays_unfilled(db, monkeypatch) -> None:
    """A fill reported by an adapter with another identity never lands on the child row."""
    from showme.engine.functions.trade import _funcs

    monkeypatch.setattr(order_touch, "touch_at_submit", _touch_fetcher(100.2))
    _capture_audit(monkeypatch)
    monkeypatch.setattr(_funcs, "_CLOSED_LOOKUP_LAST", {})
    broker = FillingBroker()
    engine = ae.AlgoEngine(broker)
    parent = ae.ParentOrder(instrument=_instrument(), side=OrderSide.BUY, quantity=1.0, algo="TWAP")
    asyncio.run(engine._run_schedule(parent, [{"offset_s": 0, "qty": 1.0}]))

    # The adapter that reports the fill answers to a different name, so its identities
    # (config key and .name) do not include the name the child was stored under.
    other = FakeBroker()
    other.name = "other_adapter"
    broker.open_rows = [{"order_id": "child-1", "status": "filled", "filled_qty": 1.0, "avg_fill_px": 100.5}]
    asyncio.run(_funcs.AIMFunction()._ingest_fills("other_adapter", other, list(broker.open_rows)))

    data = _tca(monkeypatch)
    assert all(r["order_id"] != "child-1" for r in data["rows"])
