"""NSIG window stories for the UI trending board (no network).

The NSIG trending board is built in the UI from ``window_stories`` with the shared feed tag
aggregator, and the change column reads ``previous_counts``. These tests pin the payload shape
and check that counting the compact stories reproduces the backend's own mention counts.
"""

from __future__ import annotations

import asyncio
from collections import Counter
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry, FunctionResult
from showme.engine.data_sources.awareness import AwarenessClient
from showme.engine.functions.misc import poly as poly_module
from showme.engine.functions.news.nsig import NewsSignalsFunction

OK_PROVIDERS = [{"provider": "news.gnews", "status": "ok", "last_ok_at": None, "last_error": None, "items_last_ok": 5}]


def _ts(hours_ago: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(hours=hours_ago)).isoformat()


def _row(
    item_id: str,
    *,
    hours_ago: float,
    symbols: list[str],
    sentiment: str | None = "positive",
    score: float | None = 0.6,
) -> dict[str, Any]:
    sentiment_block: dict[str, Any] | None = None
    if sentiment is not None:
        sentiment_block = {"label": sentiment, "score": score, "confidence": 0.9, "model": "finbert"}
    return {
        "id": item_id,
        "title": f"Headline {item_id}",
        "url": f"https://news.example/{item_id}",
        "publisher_id": "reuters",
        "publisher_name": "Reuters",
        "publisher_tier": 1,
        "published_at": _ts(hours_ago),
        "symbols": symbols,
        "topics": [],
        "countries": [],
        "sentiment": sentiment_block,
        "importance": 60.0,
        "quality_label": "premium",
        "quality_score": 80.0,
        "quality_reasons": [],
        "story_id": f"s-{item_id}",
        "story_size": 1,
        "entities": [],
    }


def _client(rows: list[dict[str, Any]]) -> AwarenessClient:
    def handler(request: httpx.Request) -> httpx.Response:
        body = {
            "data": rows,
            "meta": {
                "generated_at": _ts(0),
                "count": len(rows),
                "providers": OK_PROVIDERS,
                "filters": {},
                "notes": [],
                "feed_health": {"ok": 1, "degraded": 0, "down": 0, "never": 0},
            },
        }
        return httpx.Response(200, json=body)

    return AwarenessClient("http://aw.test", transport=httpx.MockTransport(handler), autostart=False)


def _run(rows: list[dict[str, Any]], **params: Any) -> FunctionResult:
    fn = NewsSignalsFunction(deps=FunctionDeps())
    fn._awareness = _client(rows)  # test seam
    return asyncio.run(fn.execute(**params))


@pytest.fixture(autouse=True)
def _no_markets(monkeypatch: pytest.MonkeyPatch) -> None:
    async def _empty(self: Any, **params: Any) -> FunctionResult:
        return FunctionResult(code="POLY", instrument=None, data={"status": "empty", "markets": []}, sources=[])

    monkeypatch.setattr(poly_module.POLYFunction, "execute", _empty)


def test_nsig_is_registered_under_its_code() -> None:
    assert FunctionRegistry.get("NSIG") is not None


def test_window_stories_carry_normalised_tags_and_tone_inputs() -> None:
    rows = [
        _row("a", hours_ago=2, symbols=["nvda", "NVDA", " amd "], sentiment="Negative", score=0.4),
        _row("b", hours_ago=3, symbols=["AAPL"], sentiment="neutral", score=None),
    ]
    data = _run(rows, hours="24").data
    stories = {s["id"]: s for s in data["window_stories"]}
    assert stories["a"]["symbols"] == ["NVDA", "AMD"]
    assert stories["a"]["sentiment"] == "negative"
    assert stories["a"]["sentiment_score"] == pytest.approx(0.4)
    assert stories["b"]["sentiment_score"] is None
    assert stories["b"]["url"] == "https://news.example/b"


def test_window_stories_exclude_the_previous_window_and_previous_counts_cover_it() -> None:
    rows = [
        _row("now1", hours_ago=1, symbols=["NVDA"]),
        _row("prev1", hours_ago=30, symbols=["NVDA", "TSLA"]),
        _row("prev2", hours_ago=40, symbols=["TSLA"]),
        _row("old", hours_ago=100, symbols=["NVDA"]),
    ]
    data = _run(rows, hours="24").data
    assert [s["id"] for s in data["window_stories"]] == ["now1"]
    assert data["previous_counts"] == {"NVDA": 1, "TSLA": 2}


def test_counting_window_stories_reproduces_the_board_mentions_and_tone() -> None:
    rows = [
        _row("a", hours_ago=2, symbols=["NVDA"], sentiment="positive", score=0.8),
        _row("b", hours_ago=5, symbols=["NVDA", "AMD"], sentiment="negative", score=0.4),
        _row("c", hours_ago=6, symbols=["NVDA"], sentiment="neutral", score=0.0),
        _row("d", hours_ago=7, symbols=["AMD"], sentiment="positive", score=None),
    ]
    data = _run(rows, hours="24").data
    counts: Counter[str] = Counter()
    for story in data["window_stories"]:
        for sym in story["symbols"]:
            counts[sym] += 1
    board = {r["symbol"]: r for r in data["trending"]["rows"]}
    for sym, n in counts.items():
        assert board[sym]["mentions"] == n
    # NVDA tones: +0.8, -0.4, 0.0 -> mean 0.1333; AMD: -0.4 only (the missing score is a gap).
    assert board["NVDA"]["mean_tone"] == pytest.approx((0.8 - 0.4 + 0.0) / 3, abs=1e-3)
    assert board["AMD"]["mean_tone"] == pytest.approx(-0.4, abs=1e-3)
    assert data["previous_counts"] == {}


def test_empty_window_sends_empty_stories_not_invented_rows() -> None:
    data = _run([_row("old", hours_ago=100, symbols=["NVDA"])], hours="24").data
    assert data["window_stories"] == []
    assert data["previous_counts"] == {}
