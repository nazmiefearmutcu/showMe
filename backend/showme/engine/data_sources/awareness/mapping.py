"""Map awareness records onto the row shapes showme panes render.

News rows keep the legacy keys panes already read (``title``, ``url``/``link``,
``source``, ``published_at``, ``sentiment``, ``sentiment_score``,
``importance_score``) — now filled with real attribution — and add the richer
awareness fields (publisher tier, quality verdict + reasons, story size,
entities, topics, excerpt).
"""

from __future__ import annotations

import math

from typing import Any


RELEVANCE_KEYS = ("class", "market", "promo", "offtopic", "probs", "model")
# summary_source values whose body text belongs to another story item or outlet, not to this row.
BORROWED_SUMMARY_SOURCES = frozenset({"lead", "corroborating"})


def _text_or_none(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text or None


def _int_or_none(value: Any) -> int | None:
    """An integer count, or None when Awareness gave none (bools and text are not counts)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and (not math.isfinite(value) or not value.is_integer()):
        return None  # NaN/inf or a fractional "count" is not a count
    return int(value)


def _relevance(raw: Any) -> dict[str, Any] | None:
    """Awareness relevance verdict for the row, or None when Awareness gave none (the v2 default)."""
    if not isinstance(raw, dict) or not raw:
        return None
    return {key: raw[key] for key in RELEVANCE_KEYS if key in raw}


def _display_summary(item: dict[str, Any], substance: str | None) -> tuple[str | None, str | None, str | None]:
    """``(display_summary, publisher, url)``: a summary is only ever returned with its publisher and url.

    A headline-only row never carries a display summary, and a summary without an attributable
    publisher and url is dropped rather than shown unattributed.
    """
    summary = _text_or_none(item.get("display_summary"))
    publisher = _text_or_none(item.get("display_summary_publisher"))
    url = _text_or_none(item.get("display_summary_url"))
    if substance == "headline" or not (summary and publisher and url):
        return None, None, None
    return summary, publisher, url


def _coord(value: Any, limit: float) -> float | None:
    """A finite WGS84 coordinate within ``limit``, or None. Never a default or a guess."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if number != number or abs(number) > limit:
        return None
    return number


def news_row(item: dict[str, Any]) -> dict[str, Any]:
    sentiment = item.get("sentiment") or {}
    publisher = item.get("publisher_name") or item.get("publisher_id") or ""
    entities = [
        {"type": e.get("type"), "id": e.get("id"), "name": e.get("name"), "confidence": e.get("confidence")}
        for e in (item.get("entities") or [])
        if isinstance(e, dict)
    ]
    substance = _text_or_none(item.get("substance"))
    summary_source = _text_or_none(item.get("summary_source"))
    # A headline-only row is a headline: any body text on it is not shown as a summary or excerpt.
    # A summary borrowed from another story item or outlet (lead, corroborating) is not this row's
    # text, and without its own attribution it must not be shown as if it were.
    headline_only = substance == "headline"
    borrowed = summary_source in BORROWED_SUMMARY_SOURCES
    blank_body = headline_only or borrowed
    display_summary, display_publisher, display_url = _display_summary(item, substance)
    return {
        "id": item.get("id"),
        "title": item.get("title"),
        "url": item.get("url"),
        "link": item.get("url"),
        "source": publisher,
        "publisher": publisher,
        "publisher_id": item.get("publisher_id"),
        "publisher_domain": item.get("publisher_domain"),
        "publisher_tier": item.get("publisher_tier"),
        "author": item.get("author"),
        "published_at": item.get("published_at"),
        "first_seen_at": item.get("first_seen_at"),
        "summary": None if blank_body else item.get("summary"),
        "excerpt": None if blank_body else item.get("excerpt"),
        "substance": substance,
        "summary_source": summary_source,
        "display_summary": display_summary,
        "display_summary_publisher": display_publisher,
        "display_summary_url": display_url,
        "relevance": _relevance(item.get("relevance")),
        "origin_publisher": item.get("origin_publisher"),
        "resolved_from": item.get("resolved_from"),
        "language": item.get("language"),
        "content_type": item.get("content_type"),
        "symbols": list(item.get("symbols") or []),
        "countries": list(item.get("countries") or []),
        "topics": list(item.get("topics") or []),
        "asset_classes": list(item.get("asset_classes") or []),
        "entities": entities,
        "sentiment": sentiment.get("label"),
        "sentiment_score": sentiment.get("score"),
        "sentiment_confidence": sentiment.get("confidence"),
        "sentiment_model": sentiment.get("model"),
        "entity_sentiment": item.get("entity_sentiment") or {},
        "importance_score": item.get("importance"),
        "importance": item.get("importance"),
        "quality_label": item.get("quality_label"),
        "quality_score": item.get("quality_score"),
        "quality_reasons": list(item.get("quality_reasons") or []),
        "story_id": item.get("story_id"),
        "story_size": item.get("story_size") or 1,
        "story_corroboration": _int_or_none(item.get("story_corroboration")),
        "is_paywalled": bool(item.get("is_paywalled")),
        # Coordinates pass through only when the awareness record carries them; absent is null.
        "lat": _coord(item.get("lat"), 90.0),
        "lon": _coord(item.get("lon"), 180.0),
    }


def provider_note_lines(meta: dict[str, Any]) -> list[str]:
    """Human-readable warnings from an awareness envelope's meta block."""
    lines = [str(n) for n in (meta.get("notes") or [])]
    return list(dict.fromkeys(lines))
