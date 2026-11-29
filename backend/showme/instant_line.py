"""INSTANT line: the secondary news screen, sourced from Awareness only.

INSTANT used to read a separate local firehose (its own HTTP service and a
SQLite snapshot) and stamp generated summaries and FinBERT sentiment onto it.
That path bypassed the Awareness quality gate, so it is gone. Every news row
now comes from ``GET /v1/markets/news`` with ``min_quality=standard``, mapped by
``mapping.news_row`` so each row carries its publisher, publisher tier, url,
published_at and quality label.

Rules enforced here:
* Rows below ``standard`` quality, or rows without a url, title or publisher,
  are dropped and counted; they never reach the screen.
* No summary is generated. ``summary`` is the Awareness field for that row only.
* When Awareness cannot answer, the result is ``provider_unavailable`` with the
  client's reason. Nothing is read from a local store as a fallback.
"""
from __future__ import annotations

from typing import Any

from showme.engine.data_sources.awareness import (
    AwarenessClient,
    AwarenessUnavailable,
    get_awareness_client,
)
from showme.engine.data_sources.awareness.mapping import news_row

NEWS_SOURCE = "awareness:news"
PROVIDER = "awareness"
MIN_QUALITY = "standard"
WINDOW_HOURS = 48
QUALITY_RANK = {"low": 0, "standard": 1, "premium": 2}


def _client(client: AwarenessClient | None) -> AwarenessClient:
    return client if client is not None else get_awareness_client()


def _meets_floor(row: dict[str, Any]) -> bool:
    label = str(row.get("quality_label") or "").strip().lower()
    rank = QUALITY_RANK.get(label)
    return rank is not None and rank >= QUALITY_RANK[MIN_QUALITY]


def _sourced(row: dict[str, Any]) -> bool:
    return bool(row.get("url") and row.get("title") and row.get("publisher"))


def _importance(row: dict[str, Any]) -> float | None:
    value = row.get("importance_score")
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def event_from_row(row: dict[str, Any]) -> dict[str, Any]:
    """Shape one Awareness news row for the INSTANT pane (sourced fields only)."""
    url = row.get("url")
    return {
        "id": row.get("id"),
        "dedupe_key": row.get("story_id") or row.get("id") or url,
        "source_id": row.get("publisher_id"),
        "source_name": row.get("publisher"),
        "publisher_tier": row.get("publisher_tier"),
        "publisher_domain": row.get("publisher_domain"),
        "official_url": url,
        "link": url,
        "title": row.get("title"),
        "summary": row.get("summary") or None,
        "excerpt": row.get("excerpt") or None,
        # Awareness importance has an unverified scale, so it is not a priority score.
        "priority_score": None,
        "importance_raw": _importance(row),
        "importance_scale": "unverified",
        "priority_label": None,
        "quality_label": row.get("quality_label"),
        "quality_score": row.get("quality_score"),
        "quality_reasons": list(row.get("quality_reasons") or []),
        "matched_keywords": list(row.get("topics") or []),
        "symbols": list(row.get("symbols") or []),
        "countries": list(row.get("countries") or []),
        "sentiment": row.get("sentiment"),
        "sentiment_score": row.get("sentiment_score"),
        "sentiment_model": row.get("sentiment_model"),
        "substance": row.get("substance"),
        "summary_source": row.get("summary_source"),
        "display_summary": row.get("display_summary"),
        "display_summary_publisher": row.get("display_summary_publisher"),
        "display_summary_url": row.get("display_summary_url"),
        "relevance": row.get("relevance"),
        "origin_publisher": row.get("origin_publisher"),
        "resolved_from": row.get("resolved_from"),
        "story_id": row.get("story_id"),
        "story_size": row.get("story_size"),
        "is_paywalled": row.get("is_paywalled"),
        "published_at": row.get("published_at"),
        "fetched_at": row.get("first_seen_at") or row.get("published_at"),
        "source_category": None,
        "source_region": None,
        "calendar_window": None,
        "latency_seconds": None,
    }


def _unavailable(reason: str) -> dict[str, Any]:
    return {
        "ok": False,
        "status": "provider_unavailable",
        "reason": reason,
        "mode": "secondary",
        "primary": False,
        "transport": "provider_unavailable",
        "source": NEWS_SOURCE,
        "events": [],
        "dropped": 0,
        "warning": f"INSTANT news unavailable: {reason}",
        "next_actions": ["Start awareness-markets (SHOWME_AWARENESS_HOME) and retry."],
    }


async def instant_events(limit: int = 100, client: AwarenessClient | None = None) -> dict[str, Any]:
    limit = max(1, min(int(limit), 500))
    try:
        resp = await _client(client).get(
            "/news",
            {"hours": WINDOW_HOURS, "limit": limit, "min_quality": MIN_QUALITY, "story": True},
        )
    except AwarenessUnavailable as exc:
        return _unavailable(exc.reason)

    events: list[dict[str, Any]] = []
    dropped = 0
    for item in resp.data or []:
        if not isinstance(item, dict):
            dropped += 1
            continue
        row = news_row(item)
        if not _sourced(row) or not _meets_floor(row):
            dropped += 1
            continue
        events.append(event_from_row(row))

    warnings = list(resp.notes)
    if dropped:
        warnings.append(f"{dropped} row(s) dropped: below {MIN_QUALITY} quality or missing source fields")
    return {
        "ok": True,
        "status": "ok" if events else "empty",
        "mode": "secondary",
        "primary": False,
        "transport": PROVIDER,
        "source": NEWS_SOURCE,
        "events": events,
        "dropped": dropped,
        "generated_at": resp.generated_at,
        "providers": resp.providers,
        "warning": "; ".join(warnings) if warnings else None,
    }


async def instant_status(client: AwarenessClient | None = None) -> dict[str, Any]:
    health = await _client(client).healthz()
    if health is None:
        reason = "awareness service is not answering /healthz"
        return {
            "ok": False,
            "mode": "secondary",
            "primary": False,
            "transport": "provider_unavailable",
            "source": NEWS_SOURCE,
            "health": {"status": "provider_unavailable", "sources": [], "metrics": {}},
            "performance": {"metrics": {}, "speedups": []},
            "warning": reason,
        }
    return {
        "ok": True,
        "mode": "secondary",
        "primary": False,
        "transport": PROVIDER,
        "source": NEWS_SOURCE,
        "health": {"status": str(health.get("status", "ok")), "sources": [], "metrics": {}},
        "performance": {"metrics": {}, "speedups": []},
        "warning": None,
    }


async def instant_health(client: AwarenessClient | None = None) -> dict[str, Any]:
    status = await instant_status(client)
    return {
        "ok": status["ok"],
        "mode": "secondary",
        "primary": False,
        "transport": status["transport"],
        "health": status.get("health"),
        "warning": status.get("warning"),
    }


async def instant_performance(client: AwarenessClient | None = None) -> dict[str, Any]:
    status = await instant_status(client)
    return {
        "ok": status["ok"],
        "mode": "secondary",
        "primary": False,
        "transport": status["transport"],
        "performance": status.get("performance"),
        "warning": status.get("warning"),
    }


async def instant_backfill(limit: int = 15, client: AwarenessClient | None = None) -> dict[str, Any]:
    """Re-read the Awareness feed. Nothing is ingested locally, so inserted is always 0."""
    limit = max(1, min(int(limit), 50))
    payload = await instant_events(limit=limit, client=client)
    return {
        "ok": payload["ok"],
        "mode": "secondary",
        "transport": payload["transport"],
        "checked_sources": 1,
        "items_seen": len(payload["events"]),
        "items_inserted": 0,
        "items_duplicate": 0,
        "not_modified_sources": 0,
        "warning": payload.get("warning"),
    }
