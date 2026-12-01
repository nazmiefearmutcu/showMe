"""quant-slippage-walk-book: the submit path records the book touch for TCA.

Network-free: the live quote reader is replaced by in-memory fakes.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionDeps
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.trade._funcs import BBGTFunction
from showme.engine.services import tca
from showme.trading_safety import guard


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


def _snapshot(**overrides: Any) -> dict[str, Any]:
    base = {"symbol": "AAPL", "last": 100.0, "bid": 99.9, "ask": 100.1, "source": "yahoo_quote"}
    base.update(overrides)
    return base


def _fake_quote(monkeypatch: Any, payload: Any = None, exc: Exception | None = None) -> None:
    import showme.quotes as quotes

    async def _fetch(symbol: str) -> Any:
        if exc is not None:
            raise exc
        return payload

    monkeypatch.setattr(quotes, "fetch_quote_snapshot", _fetch)


# ── fetch_touch_price: the consumed side of the book ─────────────────────────


def test_buy_touch_is_best_ask(monkeypatch: Any) -> None:
    _fake_quote(monkeypatch, _snapshot())
    assert _run(guard.fetch_touch_price("AAPL", "BUY")) == pytest.approx(100.1)


def test_sell_touch_is_best_bid(monkeypatch: Any) -> None:
    _fake_quote(monkeypatch, _snapshot())
    assert _run(guard.fetch_touch_price("AAPL", "SELL")) == pytest.approx(99.9)


def test_quote_failure_yields_none_not_zero(monkeypatch: Any) -> None:
    _fake_quote(monkeypatch, exc=RuntimeError("provider down"))
    assert _run(guard.fetch_touch_price("AAPL", "BUY")) is None


def test_missing_or_non_positive_touch_yields_none(monkeypatch: Any) -> None:
    _fake_quote(monkeypatch, _snapshot(ask=None))
    assert _run(guard.fetch_touch_price("AAPL", "BUY")) is None
    _fake_quote(monkeypatch, _snapshot(bid=0.0))
    assert _run(guard.fetch_touch_price("AAPL", "SELL")) is None


def test_template_snapshot_never_becomes_a_touch(monkeypatch: Any) -> None:
    """The offline fallback quote carries synthetic bid/ask: it must not feed TCA."""
    _fake_quote(monkeypatch, _snapshot(source="showme_quote_template", ask=100.1))
    assert _run(guard.fetch_touch_price("AAPL", "BUY")) is None


# ── submit path writes metadata.touch_price on the audit row ─────────────────


class _Broker:
    name = "recording_broker"

    def __init__(self) -> None:
        self.placed: list[Any] = []

    async def place_order(self, order: Any) -> str:
        self.placed.append(order)
        return "ord-1"


def _live_order(monkeypatch: Any, touch: float | None) -> list[dict[str, Any]]:
    import showme.engine.services.order_history as oh

    async def _touch(symbol: str, side: Any) -> float | None:
        return touch

    monkeypatch.setattr(guard, "fetch_touch_price", _touch)
    recorded: list[dict[str, Any]] = []
    monkeypatch.setattr(oh, "record_order", lambda **kw: recorded.append(kw))
    fn = BBGTFunction()
    broker = _Broker()
    deps = FunctionDeps()
    deps.alpaca_broker = broker
    fn.deps = deps
    res = _run(fn.execute(
        instrument=Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY),
        side="BUY", quantity=5, type="LIMIT", price=100.0, tif="DAY",
        submit=True, paper_mode=False,
    ))
    assert res.data["status"] == "submitted"
    assert len(broker.placed) == 1
    return recorded


def test_submit_records_touch_price_in_order_metadata(monkeypatch: Any) -> None:
    recorded = _live_order(monkeypatch, touch=100.1)
    assert recorded and recorded[0]["metadata"]["touch_price"] == pytest.approx(100.1)


def test_submit_without_quote_records_null_touch_and_still_submits(monkeypatch: Any) -> None:
    recorded = _live_order(monkeypatch, touch=None)
    assert recorded and recorded[0]["metadata"]["touch_price"] is None


# ── TCA consumes the recorded touch ───────────────────────────────────────────


def test_tca_touch_slippage_uses_recorded_touch() -> None:
    order = {
        "id": 1, "side": "BUY", "quantity": 10,
        "metadata": {"touch_price": 100.0, "fills": [{"px": 100.05, "qty": 10}], "arrival_price": 99.9},
    }
    out = tca.analyze_order(order)
    assert out["touch_price"] == pytest.approx(100.0)
    # buy: (avg_fill - touch) / touch in bp, positive = worse
    assert out["touch_slippage_bps"] == pytest.approx(5.0)


def test_tca_touch_is_null_for_orders_without_recorded_touch() -> None:
    order = {"id": 2, "side": "SELL", "quantity": 10,
             "metadata": {"fills": [{"px": 99.0, "qty": 10}], "arrival_price": 99.5}}
    out = tca.analyze_order(order)
    assert out["touch_slippage_bps"] is None
    assert out["touch_price"] is None
