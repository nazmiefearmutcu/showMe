"""Cross-story news signals and per-story velocity, computed from sourced rows only.

Pure functions: no network, and no clock read except the ``now`` argument. Callers pass
the wire items (``story=false`` awareness rows, each carrying its ``story_id``) and the
story rows already shown, so every number traces back to a real item.

Methodology (also returned to the UI as ``METHODOLOGY``):

* Velocity: for each story, count its wire items published in the last 60 minutes
  (``recent``) and in the 60 minutes before that (``prior``). ``rising`` when recent >
  prior, ``falling`` when recent < prior, ``stable`` when equal. A story with no items in
  either window has no velocity entry at all, not a zero.
* Triangulation: a story reported by ``TRIANGULATION_MIN_SOURCES`` or more distinct
  publishers among its wire items in the last two hours. When the wire does not show the
  story, the signal falls back to the collapsed report count (``story_size``), which can
  include several reports from one publisher, and the label says so.
* Keyword spike: a title term that appears in at least ``KEYWORD_SPIKE_MIN_STORIES``
  distinct stories in the last 60 minutes and at least twice as often as in the prior
  60 minutes.
* Velocity spike: a story that is ``rising`` with at least ``VELOCITY_SPIKE_MIN_ITEMS``
  recent items.

Signals are ranked by severity and capped at ``MAX_SIGNALS``.
"""

from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any, Iterable

VELOCITY_WINDOW_MIN = 60
TRIANGULATION_MIN_SOURCES = 3
VELOCITY_SPIKE_MIN_ITEMS = 3
KEYWORD_SPIKE_MIN_STORIES = 3
MAX_SIGNALS = 8

METHODOLOGY = (
    "Velocity compares a story's wire items in the last 60 minutes with the 60 minutes before. "
    "Triangulation counts a story at 3 or more distinct publishers in the wire's last 2 hours; "
    "without wire evidence it uses the collapsed report count and says so. A keyword spike is a title term "
    "in 3 or more stories within 60 minutes, at least twice its prior-hour count. "
    "Only sourced Awareness rows are counted; no model or estimate is used."
)

_STOP = frozenset(
    (
        "about after again against also amid another around as at be been before being "
        "between but by could from has have into its just more most new not now of off on "
        "over said says say than that the their them then there these they this to today "
        "under up was were what when where which while who will with would year years "
        "report reports update"
    ).split()
)
_WORD = re.compile(r"[a-z][a-z0-9&\-]{3,}")


def parse_utc(value: Any) -> datetime | None:
    """ISO-8601 timestamp to an aware UTC datetime; anything unparseable is None."""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _bucket(age_min: float) -> str | None:
    if 0 <= age_min < VELOCITY_WINDOW_MIN:
        return "recent"
    if VELOCITY_WINDOW_MIN <= age_min < 2 * VELOCITY_WINDOW_MIN:
        return "prior"
    return None


def _trend(recent: int, prior: int) -> str:
    if recent > prior:
        return "rising"
    if recent < prior:
        return "falling"
    return "stable"


def wire_covers_prior_hour(items: list[dict[str, Any]], now: datetime, limit: int) -> bool:
    """True when the wire list is complete back to the start of the prior window.

    A list shorter than ``limit`` was not cut, so it is complete. A list at the limit was
    cut by the provider; it is complete only when its oldest timestamp is at or before the
    start of the prior window (the cut keeps the newest items, so every item newer than that
    timestamp is present). Otherwise the prior-hour counts would be understated and every
    story would look as if it were rising.
    """
    if len(items) < limit:
        return True
    times = [t for t in (parse_utc(i.get("published_at")) for i in items if isinstance(i, dict)) if t is not None]
    if not times:
        return False
    oldest_age_min = (now - min(times)).total_seconds() / 60.0
    return oldest_age_min >= 2 * VELOCITY_WINDOW_MIN


def story_velocity(items: Iterable[dict[str, Any]], now: datetime) -> dict[str, dict[str, Any]]:
    """Per story id: ``{"trend", "recent", "prior", "window_min"}``. Stories without items are absent."""
    counts: dict[str, dict[str, int]] = {}
    for item in items:
        if not isinstance(item, dict):
            continue
        story_id = item.get("story_id")
        published = parse_utc(item.get("published_at"))
        if not story_id or published is None:
            continue
        bucket = _bucket((now - published).total_seconds() / 60.0)
        if bucket is None:
            continue
        slot = counts.setdefault(str(story_id), {"recent": 0, "prior": 0})
        slot[bucket] += 1
    return {
        story_id: {
            "trend": _trend(slot["recent"], slot["prior"]),
            "recent": slot["recent"],
            "prior": slot["prior"],
            "window_min": VELOCITY_WINDOW_MIN,
        }
        for story_id, slot in counts.items()
    }


def _publisher_key(item: dict[str, Any]) -> str | None:
    for field in ("publisher_id", "publisher_name", "publisher"):
        value = item.get(field)
        if isinstance(value, str) and value.strip():
            return value.strip().lower()
    return None


def story_publishers(items: Iterable[dict[str, Any]], now: datetime) -> dict[str, int]:
    """Per story id: the number of distinct publishers among its wire items in the last two hours.

    Only items inside the velocity windows count, and only items that name a publisher, so a
    story is never credited with a publisher the wire did not show.
    """
    seen: dict[str, set[str]] = {}
    for item in items:
        if not isinstance(item, dict):
            continue
        story_id = item.get("story_id")
        published = parse_utc(item.get("published_at"))
        publisher = _publisher_key(item)
        if not story_id or published is None or publisher is None:
            continue
        if _bucket((now - published).total_seconds() / 60.0) is None:
            continue
        seen.setdefault(str(story_id), set()).add(publisher)
    return {story_id: len(names) for story_id, names in seen.items()}


def _count(value: Any) -> int:
    """A report count from the provider: a non-numeric or boolean value counts as one report."""
    if isinstance(value, bool):
        return 1
    try:
        return max(1, int(value or 1))
    except (TypeError, ValueError):
        return 1


def _link(url: Any) -> str | None:
    """A story's own http(s) link, or None. Anything else is not offered as a link."""
    if isinstance(url, str) and url.strip().lower().startswith(("http://", "https://")):
        return url.strip()
    return None


def _terms(title: str | None) -> set[str]:
    if not title:
        return set()
    return {w for w in _WORD.findall(title.lower()) if w not in _STOP}


def detect_signals(
    rows: list[dict[str, Any]],
    velocity: dict[str, dict[str, Any]],
    now: datetime,
    publishers: dict[str, int] | None = None,
) -> list[dict[str, Any]]:
    """Ranked cross-story signals over the rows a pane shows. Each carries its evidence ids and links.

    ``publishers`` is the per-story distinct publisher count from the wire (see story_publishers),
    or None when the wire is unavailable or partial; triangulation then uses the report count.
    """
    signals: list[dict[str, Any]] = []
    by_story: dict[str, dict[str, Any]] = {}
    for row in rows:
        sid = row.get("story_id") or row.get("id")
        if sid and str(sid) not in by_story:
            by_story[str(sid)] = row
    url_of = {str(r.get("id")): r.get("url") for r in by_story.values() if r.get("id")}

    for sid, row in by_story.items():
        vel = velocity.get(sid)
        row_link = _link(row.get("url"))
        if vel and vel["trend"] == "rising" and vel["recent"] >= VELOCITY_SPIKE_MIN_ITEMS:
            signals.append(
                {
                    "kind": "velocity_spike",
                    "severity": vel["recent"] * 10 + (vel["recent"] - vel["prior"]),
                    "label": f"{vel['recent']} items in the last hour (was {vel['prior']})",
                    "title": row.get("title"),
                    "evidence": [row.get("id")],
                    "evidence_links": [row_link] if row_link else [],
                    "story_id": sid,
                    "published_at": row.get("published_at"),
                }
            )
        wire_publishers = (publishers or {}).get(sid)
        if wire_publishers is not None:
            sources = wire_publishers
            label = f"Same story from {sources} publishers in the last 2 hours"
        else:
            sources = _count(row.get("story_size"))
            label = f"Same story in {sources} reports (publisher count not known)"
        if sources >= TRIANGULATION_MIN_SOURCES:
            signals.append(
                {
                    "kind": "triangulation",
                    "severity": sources * 5,
                    "label": label,
                    "title": row.get("title"),
                    "evidence": [row.get("id")],
                    "evidence_links": [row_link] if row_link else [],
                    "story_id": sid,
                    "published_at": row.get("published_at"),
                }
            )

    recent_terms: dict[str, set[str]] = {}
    prior_terms: dict[str, set[str]] = {}
    latest: dict[str, str | None] = {}
    for row in by_story.values():
        published = parse_utc(row.get("published_at"))
        if published is None:
            continue
        bucket = _bucket((now - published).total_seconds() / 60.0)
        if bucket is None:
            continue
        target = recent_terms if bucket == "recent" else prior_terms
        for term in _terms(row.get("title")):
            target.setdefault(term, set()).add(str(row.get("id")))
            if bucket == "recent":
                latest.setdefault(term, row.get("published_at"))
    for term, ids in recent_terms.items():
        recent_n = len(ids)
        prior_n = len(prior_terms.get(term, set()))
        if recent_n >= KEYWORD_SPIKE_MIN_STORIES and recent_n >= 2 * max(prior_n, 1):
            signals.append(
                {
                    "kind": "keyword_spike",
                    "severity": recent_n * 8,
                    "label": f"'{term}' in {recent_n} stories in the last hour (was {prior_n})",
                    "title": term,
                    "evidence": sorted(ids),
                    "evidence_links": [
                        link for link in (_link(url_of.get(i)) for i in sorted(ids)) if link
                    ],
                    "story_id": None,
                    "published_at": latest.get(term),
                }
            )

    signals.sort(key=lambda s: -s["severity"])
    return signals[:MAX_SIGNALS]
