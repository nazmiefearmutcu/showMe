"""Volume-spike baseline coverage for news alerts (pure functions, no network).

A truncated scan page is only trusted for its span when its publish times really run newest first.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from showme.engine.services import news_monitors

NOW = datetime(2026, 11, 29, 12, 0, tzinfo=timezone.utc)


def _at(hours_ago: float) -> str:
    return (NOW - timedelta(hours=hours_ago)).isoformat().replace("+00:00", "Z")


def test_complete_feed_covers_the_full_baseline() -> None:
    rows = [{"published_at": _at(0.5)}, {"published_at": _at(20)}]
    assert news_monitors.baseline_hours_covered(rows, now=NOW, truncated=False) == 23.0


def test_truncated_newest_first_page_covers_back_to_its_oldest_story() -> None:
    # Current window starts at 11:00; the oldest story is 02:00, so 9 hours of baseline are covered.
    rows = [{"published_at": _at(0.2)}, {"published_at": _at(4)}, {"published_at": _at(10)}]
    assert news_monitors.baseline_hours_covered(rows, now=NOW, truncated=True) == 9.0


def test_truncated_page_that_is_not_newest_first_claims_no_baseline() -> None:
    # The same stories in arbitrary order: coverage cannot be read from them, so nothing is claimed.
    rows = [{"published_at": _at(4)}, {"published_at": _at(0.2)}, {"published_at": _at(10)}]
    assert news_monitors.baseline_hours_covered(rows, now=NOW, truncated=True) == 0.0


def test_truncated_page_without_publish_times_claims_no_baseline() -> None:
    rows = [{"published_at": None}, {}]
    assert news_monitors.baseline_hours_covered(rows, now=NOW, truncated=True) == 0.0


def test_truncated_page_coverage_never_exceeds_the_baseline() -> None:
    rows = [{"published_at": _at(0.2)}, {"published_at": _at(40)}]
    assert news_monitors.baseline_hours_covered(rows, now=NOW, truncated=True) == 23.0
