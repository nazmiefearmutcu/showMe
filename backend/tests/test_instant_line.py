"""INSTANT news rows come from Awareness only, with the standard quality floor."""
from __future__ import annotations

from typing import Any

import pytest

from showme.engine.data_sources.awareness import AwarenessResponse, AwarenessUnavailable
from showme.instant_line import instant_backfill, instant_events, instant_status


class FakeAwareness:
    def __init__(self, data: Any = None, *, error: str | None = None, health: dict | None = None) -> None:
        self.data = data
        self.error = error
        self.health = health
        self.calls: list[tuple[str, dict]] = []

    async def get(self, path: str, params: dict | None = None) -> AwarenessResponse:
        self.calls.append((path, dict(params or {})))
        if self.error is not None:
            raise AwarenessUnavailable(self.error)
        return AwarenessResponse(
            data=self.data,
            meta={"providers": [{"provider": "rss", "status": "live"}], "notes": [], "generated_at": "2026-11-29T10:00:00Z"},
        )

    async def healthz(self) -> dict | None:
        return self.health


def _item(**overrides: Any) -> dict[str, Any]:
    base = {
        "id": "item-1",
        "title": "Fed holds rates, signals cut in March",
        "url": "https://www.reuters.com/markets/fed-holds",
        "publisher_id": "reuters",
        "publisher_name": "Reuters",
        "publisher_tier": 1,
        "publisher_domain": "reuters.com",
        "published_at": "2026-11-29T09:00:00Z",
        "first_seen_at": "2026-11-29T09:01:00Z",
        "summary": "The Federal Reserve held its target range.",
        "quality_label": "standard",
        "quality_score": 0.8,
        "quality_reasons": ["tier-1 publisher"],
        "topics": ["central_bank"],
        "importance": 82,
        "story_id": "story-1",
        "story_size": 3,
        "sentiment": {"label": "neutral", "score": 0.1, "model": "awareness"},
    }
    base.update(overrides)
    return base


@pytest.mark.asyncio
async def test_events_come_from_awareness_news_with_standard_floor():
    fake = FakeAwareness([_item()])
    payload = await instant_events(limit=20, client=fake)

    assert fake.calls == [("/news", {"hours": 48, "limit": 20, "min_quality": "standard", "story": True})]
    assert payload["ok"] is True
    assert payload["transport"] == "awareness"
    assert payload["status"] == "ok"
    row = payload["events"][0]
    assert row["source_name"] == "Reuters"
    assert row["publisher_tier"] == 1
    assert row["official_url"] == row["link"] == "https://www.reuters.com/markets/fed-holds"
    assert row["published_at"] == "2026-11-29T09:00:00Z"
    assert row["quality_label"] == "standard"
    assert row["summary"] == "The Federal Reserve held its target range."
    assert row["priority_score"] is None
    assert row["importance_raw"] == 82.0
    assert row["importance_scale"] == "unverified"
    assert "generated_summary" not in row


@pytest.mark.asyncio
async def test_rows_below_standard_or_unsourced_are_dropped():
    fake = FakeAwareness(
        [
            _item(id="a", quality_label="low"),
            _item(id="b", quality_label=None),
            _item(id="c", url=""),
            _item(id="d", publisher_name="", publisher_id=""),
            _item(id="e", title=""),
            _item(id="f", quality_label="premium"),
            "not-a-dict",
        ]
    )
    payload = await instant_events(client=fake)

    assert [e["id"] for e in payload["events"]] == ["f"]
    assert payload["dropped"] == 6
    assert "6 row(s) dropped" in payload["warning"]


@pytest.mark.asyncio
async def test_empty_awareness_feed_is_reported_as_empty_not_filled():
    payload = await instant_events(client=FakeAwareness([]))
    assert payload["ok"] is True
    assert payload["status"] == "empty"
    assert payload["events"] == []


@pytest.mark.asyncio
async def test_unavailable_awareness_returns_provider_unavailable_with_reason():
    fake = FakeAwareness(error="awareness service is not running at http://127.0.0.1:8086")
    payload = await instant_events(client=fake)

    assert payload["ok"] is False
    assert payload["status"] == "provider_unavailable"
    assert payload["reason"] == "awareness service is not running at http://127.0.0.1:8086"
    assert payload["events"] == []
    assert payload["transport"] == "provider_unavailable"


@pytest.mark.asyncio
async def test_no_local_firehose_or_sqlite_fallback_is_read(monkeypatch, tmp_path):
    # Even with a legacy instant database present, nothing is read from it.
    legacy_db = tmp_path / "instant.db"
    legacy_db.write_bytes(b"not a database")
    monkeypatch.setenv("SHOWME_INSTANT_DB", str(legacy_db))
    monkeypatch.setenv("SHOWME_INSTANT_URL", "http://127.0.0.1:9")
    fake = FakeAwareness(error="awareness service is not running")

    payload = await instant_events(client=fake)

    assert payload["status"] == "provider_unavailable"
    assert payload["events"] == []


@pytest.mark.asyncio
async def test_status_reports_awareness_health_only():
    ok = await instant_status(client=FakeAwareness(health={"status": "ok"}))
    assert ok["ok"] is True and ok["transport"] == "awareness"

    down = await instant_status(client=FakeAwareness(health=None))
    assert down["ok"] is False and down["transport"] == "provider_unavailable"
    assert down["warning"]


@pytest.mark.asyncio
async def test_backfill_rereads_awareness_and_inserts_nothing():
    payload = await instant_backfill(limit=5, client=FakeAwareness([_item(), _item(id="x", quality_label="low")]))
    assert payload["ok"] is True
    assert payload["items_seen"] == 1
    assert payload["items_inserted"] == 0
