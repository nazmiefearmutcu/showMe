"""Refresh and error timing in the websocket topic registry (no network, injected clock)."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from showme.ws_topics import TOPIC_QUOTE, WebSocketTopics


class _Clock:
    def __init__(self, start: datetime) -> None:
        self.now = start

    def __call__(self) -> datetime:
        return self.now

    def advance(self, **kwargs: float) -> None:
        self.now = self.now + timedelta(**kwargs)


def _row(reg: WebSocketTopics, topic: str) -> dict:
    return next(r for r in reg.snapshot() if r["topic"] == topic)


def test_never_touched_endpoint_reports_gaps_not_zero_ages() -> None:
    reg = WebSocketTopics(topics=(TOPIC_QUOTE,), clock=_Clock(datetime(2026, 1, 1, tzinfo=timezone.utc)))
    row = _row(reg, TOPIC_QUOTE)
    assert row["last_refresh_at"] is None
    assert row["last_refresh_age_ms"] is None
    assert row["last_error_age_ms"] is None
    assert row["last_publish_age_ms"] is None


def test_refresh_age_tracks_the_last_connect_or_disconnect() -> None:
    clock = _Clock(datetime(2026, 1, 1, 12, 0, 0, tzinfo=timezone.utc))
    reg = WebSocketTopics(topics=(TOPIC_QUOTE,), clock=clock)
    reg.connect(TOPIC_QUOTE)
    clock.advance(seconds=3)
    assert _row(reg, TOPIC_QUOTE)["last_refresh_age_ms"] == 3_000
    reg.disconnect(TOPIC_QUOTE)
    clock.advance(seconds=1)
    row = _row(reg, TOPIC_QUOTE)
    assert row["last_refresh_age_ms"] == 1_000
    assert row["last_refresh_at"] == "2026-01-01T12:00:03+00:00"


def test_error_sets_error_age_and_refresh_age() -> None:
    clock = _Clock(datetime(2026, 1, 1, 12, 0, 0, tzinfo=timezone.utc))
    reg = WebSocketTopics(topics=(TOPIC_QUOTE,), clock=clock)
    reg.error(TOPIC_QUOTE, "rejected: Origin not in allowlist")
    clock.advance(seconds=2)
    row = _row(reg, TOPIC_QUOTE)
    assert row["last_error"] == "rejected: Origin not in allowlist"
    assert row["last_error_age_ms"] == 2_000
    assert row["last_refresh_age_ms"] == 2_000


def test_publish_does_not_count_as_a_refresh() -> None:
    clock = _Clock(datetime(2026, 1, 1, 12, 0, 0, tzinfo=timezone.utc))
    reg = WebSocketTopics(topics=(TOPIC_QUOTE,), clock=clock)
    reg.publish(TOPIC_QUOTE)
    clock.advance(seconds=5)
    row = _row(reg, TOPIC_QUOTE)
    assert row["last_publish_age_ms"] == 5_000
    assert row["last_refresh_at"] is None
    assert row["last_error_age_ms"] is None
