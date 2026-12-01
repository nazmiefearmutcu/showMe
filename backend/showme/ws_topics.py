"""Connection and message counters for the websocket routes in ``server_routes/websocket.py``.

The stream hub already counts per-symbol channels. This registry covers the
websocket endpoints themselves (``/ws/quote``, ``/ws/market-map``, ``/ws/crypto-ticker``,
``/ws/trading/orders`` and the ``/ws/flowmap`` sidecar) so the
developer diagnostics table can show open connections, messages sent, the
last send and the last error for each endpoint. Everything is measured by the
backend clock; an endpoint that has never sent a message reports a null
``last_publish_at`` (a gap), never a zero age.
"""
from __future__ import annotations

import threading
from collections.abc import Callable, Iterable
from datetime import datetime, timezone
from typing import Any

TOPIC_QUOTE = "/ws/quote"
TOPIC_MARKET_MAP = "/ws/market-map"
TOPIC_CRYPTO_TICKER = "/ws/crypto-ticker"
TOPIC_TRADING_ORDERS = "/ws/trading/orders"
TOPIC_FLOWMAP = "/ws/flowmap"

_MAX_ERROR_CHARS = 240


def _age_ms(now: datetime, at: datetime | None) -> int | None:
    """Milliseconds from ``at`` to ``now`` on the backend clock; None (a gap) when never recorded."""
    if at is None:
        return None
    return max(0, int((now - at).total_seconds() * 1000))


class _TopicState:
    __slots__ = (
        "subscribers",
        "publish_count",
        "last_publish_at",
        "error_count",
        "last_error",
        "last_error_at",
        "last_refresh_at",
    )

    def __init__(self) -> None:
        self.subscribers = 0
        self.publish_count = 0
        self.last_publish_at: datetime | None = None
        self.error_count = 0
        self.last_error: str | None = None
        self.last_error_at: datetime | None = None
        # Last connection-state change: a connect, a disconnect or an error.
        self.last_refresh_at: datetime | None = None


class WebSocketTopics:
    """Thread-safe counters keyed by websocket route."""

    def __init__(
        self,
        topics: Iterable[str] = (),
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self._lock = threading.Lock()
        self._clock = clock or (lambda: datetime.now(timezone.utc))
        self._topics: dict[str, _TopicState] = {}
        for topic in topics:
            self._topics[topic] = _TopicState()

    def _state(self, topic: str) -> _TopicState:
        state = self._topics.get(topic)
        if state is None:
            state = _TopicState()
            self._topics[topic] = state
        return state

    def connect(self, topic: str) -> None:
        now = self._clock()
        with self._lock:
            state = self._state(topic)
            state.subscribers += 1
            state.last_refresh_at = now

    def disconnect(self, topic: str) -> None:
        now = self._clock()
        with self._lock:
            state = self._state(topic)
            state.subscribers = max(0, state.subscribers - 1)
            state.last_refresh_at = now

    def publish(self, topic: str) -> None:
        now = self._clock()
        with self._lock:
            state = self._state(topic)
            state.publish_count += 1
            state.last_publish_at = now

    def error(self, topic: str, message: str) -> None:
        text = (message or "").strip() or "error"
        if len(text) > _MAX_ERROR_CHARS:
            text = text[: _MAX_ERROR_CHARS - 1] + "…"
        now = self._clock()
        with self._lock:
            state = self._state(topic)
            state.error_count += 1
            state.last_error = text
            state.last_error_at = now
            state.last_refresh_at = now

    def snapshot(self) -> list[dict[str, Any]]:
        now = self._clock()
        with self._lock:
            rows: list[dict[str, Any]] = []
            for topic in sorted(self._topics):
                state = self._topics[topic]
                last = state.last_publish_at
                refresh = state.last_refresh_at
                rows.append(
                    {
                        "topic": topic,
                        "subscribers": state.subscribers,
                        "publish_count": state.publish_count,
                        "last_publish_at": last.isoformat() if last is not None else None,
                        "last_publish_age_ms": _age_ms(now, last),
                        "last_refresh_at": refresh.isoformat() if refresh is not None else None,
                        "last_refresh_age_ms": _age_ms(now, refresh),
                        "error_count": state.error_count,
                        "last_error": state.last_error,
                        "last_error_age_ms": _age_ms(now, state.last_error_at),
                    }
                )
            return rows


WS_TOPICS = WebSocketTopics(
    topics=(
        TOPIC_QUOTE,
        TOPIC_MARKET_MAP,
        TOPIC_CRYPTO_TICKER,
        TOPIC_TRADING_ORDERS,
        TOPIC_FLOWMAP,
    )
)
