"""NALRT cross-story signals: the alert handler ranks signals over its rows and the wire.

Awareness is mocked with an httpx.MockTransport (no network). The wire call (story=false)
must be made first so the alert request stays the last call, the same contract NI and TOP keep.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.data_sources.awareness import AwarenessClient
from showme.engine.functions.news.nalrt import NewsAlertFunction


def _iso(minutes_ago: float) -> str:
    stamp = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
    return stamp.strftime("%Y-%m-%dT%H:%M:%SZ")


def _row(item_id: str, story_id: str, story_size: int, importance: float, minutes_ago: float = 5) -> dict[str, Any]:
    return {
        "id": item_id,
        "title": f"Headline {item_id}",
        "url": f"https://www.cnbc.com/{item_id}",
        "publisher_id": "cnbc",
        "publisher_name": "CNBC",
        "publisher_domain": "cnbc.com",
        "publisher_tier": 2,
        "published_at": _iso(minutes_ago),
        "summary": "Summary.",
        "symbols": [],
        "topics": ["central_bank"],
        "sentiment": {"label": "negative", "score": -0.5, "confidence": 0.9, "model": "finbert:ProsusAI/finbert"},
        "importance": importance,
        "quality_label": "premium",
        "quality_score": 80.0,
        "quality_reasons": [],
        "story_id": story_id,
        "story_size": story_size,
        "entities": [],
    }


def _envelope(data: Any) -> tuple[int, dict[str, Any]]:
    return 200, {
        "data": data,
        "meta": {
            "generated_at": _iso(0),
            "count": len(data),
            "providers": [{"provider": "news.gnews", "status": "ok", "last_ok_at": None, "last_error": None, "items_last_ok": 5}],
            "filters": {},
            "notes": [],
            "feed_health": {"ok": 3, "degraded": 0, "down": 0, "never": 0},
        },
    }


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


def _client(alerts: list[dict[str, Any]], wire: list[dict[str, Any]]) -> tuple[AwarenessClient, list[httpx.Request]]:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        assert request.url.path == "/v1/markets/news", request.url.path
        is_wire = request.url.params.get("story") == "false"
        status, body = _envelope(wire if is_wire else alerts)
        return httpx.Response(status, json=body)

    client = AwarenessClient("http://aw.test", transport=httpx.MockTransport(handler), autostart=False)
    return client, seen


def _fn(client: AwarenessClient) -> NewsAlertFunction:
    fn = NewsAlertFunction(deps=FunctionDeps())
    fn._awareness = client  # test seam
    return fn


def test_nalrt_is_registered_in_the_function_registry() -> None:
    assert FunctionRegistry.get("NALRT") is not None


def test_nalrt_ranks_triangulation_and_velocity_signals_over_its_alerts() -> None:
    alerts = [
        _row("a1", "s1", story_size=3, importance=90.0),
        _row("a2", "s2", story_size=1, importance=75.0),
    ]
    # Four wire items for s2 in the last hour and none before: a rising story with 3+ recent items.
    wire = [_row(f"w{i}", "s2", story_size=1, importance=60.0, minutes_ago=10 + i) for i in range(4)]
    client, seen = _client(alerts, wire)

    result = _run(_fn(client).execute(hours="6", min_importance="70"))

    # The wire request is made before the alert request, so the alert request is the last one.
    assert seen[0].url.params["story"] == "false"
    assert float(seen[-1].url.params["min_importance"]) == 70.0
    assert result.data["status"] == "ok"

    kinds = [s["kind"] for s in result.data["signals"]]
    assert "triangulation" in kinds
    assert "velocity_spike" in kinds
    velocity = next(s for s in result.data["signals"] if s["kind"] == "velocity_spike")
    assert velocity["evidence"] == ["a2"]
    assert velocity["story_id"] == "s2"
    triangulation = next(s for s in result.data["signals"] if s["kind"] == "triangulation")
    assert triangulation["evidence"] == ["a1"]

    meta = result.data["signals_meta"]
    assert meta["velocity_available"] is True
    assert meta["wire_items"] == 4
    assert meta["methodology"]


def test_nalrt_signal_list_is_empty_not_invented_when_nothing_qualifies() -> None:
    alerts = [_row("a1", "s1", story_size=1, importance=90.0)]
    client, _ = _client(alerts, wire=[])
    result = _run(_fn(client).execute())
    assert result.data["status"] == "ok"
    assert result.data["signals"] == []
    # An empty but complete wire gives no velocity entries (absent, never a zero trend).
    assert result.data["signals_meta"]["velocity_available"] is True
    assert result.data["signals_meta"]["wire_items"] == 0
    assert all("velocity" not in row or row["velocity"] is None for row in result.data["rows"])
