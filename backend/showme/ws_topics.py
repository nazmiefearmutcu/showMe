"""Connection and message counters for the websocket routes in ``server_routes/websocket.py``.

The stream hub already counts per-symbol channels. This registry covers the
websocket endpoints themselves (``/ws/quote``, ``/ws/market-map`` and ``/ws/crypto-ticker``) so the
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

_MAX_ERROR_CHARS = 240


class _TopicState:
    __slots__ = ("subscribers", "publish_count", "last_publish_at", "error_count", "last_error")

    def __init__(self) -> None:
        self.subscribers = 0
        self.publish_count = 0
        self.last_publish_at: datetime | None = None
        self.error_count = 0
        self.last_error: str | None = None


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
        with self._lock:
            self._state(topic).subscribers += 1

    def disconnect(self, topic: str) -> None:
        with self._lock:
            state = self._state(topic)
            state.subscribers = max(0, state.subscribers - 1)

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
        with self._lock:
            state = self._state(topic)
            state.error_count += 1
            state.last_error = text

    def snapshot(self) -> list[dict[str, Any]]:
        now = self._clock()
        with self._lock:
            rows: list[dict[str, Any]] = []
            for topic in sorted(self._topics):
                state = self._topics[topic]
                last = state.last_publish_at
                age_ms = None
                if last is not None:
                    age_ms = max(0, int((now - last).total_seconds() * 1000))
                rows.append(
                    {
                        "topic": topic,
                        "subscribers": state.subscribers,
                        "publish_count": state.publish_count,
                        "last_publish_at": last.isoformat() if last is not None else None,
                        "last_publish_age_ms": age_ms,
                        "error_count": state.error_count,
                        "last_error": state.last_error,
                    }
                )
            return rows


WS_TOPICS = WebSocketTopics(topics=(TOPIC_QUOTE, TOPIC_MARKET_MAP, TOPIC_CRYPTO_TICKER))
