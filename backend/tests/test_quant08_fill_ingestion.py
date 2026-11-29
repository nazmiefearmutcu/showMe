"""quant-slippage-walk-book: broker-reported fills reach the local order rows.

TCA's touch-basis slippage needs an execution average on the order row. These
tests check the producer: fills are merged onto rows that were recorded at
submit, only from the broker's own order reads, and never invented. The broker
adapters are in-memory stubs and the order store is a temp SQLite file.
"""

from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace
from typing import Any

import pytest


def _run(coro: Any) -> Any:
    return asyncio.new_event_loop().run_until_complete(coro)


@pytest.fixture()
def store(tmp_path, monkeypatch):
    import showme.engine.functions.trade._funcs as funcs
    import showme.engine.services.order_history as oh

    monkeypatch.setattr(oh, "_db_file", lambda: tmp_path / "orders.sqlite")
    # The closed-orders throttle is module state; each test starts with none.
    monkeypatch.setattr(funcs, "_CLOSED_LOOKUP_LAST", {})
    return oh


def _record(oh: Any, *, order_id: str = "ord-1", broker: str = "alpaca-paper",
            ts_offset: int = 0, touch: float | None = 190.1) -> None:
    oh.record_order(
        broker=broker, order_id=order_id, symbol="AAPL", side="BUY", quantity=3.0,
        asset_class="EQUITY", price=190.0, type="LIMIT", tif="GTC",
        metadata={"client_order_id": "c-" + order_id, "touch_price": touch},
    )
    if ts_offset:
        import sqlite3

        con = sqlite3.connect(str(oh._db_file()))
        con.execute("UPDATE orders SET ts = ts + ? WHERE order_id = ?", [ts_offset, order_id])
        con.commit()
        con.close()


def _row(oh: Any, order_id: str) -> dict[str, Any]:
    matches = [r for r in oh.list_orders(limit=500) if r["order_id"] == order_id]
    assert matches, f"no row for {order_id}"
    return matches[0]


# ── store: record_fill_snapshot ──────────────────────────────────────────────


def test_snapshot_merges_fill_into_existing_row(store) -> None:
    _record(store)
    assert store.record_fill_snapshot(brokers={"alpaca-paper"}, order_id="ord-1",
                                      filled_qty=3.0, avg_fill=190.25)
    md = _row(store, "ord-1")["metadata"]
    assert md["filled_qty"] == pytest.approx(3.0)
    assert md["avg_fill"] == pytest.approx(190.25)
    assert md["fill_source"] == "broker_order_poll"
    # The submit-time touch survives the merge.
    assert md["touch_price"] == pytest.approx(190.1)
    assert md["client_order_id"] == "c-ord-1"


def test_snapshot_never_creates_a_row(store) -> None:
    assert store.record_fill_snapshot(brokers={"alpaca-paper"}, order_id="ghost",
                                      filled_qty=1.0, avg_fill=10.0) is False
    assert store.list_orders(limit=50) == []


def test_snapshot_respects_broker_identity(store) -> None:
    _record(store, broker="alpaca-paper")
    assert store.record_fill_snapshot(brokers={"binance_broker"}, order_id="ord-1",
                                      filled_qty=3.0, avg_fill=190.25) is False
    assert "avg_fill" not in _row(store, "ord-1")["metadata"]


@pytest.mark.parametrize("qty,px", [(0.0, 190.0), (-1.0, 190.0), (3.0, 0.0),
                                     (float("nan"), 190.0), (3.0, float("inf"))])
def test_snapshot_rejects_non_positive_or_non_finite(store, qty: float, px: float) -> None:
    _record(store)
    assert store.record_fill_snapshot(brokers={"alpaca-paper"}, order_id="ord-1",
                                      filled_qty=qty, avg_fill=px) is False
    assert "avg_fill" not in _row(store, "ord-1")["metadata"]


def test_tca_reads_touch_slippage_after_ingestion(store) -> None:
    from showme.engine.services import tca

    _record(store, touch=100.0)
    # Touch recorded at 100.0; the broker average is 100.05, 5 bp worse for a buy.
    store.record_fill_snapshot(brokers={"alpaca-paper"}, order_id="ord-1",
                               filled_qty=3.0, avg_fill=100.05)
    out = tca.analyze_order(_row(store, "ord-1"))
    assert out["avg_fill"] == pytest.approx(100.05)
    assert out["touch_slippage_bps"] == pytest.approx(5.0)


# ── AIM poll path: broker reads feed the store ───────────────────────────────


class _Broker:
    def __init__(self, name: str, open_orders: list[dict[str, Any]] | None = None,
                 closed_orders: list[dict[str, Any]] | None = None,
                 *, closed_boom: bool = False, has_closed: bool = True) -> None:
        self.name = name
        self._open = list(open_orders or [])
        self._closed = list(closed_orders or [])
        self._closed_boom = closed_boom
        self.closed_calls = 0
        if not has_closed:
            self.get_closed_orders = None  # type: ignore[assignment]

    async def get_open_orders(self) -> list[dict[str, Any]]:
        return list(self._open)

    async def get_closed_orders(self, limit: int = 200) -> list[dict[str, Any]]:
        self.closed_calls += 1
        if self._closed_boom:
            raise RuntimeError("closed endpoint down")
        return list(self._closed)


def _aim_run(broker: Any) -> Any:
    from showme.engine.functions.trade._funcs import AIMFunction

    fn = AIMFunction()
    fn.deps = SimpleNamespace(alpaca_broker=broker)
    return _run(fn.execute())


def test_open_order_fill_is_recorded_from_poll(store) -> None:
    _record(store)
    broker = _Broker("alpaca-paper", open_orders=[
        {"id": "ord-1", "symbol": "AAPL", "side": "buy", "qty": "3", "status": "partially_filled",
         "filled_qty": "1", "filled_avg_price": None, "avg_fill_px": 190.4},
    ])
    res = _aim_run(broker)
    assert res.data["status"] == "ok"
    md = _row(store, "ord-1")["metadata"]
    assert md["filled_qty"] == pytest.approx(1.0)
    assert md["avg_fill"] == pytest.approx(190.4)


def test_closed_order_fill_is_recorded_after_leaving_open_list(store) -> None:
    _record(store)
    broker = _Broker("alpaca-paper", open_orders=[], closed_orders=[
        {"id": "ord-1", "symbol": "AAPL", "side": "buy", "qty": "3", "status": "filled",
         "filled_qty": "3", "avg_fill_px": 190.25},
    ])
    res = _aim_run(broker)
    assert res.data["status"] == "ok"
    assert broker.closed_calls == 1
    md = _row(store, "ord-1")["metadata"]
    assert md["avg_fill"] == pytest.approx(190.25)
    assert md["filled_qty"] == pytest.approx(3.0)


def test_unfilled_closed_order_records_nothing(store) -> None:
    _record(store)
    broker = _Broker("alpaca-paper", closed_orders=[
        {"id": "ord-1", "symbol": "AAPL", "status": "canceled", "filled_qty": "0", "avg_fill_px": None},
    ])
    _aim_run(broker)
    assert "avg_fill" not in _row(store, "ord-1")["metadata"]


def test_no_closed_lookup_when_every_row_already_has_a_fill(store) -> None:
    _record(store)
    store.record_fill_snapshot(brokers={"alpaca-paper"}, order_id="ord-1",
                               filled_qty=3.0, avg_fill=190.0)
    broker = _Broker("alpaca-paper")
    _aim_run(broker)
    assert broker.closed_calls == 0


def test_rows_older_than_lookback_are_not_polled(store) -> None:
    old_ts = -int(time.time()) + 1_000  # shift the row ~ 1970 so it is far outside the lookback
    _record(store, ts_offset=old_ts)
    broker = _Broker("alpaca-paper")
    _aim_run(broker)
    assert broker.closed_calls == 0


def test_broker_without_closed_orders_still_polls_open(store) -> None:
    _record(store)
    broker = _Broker("alpaca-paper", has_closed=False, open_orders=[
        {"id": "ord-1", "status": "partially_filled", "filled_qty": "2", "avg_fill_px": 190.0},
    ])
    res = _aim_run(broker)
    assert res.data["status"] == "ok"
    assert _row(store, "ord-1")["metadata"]["avg_fill"] == pytest.approx(190.0)


def test_closed_lookup_failure_does_not_break_the_view(store) -> None:
    _record(store)
    broker = _Broker("alpaca-paper", closed_boom=True, open_orders=[
        {"id": "other", "status": "new", "filled_qty": "0"},
    ])
    res = _aim_run(broker)
    assert res.data["status"] == "ok"
    assert any("fill ingestion" in e for e in res.metadata.get("provider_errors", []))
    assert "avg_fill" not in _row(store, "ord-1")["metadata"]


def test_alpaca_adapter_default_closed_orders_is_empty_without_client() -> None:
    from showme.engine.data_sources.broker.alpaca_broker import AlpacaBrokerAdapter

    adapter = AlpacaBrokerAdapter.__new__(AlpacaBrokerAdapter)
    adapter._client = None
    assert _run(adapter.get_closed_orders(limit=10)) == []


def test_alpaca_dump_field_names_are_normalised_to_fill_fields() -> None:
    # alpaca-py's model_dump names the average fill "filled_avg_price"; without this
    # mapping no Alpaca fill would ever be recorded.
    from showme.engine.functions.trade._funcs import AIMFunction

    row = AIMFunction._normalise_order("alpaca", {
        "id": "a-1", "symbol": "BTC/USD", "filled_qty": "0.5", "filled_avg_price": "101.25",
        "status": "filled",
    }, from_history=False)
    assert row["order_id"] == "a-1"
    assert row["filled_qty"] == "0.5"
    assert row["avg_fill_px"] == "101.25"
    assert AIMFunction._to_positive_float(row["avg_fill_px"]) == pytest.approx(101.25)


def test_normaliser_keeps_explicit_avg_fill_over_alpaca_name_and_gaps_stay_null() -> None:
    from showme.engine.functions.trade._funcs import AIMFunction

    assert AIMFunction._normalise_order("x", {"avg_fill_px": 5, "filled_avg_price": 9})["avg_fill_px"] == 5
    assert AIMFunction._normalise_order("x", {"id": "n"})["avg_fill_px"] is None


def test_closed_lookup_is_throttled_per_broker_while_rows_stay_unfilled(store, monkeypatch) -> None:
    import showme.engine.functions.trade._funcs as funcs

    # Two polls inside the throttle window: the unfilled row costs one closed request, not two.
    _record(store)
    broker = _Broker("alpaca-paper", closed_orders=[])
    _aim_run(broker)
    _aim_run(broker)
    assert broker.closed_calls == 1
    # Once the window has passed the lookup runs again.
    monkeypatch.setattr(funcs, "_CLOSED_LOOKUP_MIN_INTERVAL_S", 0.0)
    _aim_run(broker)
    assert broker.closed_calls == 2
