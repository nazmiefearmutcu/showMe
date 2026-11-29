"""Review fixes for cross-story signals: publisher-based triangulation, evidence links, robust counts.

Network-free: every input is a fixture; the clock is the fixed NOW.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from showme.engine.services import news_signals

NOW = datetime(2026, 11, 29, 12, 0, tzinfo=timezone.utc)


def _ts(minutes_ago: float) -> str:
    return (NOW - timedelta(minutes=minutes_ago)).isoformat().replace("+00:00", "Z")


def _wire(story_id: str, publisher: str | None, minutes_ago: float) -> dict[str, Any]:
    item: dict[str, Any] = {"id": f"{story_id}-{publisher}-{minutes_ago}", "story_id": story_id, "published_at": _ts(minutes_ago)}
    if publisher is not None:
        item["publisher_id"] = publisher
    return item


def _row(row_id: str, *, story_size: Any = 1, url: str | None = None, minutes_ago: float = 20) -> dict[str, Any]:
    return {
        "id": row_id,
        "story_id": row_id,
        "title": f"Headline {row_id}",
        "published_at": _ts(minutes_ago),
        "story_size": story_size,
        "url": url,
    }


def test_triangulation_counts_distinct_publishers_not_reports() -> None:
    # Four reports, but only two publishers: no triangulation when the wire shows the story.
    rows = [_row("a", story_size=4)]
    wire = [
        _wire("a", "reuters", 10),
        _wire("a", "reuters", 15),
        _wire("a", "reuters", 25),
        _wire("a", "ap", 30),
    ]
    vel = news_signals.story_velocity(wire, NOW)
    pubs = news_signals.story_publishers(wire, NOW)
    assert pubs == {"a": 2}
    sigs = news_signals.detect_signals(rows, vel, NOW, pubs)
    assert "triangulation" not in [s["kind"] for s in sigs]


def test_triangulation_fires_on_three_distinct_publishers_in_the_wire() -> None:
    rows = [_row("a", story_size=1)]
    wire = [_wire("a", "reuters", 10), _wire("a", "ap", 20), _wire("a", "bbc", 90)]
    pubs = news_signals.story_publishers(wire, NOW)
    tri = [s for s in news_signals.detect_signals(rows, news_signals.story_velocity(wire, NOW), NOW, pubs) if s["kind"] == "triangulation"]
    assert len(tri) == 1
    assert tri[0]["label"] == "Same story from 3 publishers in the last 2 hours"


def test_items_without_a_publisher_never_add_one() -> None:
    wire = [_wire("a", None, 10), _wire("a", None, 20), _wire("a", "ap", 30)]
    assert news_signals.story_publishers(wire, NOW) == {"a": 1}


def test_publishers_outside_the_two_hour_window_are_not_counted() -> None:
    wire = [_wire("a", "reuters", 10), _wire("a", "ap", 200), _wire("a", "bbc", 300)]
    assert news_signals.story_publishers(wire, NOW) == {"a": 1}


def test_fallback_to_reports_is_labelled_and_non_numeric_counts_are_one() -> None:
    rows = [_row("a", story_size="many"), _row("b", story_size=3)]
    sigs = news_signals.detect_signals(rows, {}, NOW)
    tri = [s for s in sigs if s["kind"] == "triangulation"]
    assert [s["evidence"] for s in tri] == [["b"]]
    assert tri[0]["label"] == "Same story in 3 reports (publisher count not known)"


def test_boolean_report_count_is_one_not_true() -> None:
    rows = [_row("a", story_size=True)]
    assert news_signals.detect_signals(rows, {}, NOW) == []


def test_signals_carry_http_evidence_links_and_drop_other_schemes() -> None:
    rows = [
        _row("a", story_size=3, url="https://news.example.com/a"),
        _row("b", story_size=3, url="javascript:alert(1)"),
    ]
    sigs = news_signals.detect_signals(rows, {}, NOW)
    by_evidence = {tuple(s["evidence"]): s for s in sigs if s["kind"] == "triangulation"}
    assert by_evidence[("a",)]["evidence_links"] == ["https://news.example.com/a"]
    assert by_evidence[("b",)]["evidence_links"] == []


def test_keyword_spike_lists_a_link_per_evidence_story_that_has_one() -> None:
    rows = [
        {"id": "k1", "story_id": "k1", "title": "Tariff threat hits chipmakers", "published_at": _ts(5), "url": "https://x.example/1"},
        {"id": "k2", "story_id": "k2", "title": "New tariff deadline announced", "published_at": _ts(10), "url": None},
        {"id": "k3", "story_id": "k3", "title": "Tariff talks resume", "published_at": _ts(15), "url": "https://x.example/3"},
    ]
    sigs = [s for s in news_signals.detect_signals(rows, {}, NOW) if s["kind"] == "keyword_spike"]
    tariff = next(s for s in sigs if s["title"] == "tariff")
    assert tariff["evidence"] == ["k1", "k2", "k3"]
    assert tariff["evidence_links"] == ["https://x.example/1", "https://x.example/3"]


def test_velocity_spike_carries_its_row_link() -> None:
    rows = [_row("v", url="https://news.example.com/v")]
    vel = {"v": {"trend": "rising", "recent": 4, "prior": 1, "window_min": 60}}
    spike = next(s for s in news_signals.detect_signals(rows, vel, NOW) if s["kind"] == "velocity_spike")
    assert spike["evidence_links"] == ["https://news.example.com/v"]
