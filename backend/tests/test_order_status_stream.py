"""Order state pushes: paper fills and guard outcomes reach the order event hub,
Alpaca trade_updates frames are parsed honestly, and /ws/trading/orders delivers
them. No network: the Alpaca socket is a fake and the paper broker is in-process.
"""

from __future__ import annotations

import asyncio
import json

import pytest
from fastapi.testclient import TestClient

from showme.brokers.alpaca import (
    AlpacaTradeUpdates,
    parse_trade_update,
    trade_update_state,
)
from showme.brokers.paper import PaperBroker
from showme.trading_safety import order_events as oe
from showme.trading_safety.order_events import OrderEventHub, publish_order_event


@pytest.fixture(autouse=True)
def _home(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.delenv("ALPACA_PAPER_KEY", raising=False)
    monkeypatch.delenv("ALPACA_PAPER_SECRET", raising=False)
    # A fresh hub per test so recent events do not leak between cases.
    monkeypatch.setattr(oe, "ORDER_EVENTS", OrderEventHub())
    yield


def test_paper_market_fill_publishes_filled_with_price():
    async def scenario():
        sub = oe.ORDER_EVENTS.subscribe()
        broker = PaperBroker()
        order = await broker.submit_order(symbol="aapl", side="buy", quantity=2, notes="last:100")
        event = await asyncio.wait_for(sub.queue.get(), 1)
        return order, event

    order, event = asyncio.run(scenario())
    assert event["type"] == "order"
    assert event["state"] == "filled"
    assert event["source"] == "paper"
    assert event["order_id"] == order.id
    assert event["symbol"] == "AAPL"
    assert event["quantity"] == 2.0
    assert event["avg_fill_price"] == pytest.approx(100.0)


def test_paper_limit_order_publishes_accepted_then_cancelled():
    async def scenario():
        sub = oe.ORDER_EVENTS.subscribe()
        broker = PaperBroker()
        order = await broker.submit_order(symbol="MSFT", side="buy", quantity=1, order_type="limit", limit_price=300.0)
        accepted = await asyncio.wait_for(sub.queue.get(), 1)
        assert await broker.cancel_order(order.id) is True
        cancelled = await asyncio.wait_for(sub.queue.get(), 1)
        return accepted, cancelled

    accepted, cancelled = asyncio.run(scenario())
    assert accepted["state"] == "accepted" and accepted["avg_fill_price"] is None
    assert cancelled["state"] == "cancelled"


def test_simulated_fill_of_a_limit_order_publishes_filled():
    async def scenario():
        broker = PaperBroker()
        order = await broker.submit_order(symbol="NVDA", side="buy", quantity=3, order_type="limit", limit_price=120.0)
        sub = oe.ORDER_EVENTS.subscribe()
        broker.simulate_fill(order.id, 118.5)
        return await asyncio.wait_for(sub.queue.get(), 1)

    event = asyncio.run(scenario())
    assert event["state"] == "filled"
    assert event["avg_fill_price"] == pytest.approx(118.5)


def test_guard_failure_publishes_failed_and_reraises(monkeypatch):
    from showme.trading_safety.guard import guarded_submit

    class Broken(PaperBroker):
        async def submit_order(self, **kwargs):
            raise RuntimeError("broker down")

    async def scenario():
        sub = oe.ORDER_EVENTS.subscribe()
        with pytest.raises(RuntimeError, match="broker down"):
            await guarded_submit(
                Broken(), origin="manual", symbol="AAPL", side="buy", quantity=1,
                order_type="market", notes="last:10",
            )
        return await asyncio.wait_for(sub.queue.get(), 1)

    event = asyncio.run(scenario())
    assert event["source"] == "guard"
    assert event["state"] == "failed"
    assert "broker down" in event["reason"]


def test_publish_never_raises_into_the_order_path(monkeypatch):
    def boom(**_fields):
        raise RuntimeError("hub exploded")

    monkeypatch.setattr(oe.ORDER_EVENTS, "publish", boom)
    publish_order_event(state="filled", symbol="AAPL")  # must not raise


def test_unknown_state_is_not_published():
    hub = OrderEventHub()
    assert hub.publish(state="mystery") is None
    assert hub.recent() == []


def test_recent_is_bounded_and_newest_last():
    hub = OrderEventHub()
    for i in range(3):
        hub.publish(state="accepted", order_id=str(i))
    assert [e["order_id"] for e in hub.recent(2)] == ["1", "2"]


def test_trade_update_fill_maps_to_filled_with_fill_price():
    frame = {
        "stream": "trade_updates",
        "data": {
            "event": "fill",
            "price": "101.25",
            "qty": "2",
            "timestamp": "2026-11-30T14:00:00Z",
            "order": {
                "id": "abc",
                "symbol": "AAPL",
                "side": "buy",
                "qty": "2",
                "filled_qty": "2",
                "filled_avg_price": "101.25",
                "status": "filled",
            },
        },
    }
    out = parse_trade_update(frame, broker="alpaca-paper")
    assert out is not None
    assert out["state"] == "filled"
    assert out["order_id"] == "abc"
    assert out["avg_fill_price"] == pytest.approx(101.25)
    assert out["filled_quantity"] == 2.0
    assert out["source"] == "alpaca"


def test_trade_update_partial_fill_and_unknown_events():
    base = {"stream": "trade_updates", "data": {"order": {"id": "x", "symbol": "A", "qty": "5", "filled_qty": "2"}}}
    partial = {**base, "data": {**base["data"], "event": "partial_fill"}}
    assert parse_trade_update(partial)["state"] == "partially_filled"
    assert parse_trade_update({**base, "data": {**base["data"], "event": "replaced"}}) is None
    assert trade_update_state("canceled") == "cancelled"


def test_non_trade_frames_are_ignored():
    assert parse_trade_update({"stream": "authorization", "data": {"status": "authorized"}}) is None
    assert parse_trade_update("not-a-dict") is None  # type: ignore[arg-type]


def test_alpaca_without_keys_reports_not_configured_and_never_connects():
    calls = []

    def connect(url):
        calls.append(url)
        raise AssertionError("must not connect without a key")

    stream = AlpacaTradeUpdates(api_key="", secret="", connect=connect)
    assert stream.status()["state"] == "not_configured"
    asyncio.run(stream.run(lambda **_f: None))
    assert calls == []


def test_alpaca_with_keys_uses_the_paper_stream_by_default():
    stream = AlpacaTradeUpdates(api_key="k", secret="s")
    assert stream.status()["state"] == "configured"
    assert stream.stream_url == "wss://paper-api.alpaca.markets/stream"
    live = AlpacaTradeUpdates(api_key="k", secret="s", paper=False)
    assert live.stream_url == "wss://api.alpaca.markets/stream"


class _FakeSocket:
    def __init__(self, frames):
        self.sent = []
        self._frames = list(frames)

    async def send(self, text):
        self.sent.append(json.loads(text))

    def __aiter__(self):
        return self

    async def __anext__(self):
        if not self._frames:
            raise StopAsyncIteration
        return self._frames.pop(0)


class _FakeConnect:
    def __init__(self, socket):
        self.socket = socket

    async def __aenter__(self):
        return self.socket

    async def __aexit__(self, *exc):
        return False


def test_alpaca_run_authenticates_subscribes_and_publishes_fills():
    fill = json.dumps({
        "stream": "trade_updates",
        "data": {
            "event": "fill", "price": "50", "qty": "1", "timestamp": "t",
            "order": {"id": "o1", "symbol": "SPY", "side": "buy", "qty": "1", "filled_qty": "1",
                      "filled_avg_price": "50", "status": "filled"},
        },
    })
    ack = json.dumps([{"stream": "authorization", "data": {"status": "authorized"}}])
    socket = _FakeSocket([ack, fill])
    published = []

    stream = AlpacaTradeUpdates(api_key="k", secret="s", connect=lambda url: _FakeConnect(socket))
    asyncio.run(stream.run(lambda **fields: published.append(fields), max_frames=2))

    assert socket.sent[0] == {"action": "auth", "key": "k", "secret": "s"}
    assert socket.sent[1] == {"action": "listen", "data": {"streams": ["trade_updates"]}}
    assert len(published) == 1
    assert published[0]["state"] == "filled"
    assert published[0]["order_id"] == "o1"


def test_websocket_route_sends_hello_then_pushes_paper_fill(monkeypatch):
    from starlette.websockets import WebSocketDisconnect

    from showme.server import build_app

    monkeypatch.setenv("SHOWME_WS_REQUIRE_ORIGIN", "0")
    monkeypatch.setenv("SHOWME_WS_REQUIRE_TOKEN", "0")
    app = build_app(engine_root=None)
    with TestClient(app) as client:
        with client.websocket_connect("/ws/trading/orders") as socket:
            hello = socket.receive_json()
            assert hello["type"] == "hello"
            assert hello["channel"] == "trading_orders"
            assert hello["alpaca"]["state"] == "not_configured"
            asyncio.run(PaperBroker().submit_order(symbol="QQQ", side="buy", quantity=1, notes="last:400"))
            event = socket.receive_json()
            # End the session from the client and wait for the server to close: the test client cancels
            # the app on exit, so leaving while the handler is still running is a teardown race.
            socket.send_text("bye")
            with pytest.raises(WebSocketDisconnect):
                socket.receive_json()
    assert event["type"] == "order"
    assert event["state"] == "filled"
    assert event["symbol"] == "QQQ"


def test_websocket_route_is_gated_like_the_quote_stream(monkeypatch):
    from starlette.websockets import WebSocketDisconnect

    from showme.server import build_app

    monkeypatch.setenv("SHOWME_WS_REQUIRE_ORIGIN", "1")
    client = TestClient(build_app(engine_root=None))
    with pytest.raises(WebSocketDisconnect) as info:
        with client.websocket_connect("/ws/trading/orders"):
            pass
    assert info.value.code == 1008


def test_hub_stats_counts_subscribers():
    hub = OrderEventHub()

    async def scenario():
        sub = hub.subscribe()
        assert hub.stats()["subscribers"] == 1
        hub.unsubscribe(sub)
        return hub.stats()

    assert asyncio.run(scenario())["subscribers"] == 0


