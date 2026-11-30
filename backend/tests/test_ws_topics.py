"""Websocket topic diagnostics: connections, messages and errors per websocket route.

The quote route is driven through a fake stream hub (no network). Timing uses an
injected clock so the publish age is asserted exactly.
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import time
from datetime import datetime, timedelta, timezone
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from showme.streams import Tick
from showme.ws_topics import TOPIC_MARKET_MAP, TOPIC_QUOTE, WS_TOPICS, WebSocketTopics


def _clock(start: datetime):
    box = {"now": start}

    def now() -> datetime:
        return box["now"]

    now.box = box  # type: ignore[attr-defined]
    return now


def _row(rows: list[dict[str, Any]], topic: str) -> dict[str, Any]:
    matches = [r for r in rows if r["topic"] == topic]
    assert len(matches) == 1, rows
    return matches[0]


# ── registry ────────────────────────────────────────────────────────────────


def test_registry_lists_preregistered_endpoints_with_gaps_not_zeros() -> None:
    reg = WebSocketTopics(topics=(TOPIC_QUOTE, TOPIC_MARKET_MAP), clock=_clock(datetime(2026, 1, 1, tzinfo=timezone.utc)))
    rows = reg.snapshot()
    assert [r["topic"] for r in rows] == [TOPIC_MARKET_MAP, TOPIC_QUOTE]
    for row in rows:
        assert row["subscribers"] == 0
        assert row["publish_count"] == 0
        assert row["last_publish_at"] is None
        assert row["last_publish_age_ms"] is None
        assert row["error_count"] == 0
        assert row["last_error"] is None


def test_connect_and_disconnect_track_open_connections_and_never_go_negative() -> None:
    reg = WebSocketTopics(topics=(TOPIC_QUOTE,))
    reg.connect(TOPIC_QUOTE)
    reg.connect(TOPIC_QUOTE)
    assert _row(reg.snapshot(), TOPIC_QUOTE)["subscribers"] == 2
    reg.disconnect(TOPIC_QUOTE)
    reg.disconnect(TOPIC_QUOTE)
    reg.disconnect(TOPIC_QUOTE)
    assert _row(reg.snapshot(), TOPIC_QUOTE)["subscribers"] == 0


def test_publish_counts_messages_and_reports_age_from_the_backend_clock() -> None:
    clock = _clock(datetime(2026, 1, 1, 12, 0, 0, tzinfo=timezone.utc))
    reg = WebSocketTopics(topics=(TOPIC_QUOTE,), clock=clock)
    reg.publish(TOPIC_QUOTE)
    reg.publish(TOPIC_QUOTE)
    clock.box["now"] = clock.box["now"] + timedelta(milliseconds=2_500)
    row = _row(reg.snapshot(), TOPIC_QUOTE)
    assert row["publish_count"] == 2
    assert row["last_publish_at"] == "2026-01-01T12:00:00+00:00"
    assert row["last_publish_age_ms"] == 2_500


def test_error_keeps_count_and_last_message_and_clips_long_text() -> None:
    reg = WebSocketTopics(topics=(TOPIC_QUOTE,))
    reg.error(TOPIC_QUOTE, "first failure")
    reg.error(TOPIC_QUOTE, "x" * 1_000)
    row = _row(reg.snapshot(), TOPIC_QUOTE)
    assert row["error_count"] == 2
    assert row["last_error"].endswith("…")
    assert len(row["last_error"]) <= 240


def test_unknown_topic_is_registered_on_first_use() -> None:
    reg = WebSocketTopics()
    reg.connect("/ws/other")
    assert _row(reg.snapshot(), "/ws/other")["subscribers"] == 1


def test_module_singleton_covers_both_websocket_routes() -> None:
    topics = {r["topic"] for r in WS_TOPICS.snapshot()}
    assert {TOPIC_QUOTE, TOPIC_MARKET_MAP} <= topics


# ── /api/stream/stats route ─────────────────────────────────────────────────


@pytest.fixture
def fresh_topics(monkeypatch):
    from showme.server_routes import websocket

    reg = WebSocketTopics(topics=(TOPIC_QUOTE, TOPIC_MARKET_MAP))
    monkeypatch.setattr(websocket, "WS_TOPICS", reg)
    return reg


def _app(hub=None):
    from showme.server_routes import AppDeps, websocket

    app = FastAPI()
    websocket.register(app, AppDeps(get_stream_hub=(lambda: hub) if hub is not None else None))
    return app


def test_stats_route_carries_websocket_topics_even_without_a_hub(fresh_topics) -> None:
    client = TestClient(_app(hub=None))
    body = client.get("/api/stream/stats").json()
    assert body["hub_present"] is False
    topics = {r["topic"]: r for r in body["websocket_topics"]}
    assert set(topics) == {TOPIC_QUOTE, TOPIC_MARKET_MAP}
    assert topics[TOPIC_QUOTE]["last_publish_at"] is None


def test_rejected_quote_handshake_is_recorded_as_an_error(fresh_topics, monkeypatch) -> None:
    monkeypatch.delenv("SHOWME_AUTH_TOKEN", raising=False)
    monkeypatch.setenv("SHOWME_WS_REQUIRE_ORIGIN", "1")
    client = TestClient(_app())
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws/quote/BTCUSDT"):
            pass
    row = _row(client.get("/api/stream/stats").json()["websocket_topics"], TOPIC_QUOTE)
    assert row["error_count"] == 1
    assert row["last_error"] == "rejected: missing Origin header"
    assert row["subscribers"] == 0


class _FakeSubscription:
    def __init__(self, queue: asyncio.Queue) -> None:
        self._queue = queue

    async def __aenter__(self) -> asyncio.Queue:
        return self._queue

    async def __aexit__(self, *_exc: Any) -> None:
        return None


class _PrefilledHub:
    def __init__(self, ticks: list[Tick]) -> None:
        self.queue: asyncio.Queue = asyncio.Queue()
        for tick in ticks:
            self.queue.put_nowait(tick)

    async def subscribe(self, _symbol: str) -> _FakeSubscription:
        return _FakeSubscription(self.queue)


def test_quote_connection_counts_subscriber_and_each_sent_tick(fresh_topics, monkeypatch) -> None:
    monkeypatch.delenv("SHOWME_AUTH_TOKEN", raising=False)
    monkeypatch.setenv("SHOWME_WS_REQUIRE_ORIGIN", "1")
    ticks = [Tick(symbol="BTCUSDT", price=60_000.0 + i, source="fake") for i in range(2)]
    hub = _PrefilledHub(ticks)
    client = TestClient(_app(hub=hub))
    origin = {"origin": "http://localhost:5173"}

    with client.websocket_connect("/ws/quote/BTCUSDT", headers=origin) as ws:
        ws.receive_json()
        ws.receive_json()
        open_row = _row(client.get("/api/stream/stats").json()["websocket_topics"], TOPIC_QUOTE)
        assert open_row["subscribers"] == 1

        deadline = time.monotonic() + 5.0
        row = open_row
        while time.monotonic() < deadline and row["publish_count"] < 2:
            time.sleep(0.02)
            row = _row(client.get("/api/stream/stats").json()["websocket_topics"], TOPIC_QUOTE)
        assert row["publish_count"] == 2
        assert row["last_publish_at"] is not None
        assert row["last_publish_age_ms"] is not None and row["last_publish_age_ms"] >= 0

    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        row = _row(client.get("/api/stream/stats").json()["websocket_topics"], TOPIC_QUOTE)
        if row["subscribers"] == 0:
            break
        time.sleep(0.02)
    assert row["subscribers"] == 0
    assert row["publish_count"] == 2


def test_market_map_connection_counts_each_sent_frame(fresh_topics, monkeypatch) -> None:
    # The upstream feed loops are stubbed out so the test never touches the network.
    from showme.market_map_stream import MarketMapStream

    async def _no_upstream(self) -> None:
        return None

    monkeypatch.setattr(MarketMapStream, "_websocket", _no_upstream)
    monkeypatch.setattr(MarketMapStream, "_poll", _no_upstream)
    monkeypatch.delenv("SHOWME_AUTH_TOKEN", raising=False)
    monkeypatch.setenv("SHOWME_WS_REQUIRE_ORIGIN", "1")
    app = _app()
    # A non-empty feed makes subscribe() enqueue one frame straight away.
    app.state.market_map_stream.latest = {"BTC": {"id": "BTC", "ts": 1}}
    origin = {"origin": "http://localhost:5173"}

    deadline = time.monotonic() + 5.0
    # TestClient cancels the handler as soon as the socket context closes, and that
    # cancellation can surface from the handler's teardown. Assertions therefore run
    # on the registry (no HTTP calls while the socket is open) and the tolerated
    # cancellation is the harness's own, not an app error.
    try:
        with TestClient(app) as client, client.websocket_connect("/ws/market-map", headers=origin) as ws:
            ws.receive_json()
            while time.monotonic() < deadline and _row(fresh_topics.snapshot(), TOPIC_MARKET_MAP)["publish_count"] < 1:
                time.sleep(0.01)
            row = _row(fresh_topics.snapshot(), TOPIC_MARKET_MAP)
            assert row["subscribers"] == 1
            assert row["publish_count"] == 1
            assert row["last_publish_at"] is not None
    except concurrent.futures.CancelledError:
        pass
    row = _row(fresh_topics.snapshot(), TOPIC_MARKET_MAP)
    assert row["subscribers"] == 0
