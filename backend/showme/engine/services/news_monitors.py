"""Keyword monitors and news alert state for the awareness news panes.

A monitor is a user-defined label, a keyword list and a theme colour. The scanner matches
every story in the awareness news window (24h) against the enabled monitors. A match is
stored once per (monitor, story) in SQLite, so the same story never produces a second hit row
or a second alert.

Alerts come from three sources, each with a per-type toggle:

* ``monitor``: a monitor keyword matched a story that is fresh (published within the age cutoff).
* ``critical``: a story whose awareness importance is 85 or higher and that is fresh.
* ``volume``: a topic whose story count in the last hour clears a floor and is several times
  its average hourly count over the preceding 23 hours.

The age cutoff (default one hour) keeps the first scan after launch from flooding the user
with old stories; old stories still show as monitor hits in the panes, they just do not alert.
Every alert carries a stable dedupe key (story id, monitor id, or topic and hour), so a repeat
scan never re-delivers it. Delivered alerts are kept in SQLite and listed in NALRT.

Nothing here invents numbers: a missing published time means the story is not fresh, and a
provider that cannot answer returns ``provider_unavailable`` without alerts.
"""

from __future__ import annotations

import re
import sqlite3
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable

from showme.app_paths import runtime_path
from showme.persistence_helpers import open_sqlite

PALETTE: tuple[str, ...] = ("accent", "positive", "negative", "warn")
MAX_KEYWORDS = 12
MAX_KEYWORD_LEN = 60
MAX_LABEL_LEN = 80
CRITICAL_IMPORTANCE = 85.0
SCAN_WINDOW_HOURS = 24
SPIKE_WINDOW_HOURS = 1
SPIKE_BASELINE_HOURS = 23
SPIKE_MIN_COUNT = 5
SPIKE_FACTOR = 3.0
# The scan asks awareness for at most this many stories (newest first). A full page means older
# stories may be missing, so the spike baseline is limited to the span the page really reaches.
SCAN_LIMIT = 200
HIT_RETENTION_DAYS = 14
DEFAULT_SETTINGS: dict[str, Any] = {
    "monitor_hits": True,
    "critical": True,
    "volume_spikes": True,
    "max_age_hours": 1,
}
MAX_AGE_RANGE = (1, 24)


def _db_file():
    return runtime_path("news_monitors.sqlite")


def _db() -> sqlite3.Connection:
    con = open_sqlite(_db_file())
    con.row_factory = sqlite3.Row
    con.executescript(
        """
        CREATE TABLE IF NOT EXISTS news_monitors (
            monitor_id  TEXT PRIMARY KEY,
            label       TEXT NOT NULL,
            keywords    TEXT NOT NULL,
            color       TEXT NOT NULL,
            enabled     INTEGER NOT NULL DEFAULT 1,
            created_utc TEXT NOT NULL,
            updated_utc TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS news_monitor_hits (
            monitor_id    TEXT NOT NULL,
            story_id      TEXT NOT NULL,
            title         TEXT,
            url           TEXT,
            source        TEXT,
            published_utc TEXT,
            matched       TEXT NOT NULL,
            hit_utc       TEXT NOT NULL,
            PRIMARY KEY (monitor_id, story_id)
        );
        CREATE TABLE IF NOT EXISTS news_alerts (
            dedupe_key  TEXT PRIMARY KEY,
            kind        TEXT NOT NULL,
            story_id    TEXT,
            monitor_id  TEXT,
            title       TEXT NOT NULL,
            detail      TEXT NOT NULL,
            severity    TEXT,
            created_utc TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS news_alert_settings (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        """
    )
    con.commit()
    return con


def _now(now: datetime | None = None) -> datetime:
    return (now or datetime.now(timezone.utc)).astimezone(timezone.utc)


def _iso(now: datetime) -> str:
    return now.replace(microsecond=0).isoformat()


def parse_utc(value: Any) -> datetime | None:
    """ISO-8601 text to an aware UTC datetime; None when missing or unreadable."""
    if not value or not isinstance(value, str):
        return None
    text = value.strip().replace("Z", "+00:00")
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


# ------------------------------------------------------------------ keywords


def normalise_keywords(raw: Any) -> list[str]:
    """Clean a keyword list (or comma-separated text): trimmed, lower-cased, de-duplicated.

    Raises ``ValueError`` when no usable keyword is left.
    """
    if raw is None:
        items: list[Any] = []
    elif isinstance(raw, str):
        items = raw.split(",")
    else:
        items = list(raw)
    out: list[str] = []
    for item in items:
        text = re.sub(r"\s+", " ", str(item or "")).strip().lower()
        if not text:
            continue
        if len(text) > MAX_KEYWORD_LEN:
            raise ValueError(f"keyword longer than {MAX_KEYWORD_LEN} characters")
        if text not in out:
            out.append(text)
    if not out:
        raise ValueError("at least one keyword is required")
    if len(out) > MAX_KEYWORDS:
        raise ValueError(f"at most {MAX_KEYWORDS} keywords per monitor")
    return out


def _keyword_pattern(keyword: str) -> re.Pattern[str]:
    return re.compile(rf"(?<!\w){re.escape(keyword)}(?!\w)", re.IGNORECASE)


def match_keywords(text: str, keywords: Iterable[str]) -> list[str]:
    """Keywords found in ``text`` as whole words or phrases, case-insensitive, in keyword order."""
    haystack = text or ""
    return [kw for kw in keywords if kw and _keyword_pattern(kw).search(haystack)]


def story_text(row: dict[str, Any]) -> str:
    return " ".join(
        str(row.get(key) or "") for key in ("title", "summary", "excerpt")
    ).strip()


# ------------------------------------------------------------------ monitors


def _monitor_row(row: sqlite3.Row) -> dict[str, Any]:
    keywords = [kw for kw in str(row["keywords"]).split("\n") if kw]
    return {
        "id": row["monitor_id"],
        "label": row["label"],
        "keywords": keywords,
        "color": row["color"],
        "enabled": bool(row["enabled"]),
        "created_utc": row["created_utc"],
        "updated_utc": row["updated_utc"],
    }


def _clean_label(label: Any) -> str:
    text = re.sub(r"\s+", " ", str(label or "")).strip()
    if not text:
        raise ValueError("label is required")
    return text[:MAX_LABEL_LEN]


def _next_color(con: sqlite3.Connection) -> str:
    used = [r[0] for r in con.execute("SELECT color FROM news_monitors WHERE enabled=1").fetchall()]
    counts = {c: used.count(c) for c in PALETTE}
    return min(PALETTE, key=lambda c: (counts[c], PALETTE.index(c)))


def list_monitors() -> list[dict[str, Any]]:
    with _db() as con:
        rows = con.execute("SELECT * FROM news_monitors ORDER BY created_utc, monitor_id").fetchall()
    return [_monitor_row(r) for r in rows]


def create_monitor(
    label: Any,
    keywords: Any,
    *,
    color: str | None = None,
    enabled: bool = True,
    now: datetime | None = None,
) -> dict[str, Any]:
    clean_label = _clean_label(label)
    clean_keywords = normalise_keywords(keywords)
    stamp = _iso(_now(now))
    monitor_id = uuid.uuid4().hex[:12]
    with _db() as con:
        chosen = color if color in PALETTE else _next_color(con)
        con.execute(
            "INSERT INTO news_monitors (monitor_id, label, keywords, color, enabled, created_utc, updated_utc) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (monitor_id, clean_label, "\n".join(clean_keywords), chosen, 1 if enabled else 0, stamp, stamp),
        )
        con.commit()
    return get_monitor(monitor_id) or {}


def get_monitor(monitor_id: str) -> dict[str, Any] | None:
    with _db() as con:
        row = con.execute("SELECT * FROM news_monitors WHERE monitor_id=?", (monitor_id,)).fetchone()
    return _monitor_row(row) if row else None


def update_monitor(
    monitor_id: str,
    *,
    label: Any = None,
    keywords: Any = None,
    color: str | None = None,
    enabled: bool | None = None,
    now: datetime | None = None,
) -> dict[str, Any] | None:
    """Patch the given fields; None when the monitor does not exist."""
    current = get_monitor(monitor_id)
    if current is None:
        return None
    new_label = _clean_label(label) if label is not None else current["label"]
    new_keywords = normalise_keywords(keywords) if keywords is not None else current["keywords"]
    new_color = color if color in PALETTE else current["color"]
    new_enabled = current["enabled"] if enabled is None else bool(enabled)
    with _db() as con:
        con.execute(
            "UPDATE news_monitors SET label=?, keywords=?, color=?, enabled=?, updated_utc=? WHERE monitor_id=?",
            (
                new_label,
                "\n".join(new_keywords),
                new_color,
                1 if new_enabled else 0,
                _iso(_now(now)),
                monitor_id,
            ),
        )
        con.commit()
    return get_monitor(monitor_id)


def delete_monitor(monitor_id: str) -> bool:
    with _db() as con:
        cur = con.execute("DELETE FROM news_monitors WHERE monitor_id=?", (monitor_id,))
        con.execute("DELETE FROM news_monitor_hits WHERE monitor_id=?", (monitor_id,))
        con.commit()
    return cur.rowcount > 0


# ------------------------------------------------------------------ hits and alerts


def record_hit(
    monitor_id: str,
    story: dict[str, Any],
    matched: list[str],
    *,
    now: datetime | None = None,
) -> bool:
    """Store one (monitor, story) match. True only when the row is new."""
    with _db() as con:
        cur = con.execute(
            "INSERT OR IGNORE INTO news_monitor_hits "
            "(monitor_id, story_id, title, url, source, published_utc, matched, hit_utc) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                monitor_id,
                str(story.get("id")),
                story.get("title"),
                story.get("url") or story.get("link"),
                story.get("publisher") or story.get("source"),
                story.get("published_at"),
                "\n".join(matched),
                _iso(_now(now)),
            ),
        )
        con.commit()
    return cur.rowcount == 1


def hits_in_window(hours: int = SCAN_WINDOW_HOURS, *, now: datetime | None = None) -> dict[str, list[dict[str, Any]]]:
    """Hits of enabled monitors recorded in the last ``hours``, grouped by story id."""
    cutoff = _iso(_now(now) - timedelta(hours=hours))
    with _db() as con:
        rows = con.execute(
            "SELECT h.*, m.label, m.color FROM news_monitor_hits h "
            "JOIN news_monitors m ON m.monitor_id = h.monitor_id "
            "WHERE m.enabled = 1 AND h.hit_utc >= ? ORDER BY h.hit_utc DESC",
            (cutoff,),
        ).fetchall()
    by_story: dict[str, list[dict[str, Any]]] = {}
    for r in rows:
        by_story.setdefault(r["story_id"], []).append(
            {
                "monitor_id": r["monitor_id"],
                "label": r["label"],
                "color": r["color"],
                "matched": [kw for kw in str(r["matched"]).split("\n") if kw],
                "hit_utc": r["hit_utc"],
            }
        )
    return by_story


def prune_hits(*, now: datetime | None = None) -> int:
    cutoff = _iso(_now(now) - timedelta(days=HIT_RETENTION_DAYS))
    with _db() as con:
        cur = con.execute("DELETE FROM news_monitor_hits WHERE hit_utc < ?", (cutoff,))
        con.commit()
    return cur.rowcount


def add_alert(
    dedupe_key: str,
    *,
    kind: str,
    title: str,
    detail: str,
    story_id: str | None = None,
    monitor_id: str | None = None,
    severity: str | None = None,
    now: datetime | None = None,
) -> bool:
    """Record a delivered alert. True only the first time ``dedupe_key`` is seen."""
    with _db() as con:
        cur = con.execute(
            "INSERT OR IGNORE INTO news_alerts "
            "(dedupe_key, kind, story_id, monitor_id, title, detail, severity, created_utc) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (dedupe_key, kind, story_id, monitor_id, title[:300], detail[:400], severity, _iso(_now(now))),
        )
        con.commit()
    return cur.rowcount == 1


def list_alerts(limit: int = 50) -> list[dict[str, Any]]:
    with _db() as con:
        rows = con.execute(
            "SELECT * FROM news_alerts ORDER BY created_utc DESC, dedupe_key LIMIT ?",
            (max(1, min(int(limit), 200)),),
        ).fetchall()
    return [
        {
            "dedupe_key": r["dedupe_key"],
            "kind": r["kind"],
            "story_id": r["story_id"],
            "monitor_id": r["monitor_id"],
            "title": r["title"],
            "detail": r["detail"],
            "severity": r["severity"],
            "created_utc": r["created_utc"],
        }
        for r in rows
    ]


# ------------------------------------------------------------------ settings


def _setting(con: sqlite3.Connection, key: str) -> str | None:
    row = con.execute("SELECT value FROM news_alert_settings WHERE key=?", (key,)).fetchone()
    return row[0] if row else None


def get_settings() -> dict[str, Any]:
    """Alert toggles and the age cutoff; defaults where nothing was saved."""
    out = dict(DEFAULT_SETTINGS)
    with _db() as con:
        for key in DEFAULT_SETTINGS:
            raw = _setting(con, key)
            if raw is None:
                continue
            if key == "max_age_hours":
                try:
                    out[key] = max(MAX_AGE_RANGE[0], min(int(raw), MAX_AGE_RANGE[1]))
                except ValueError:
                    pass
            else:
                out[key] = raw == "1"
    return out


def save_settings(patch: dict[str, Any]) -> dict[str, Any]:
    """Store the given settings; unknown keys are ignored and bad values raise ``ValueError``."""
    rows: list[tuple[str, str]] = []
    for key, value in patch.items():
        if value is None:
            continue
        if key not in DEFAULT_SETTINGS:
            continue
        if key == "max_age_hours":
            hours = int(value)
            if not MAX_AGE_RANGE[0] <= hours <= MAX_AGE_RANGE[1]:
                raise ValueError(f"max_age_hours must be between {MAX_AGE_RANGE[0]} and {MAX_AGE_RANGE[1]}")
            rows.append((key, str(hours)))
        else:
            rows.append((key, "1" if bool(value) else "0"))
    with _db() as con:
        con.executemany(
            "INSERT OR REPLACE INTO news_alert_settings (key, value) VALUES (?, ?)", rows
        )
        con.commit()
    return get_settings()


def last_scan_utc() -> str | None:
    with _db() as con:
        return _setting(con, "last_scan_utc")


def _mark_scan(stamp: str) -> None:
    with _db() as con:
        con.execute(
            "INSERT OR REPLACE INTO news_alert_settings (key, value) VALUES ('last_scan_utc', ?)",
            (stamp,),
        )
        con.commit()


# ------------------------------------------------------------------ analysis helpers


def is_fresh(published_utc: Any, *, now: datetime, max_age_hours: int) -> bool:
    """Published within the age cutoff. Unknown publish time is never fresh."""
    published = parse_utc(published_utc)
    if published is None:
        return False
    age = _now(now) - published
    return timedelta(0) <= age <= timedelta(hours=max_age_hours)


def baseline_hours_covered(
    rows: list[dict[str, Any]],
    *,
    now: datetime,
    truncated: bool,
    window_hours: int = SPIKE_WINDOW_HOURS,
    baseline_hours: int = SPIKE_BASELINE_HOURS,
) -> float:
    """How many hours before the spike window the rows really cover.

    A complete feed covers the full baseline. A truncated page (``SCAN_LIMIT`` stories, newest
    first) reaches back only to its oldest story, so a baseline counted over the full span would
    read a busy topic as quiet and falsely spike. Zero means no baseline is known.

    The "newest first" assumption is checked, not trusted: a truncated page whose publish times
    are not in non-increasing order cannot say where its coverage ends, so no baseline is claimed.
    """
    if not truncated:
        return float(baseline_hours)
    published = [p for p in (parse_utc(r.get("published_at")) for r in rows) if p is not None]
    if not published:
        return 0.0
    if any(later > earlier for earlier, later in zip(published, published[1:])):
        return 0.0
    current_from = _now(now) - timedelta(hours=window_hours)
    covered = (current_from - min(published)).total_seconds() / 3600.0
    return max(0.0, min(float(baseline_hours), covered))


def volume_spikes(
    rows: list[dict[str, Any]],
    *,
    now: datetime,
    window_hours: int = SPIKE_WINDOW_HOURS,
    baseline_hours: int = SPIKE_BASELINE_HOURS,
    min_count: int = SPIKE_MIN_COUNT,
    factor: float = SPIKE_FACTOR,
) -> list[dict[str, Any]]:
    """Topics whose story count in the last ``window_hours`` is a spike against their hourly baseline.

    The baseline is the average hourly count over the ``baseline_hours`` before that window,
    taken from the same stories. A topic needs ``min_count`` stories in the window and more
    than ``factor`` times its baseline. Stories with no readable publish time are not counted.
    """
    current_from = _now(now) - timedelta(hours=window_hours)
    baseline_from = current_from - timedelta(hours=baseline_hours)
    current: dict[str, int] = {}
    baseline: dict[str, int] = {}
    for row in rows:
        published = parse_utc(row.get("published_at"))
        if published is None:
            continue
        topics = {str(t).strip().lower() for t in (row.get("topics") or []) if str(t).strip()}
        if published >= current_from and published <= _now(now):
            bucket = current
        elif baseline_from <= published < current_from:
            bucket = baseline
        else:
            continue
        for topic in topics:
            bucket[topic] = bucket.get(topic, 0) + 1
    spikes: list[dict[str, Any]] = []
    for topic, count in sorted(current.items(), key=lambda kv: (-kv[1], kv[0])):
        per_hour = baseline.get(topic, 0) / float(baseline_hours)
        if count >= min_count and count > factor * per_hour:
            spikes.append(
                {
                    "topic": topic,
                    "count": count,
                    "baseline_per_hour": round(per_hour, 2),
                    "window_hours": window_hours,
                }
            )
    return spikes


# ------------------------------------------------------------------ scanner


async def scan_once(
    client: Any | None = None,
    *,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Scan the awareness news window once and record hits and alerts.

    Returns ``{"status", "stories", "new_hits", "new_alerts": [...]}``. ``new_alerts`` lists
    only alerts that were not delivered before; the caller writes them to the fire log.
    """
    from showme.engine.data_sources.awareness import AwarenessUnavailable
    from showme.engine.functions.news.awareness_news import client_for, fetch_news

    stamp_now = _now(now)
    settings = get_settings()
    try:
        _resp, rows = await fetch_news(
            client_for(client),
            {"hours": SCAN_WINDOW_HOURS, "limit": SCAN_LIMIT, "min_quality": "standard"},
        )
    except AwarenessUnavailable as exc:
        return {
            "status": "provider_unavailable",
            "reason": exc.reason,
            "stories": 0,
            "new_hits": 0,
            "new_alerts": [],
        }

    monitors = [m for m in list_monitors() if m["enabled"]]
    max_age = int(settings["max_age_hours"])
    new_hits = 0
    new_alerts: list[dict[str, Any]] = []

    def deliver(key: str, **fields: Any) -> None:
        if add_alert(key, now=stamp_now, **fields):
            new_alerts.append({"dedupe_key": key, **fields})

    for row in rows:
        story_id = str(row.get("id") or "")
        if not story_id:
            continue
        fresh = is_fresh(row.get("published_at"), now=stamp_now, max_age_hours=max_age)
        text = story_text(row)
        for monitor in monitors:
            matched = match_keywords(text, monitor["keywords"])
            if not matched:
                continue
            if record_hit(monitor["id"], row, matched, now=stamp_now):
                new_hits += 1
                if settings["monitor_hits"] and fresh:
                    deliver(
                        f"monitor:{monitor['id']}:{story_id}",
                        kind="monitor",
                        story_id=story_id,
                        monitor_id=monitor["id"],
                        title=f"Watch {monitor['label']}: {row.get('title') or ''}",
                        detail=f"Matched {', '.join(matched)}",
                        severity=None,
                    )
        importance = row.get("importance_score")
        if (
            settings["critical"]
            and fresh
            and isinstance(importance, (int, float))
            and float(importance) >= CRITICAL_IMPORTANCE
        ):
            deliver(
                f"critical:{story_id}",
                kind="critical",
                story_id=story_id,
                title=f"Critical: {row.get('title') or ''}",
                detail=f"Importance {float(importance):.0f} from {row.get('publisher') or 'a publisher'}",
                severity="critical",
            )

    covered = baseline_hours_covered(rows, now=stamp_now, truncated=len(rows) >= SCAN_LIMIT)
    if settings["volume_spikes"] and covered >= 1:
        hour_bucket = stamp_now.replace(minute=0, second=0, microsecond=0).isoformat()
        for spike in volume_spikes(rows, now=stamp_now, baseline_hours=int(covered)):
            deliver(
                f"volume:{spike['topic']}:{hour_bucket}",
                kind="volume",
                title=f"Volume spike: {spike['topic']}",
                detail=(
                    f"{spike['count']} stories in the last {spike['window_hours']}h against "
                    f"{spike['baseline_per_hour']:g} per hour before"
                ),
                severity="high",
            )

    prune_hits(now=stamp_now)
    _mark_scan(_iso(stamp_now))
    return {
        "status": "ok",
        "stories": len(rows),
        "new_hits": new_hits,
        "new_alerts": new_alerts,
    }


def scan_due(now: datetime, last: datetime | None, every_seconds: int = 60) -> bool:
    return last is None or (_now(now) - _now(last)).total_seconds() >= every_seconds


# ------------------------------------------------------------------ state payload


def state_payload(*, now: datetime | None = None) -> dict[str, Any]:
    """Everything the panes need in one read: monitors, hits in the window, scanner state."""
    monitors = list_monitors()
    hits = hits_in_window(SCAN_WINDOW_HOURS, now=now)
    return {
        "monitors": monitors,
        "watches": sum(1 for m in monitors if m["enabled"]),
        "hits": hits,
        "hit_stories": len(hits),
        "window_hours": SCAN_WINDOW_HOURS,
        "last_scan_utc": last_scan_utc(),
        "as_of": _iso(_now(now)),
        "settings": get_settings(),
    }
