"""Websocket topic diagnostics for the trading-orders socket and the flowmap sidecar.

Both routes now report into the same registry as /ws/quote, so the developer
data-hub table shows a row for each. Everything runs offline: the order stream
connectors are stubbed and the flowmap feed is an in-memory fake.
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import time
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from showme.flowmap import events, wire
from showme.flowmap.session import FeedHub
from showme.server_routes import AppDeps, flowmap_ws, websocket
from showme.ws_topics import (
    TOPIC_CRYPTO_TICKER,
    TOPIC_FLOWMAP,
    TOPIC_MARKET_MAP,
    TOPIC_QUOTE,
    TOPIC_TRADING_ORDERS,
    WS_TOPICS,
    WebSocketTopics,
)

_ORIGIN = {"origin": "http://localhost:5173"}


def _row(rows: list[dict[str, Any]], topic: str) -> dict[str, Any]:
    matches = [r for r in rows if r["topic"] == topic]
    assert len(matches) == 1, rows
    return matches[0]


def _stats_app() -> FastAPI:
    app = FastAPI()
    websocket.register(app, AppDeps())
    return app


@pytest.fixture
def fresh(monkeypatch):
    """One registry shared by the order socket, the flowmap route and the stats route."""
    reg = WebSocketTopics(
        topics=(TOPIC_QUOTE, TOPIC_MARKET_MAP, TOPIC_CRYPTO_TICKER, TOPIC_TRADING_ORDERS, TOPIC_FLOWMAP)
    )
    monkeypatch.setattr(websocket, "WS_TOPICS", reg)
    monkeypatch.setattr(flowmap_ws, "WS_TOPICS", reg)
    monkeypatch.delenv("SHOWME_AUTH_TOKEN", raising=False)
    monkeypatch.setenv("SHOWME_WS_REQUIRE_ORIGIN", "1")
    monkeypatch.setenv("SHOWME_WS_REQUIRE_TOKEN", "1")
    return reg


def _stub_order_streams(monkeypatch) -> None:
    # The real connectors would open upstream sockets; report them as not configured.
    monkeypatch.setattr(websocket, "_ensure_alpaca_stream", lambda: {"status": "not_configured"})
    monkeypatch.setattr(websocket, "_ensure_binance_stream", lambda: {"status": "not_configured"})


# ── registry and stats route ────────────────────────────────────────────────


def test_real_registry_lists_trading_orders_and_flowmap_rows() -> None:
    topics = {r["topic"] for r in WS_TOPICS.snapshot()}
    assert TOPIC_TRADING_ORDERS == "/ws/trading/orders"
    assert TOPIC_FLOWMAP == "/ws/flowmap"
    assert {TOPIC_TRADING_ORDERS, TOPIC_FLOWMAP} <= topics


def test_stats_route_reports_order_and_flowmap_rows_with_gaps_before_any_traffic(fresh) -> None:
    body = TestClient(_stats_app()).get("/api/stream/stats").json()
    rows = {r["topic"]: r for r in body["websocket_topics"]}
    for topic in (TOPIC_TRADING_ORDERS, TOPIC_FLOWMAP):
        assert topic in rows, rows
        assert rows[topic]["subscribers"] == 0
        assert rows[topic]["last_publish_at"] is None
        assert rows[topic]["last_publish_age_ms"] is None


# ── /ws/trading/orders ──────────────────────────────────────────────────────


def test_trading_orders_rejected_origin_is_recorded(fresh) -> None:
    client = TestClient(_stats_app())
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws/trading/orders"):
            pass
    row = _row(client.get("/api/stream/stats").json()["websocket_topics"], TOPIC_TRADING_ORDERS)
    assert row["error_count"] == 1
    assert row["last_error"] == "rejected: missing Origin header"
    assert row["subscribers"] == 0


def test_trading_orders_bad_token_is_recorded(fresh, monkeypatch) -> None:
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", "expected-token-value")
    client = TestClient(_stats_app())
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws/trading/orders", headers=_ORIGIN):
            pass
    row = _row(client.get("/api/stream/stats").json()["websocket_topics"], TOPIC_TRADING_ORDERS)
    assert row["error_count"] == 1
    assert row["last_error"] == "rejected: missing or invalid token"


def test_trading_orders_stream_startup_failure_is_recorded(fresh, monkeypatch) -> None:
    def _broken_alpaca():
        raise ValueError("alpaca stream failed to start")

    monkeypatch.setattr(websocket, "_ensure_alpaca_stream", _broken_alpaca)
    monkeypatch.setattr(websocket, "_ensure_binance_stream", lambda: {"status": "not_configured"})
    client = TestClient(_stats_app())
    with pytest.raises((ValueError, WebSocketDisconnect)):
        with client.websocket_connect("/ws/trading/orders", headers=_ORIGIN) as ws:
            ws.receive_json()
    row = _row(client.get("/api/stream/stats").json()["websocket_topics"], TOPIC_TRADING_ORDERS)
    assert row["error_count"] == 1
    assert row["last_error"] == "alpaca stream failed to start"
    assert row["subscribers"] == 0


def test_trading_orders_connection_counts_subscriber_and_hello_frame(fresh, monkeypatch) -> None:
    _stub_order_streams(monkeypatch)
    client = TestClient(_stats_app())
    seen: dict[str, Any] = {}
    try:
        with client.websocket_connect("/ws/trading/orders", headers=_ORIGIN) as ws:
            seen["hello"] = ws.receive_json()
            seen["row"] = _row(client.get("/api/stream/stats").json()["websocket_topics"], TOPIC_TRADING_ORDERS)
    except concurrent.futures.CancelledError:
        # TestClient cancels the handler as the socket context closes; the teardown
        # assertion below is what this test checks (same harness note as test_ws_topics.py).
        pass
    # Asserted after the block so a swallowed cancel can never skip these checks.
    assert seen["hello"]["type"] == "hello"
    assert seen["row"]["subscribers"] == 1
    assert seen["row"]["publish_count"] >= 1
    assert seen["row"]["last_publish_at"] is not None

    deadline = time.monotonic() + 5.0
    row = _row(client.get("/api/stream/stats").json()["websocket_topics"], TOPIC_TRADING_ORDERS)
    while time.monotonic() < deadline and row["subscribers"] != 0:
        time.sleep(0.02)
        row = _row(client.get("/api/stream/stats").json()["websocket_topics"], TOPIC_TRADING_ORDERS)
    assert row["subscribers"] == 0


# ── /ws/flowmap ─────────────────────────────────────────────────────────────


class _FakeFeed:
    """Feed double: emits nothing until pushed to; never touches the network."""

    def __init__(self, symbol: str) -> None:
        self.symbol = symbol
        self.synced = True
        self._q: asyncio.Queue = asyncio.Queue()

    def stop(self) -> None:
        return None

    async def events(self):
        while True:
            ev = await self._q.get()
            if ev is None:
                return
            yield ev


async def _canned_backfill(symbol: str, *, max_cols: int, now_ns: int) -> list[dict]:
    minute = 60 * 10**9
    base = 1_752_710_400_000_000_000
    return [
        {
            "t0_ns": base + i * minute,
            "o": 100.0 + i, "h": 102.0 + i, "l": 99.0 + i, "c": 101.0 + i,
            "volume": 100.0 + i, "buy_volume": 60.0, "sell_volume": 40.0 + i,
        }
        for i in range(4)
    ]


def _flow_app() -> TestClient:
    hub = FeedHub(
        feed_factory=lambda symbol: _FakeFeed(symbol),
        backfill_fn=_canned_backfill,
        backfill_max_cols=16,
        max_sessions=2,
    )
    app = FastAPI()
    websocket.register(app, AppDeps())  # serves /api/stream/stats for the assertions
    flowmap_ws.register(app, AppDeps(), hub=hub)
    return TestClient(app)


def test_flowmap_rejected_origin_is_recorded(fresh) -> None:
    client = _flow_app()
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws/flowmap"):
            pass
    row = _row(client.get("/api/stream/stats").json()["websocket_topics"], TOPIC_FLOWMAP)
    assert row["error_count"] == 1
    assert row["last_error"] == "rejected: missing Origin header"


def test_flowmap_connection_counts_subscriber_and_sent_frames(fresh) -> None:
    client = _flow_app()
    subscribe = wire.encode(events.Subscribe(market="crypto", symbol="BTC/USDT", mode="live", band="native"))
    with client.websocket_connect("/ws/flowmap", headers=_ORIGIN) as ws:
        row = _row(client.get("/api/stream/stats").json()["websocket_topics"], TOPIC_FLOWMAP)
        assert row["subscribers"] == 1
        ws.send_bytes(subscribe)
        ws.receive_bytes()
        deadline = time.monotonic() + 5.0
        row = _row(client.get("/api/stream/stats").json()["websocket_topics"], TOPIC_FLOWMAP)
        while time.monotonic() < deadline and row["publish_count"] < 1:
            time.sleep(0.02)
            row = _row(client.get("/api/stream/stats").json()["websocket_topics"], TOPIC_FLOWMAP)
        assert row["publish_count"] >= 1
        assert row["last_publish_at"] is not None

    deadline = time.monotonic() + 5.0
    row = _row(client.get("/api/stream/stats").json()["websocket_topics"], TOPIC_FLOWMAP)
    while time.monotonic() < deadline and row["subscribers"] != 0:
        time.sleep(0.02)
        row = _row(client.get("/api/stream/stats").json()["websocket_topics"], TOPIC_FLOWMAP)
    assert row["subscribers"] == 0
