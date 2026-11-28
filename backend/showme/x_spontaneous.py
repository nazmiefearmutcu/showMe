"""X (Twitter) sentiment helpers for showme. X scraping is OFF.

Owner policy (binding): showme does not scrape X. Nitter mirrors, guest-token
requests, search-engine result pages, the Jina reader proxy and spoofed
browser headers were all removed. There is no honest X source wired in, so
``SpontaneousXScraper.search`` always returns no posts. Social sentiment comes
from Awareness (``/v1/markets/sentiment/social``).

``SHOWME_ALLOW_SCRAPED_X`` is kept only so the flag is visible in diagnostics.
Turning it on does not enable any fetch path.

This module keeps the ``Post`` shape and the pure text/date helpers used by
the analyzer.
"""
from __future__ import annotations

import html
import logging
import os
import re
import time
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from typing import Any

LOG = logging.getLogger("showme.x_spontaneous")

# Owner policy: no scraping of X. The flag is informational; no fetch path exists.
ALLOW_SCRAPED_X_ENV = "SHOWME_ALLOW_SCRAPED_X"
SCRAPED_X_DISABLED_WARNING = (
    "X scraping is off (owner policy: showme does not scrape X; SHOWME_ALLOW_SCRAPED_X "
    "does not enable it). No X posts were fetched; sentiment comes from Awareness social data."
)
SCRAPED_X_NO_SOURCE_WARNING = (
    "X scraping is not available: no honest X source is configured, so no X "
    "posts were fetched. Sentiment comes from Awareness social data."
)


def scraped_x_enabled() -> bool:
    """True only when the operator set SHOWME_ALLOW_SCRAPED_X (informational)."""
    return os.environ.get(ALLOW_SCRAPED_X_ENV, "").strip().lower() in {"1", "true", "yes", "on"}


@dataclass
class Post:
    id: str
    text: str
    user: str
    date: str
    likes: int = 0
    retweets: int = 0
    replies: int = 0
    url: str = ""
    lang: str = ""
    raw: dict = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        out = asdict(self)
        out.pop("raw", None)
        return out


def clean_text(t: Any) -> str:
    if not isinstance(t, str):
        return ""
    t = html.unescape(t)
    t = re.sub(r"https?://\S+|www\.\S+", " [URL] ", t)
    t = re.sub(r"@\w+", "@user", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t


def _now() -> float:
    return time.monotonic()


_RELATIVE_TIME_RE = re.compile(r"^\s*(\d+)\s*(h|hours?|d|days?|w|weeks?|m|months?|y|years?)\s*$", re.I)


def _parse_filter_time(value: str | None, label: str) -> datetime | None:
    """Parse ``since``/``until`` as ISO date or relative window (24h/7d/30d).

    Unparseable values emit a single warning and return None so the
    filter is skipped (rather than crashing the search).
    """
    if not value:
        return None
    raw = str(value).strip()
    if not raw:
        return None
    # Relative form first ("24h", "7d", "30d", "12 hours")
    m = _RELATIVE_TIME_RE.match(raw)
    if m:
        amount = int(m.group(1))
        unit = m.group(2).lower()
        if unit.startswith("h"):
            delta_seconds = amount * 3600
        elif unit.startswith("d"):
            delta_seconds = amount * 86400
        elif unit.startswith("w"):
            delta_seconds = amount * 7 * 86400
        elif unit.startswith("mo") or unit == "m":
            delta_seconds = amount * 30 * 86400
        else:
            delta_seconds = amount * 365 * 86400
        return datetime.now(timezone.utc).fromtimestamp(
            time.time() - delta_seconds, tz=timezone.utc
        )
    # ISO date / datetime
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        LOG.warning("x_spontaneous: ignoring unparseable %s=%r", label, value)
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def _parse_post_date(raw: str) -> datetime | None:
    """Parse a tweet ``created_at`` string in either Twitter's classic format
    or ISO 8601. Returns None on failure (caller treats as "unknown").
    """
    if not raw:
        return None
    text = raw.strip()
    # Twitter classic format: "Wed Oct 10 20:19:24 +0000 2018"
    try:
        return datetime.strptime(text, "%a %b %d %H:%M:%S %z %Y")
    except ValueError:
        pass
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except ValueError:
        return None


def _filter_posts(
    posts: list["Post"],
    *,
    since_dt: datetime | None,
    until_dt: datetime | None,
    lang: str | None,
) -> list["Post"]:
    """Client-side date / lang filter applied after hydration."""
    if not (since_dt or until_dt or lang):
        return posts
    out: list[Post] = []
    lang_prefix = (lang or "").strip().lower()
    for p in posts:
        if lang_prefix and p.lang and not p.lang.lower().startswith(lang_prefix):
            continue
        if since_dt or until_dt:
            dt = _parse_post_date(p.date)
            if dt is None:
                # Unknown date — keep the post; otherwise we'd silently drop
                # everything when the syndication CDN doesn't ship a date.
                out.append(p)
                continue
            if since_dt and dt < since_dt:
                continue
            if until_dt and dt > until_dt:
                continue
        out.append(p)
    return out



class SpontaneousXScraper:
    """X post source. No honest X backend exists, so this never fetches posts.

    Kept as the analyzer's seam so callers keep the same interface. ``search``
    returns ``[]`` and ``diagnostics`` says why, so the pane shows the off state.
    """

    def diagnostics(self) -> dict[str, Any]:
        enabled = scraped_x_enabled()
        warning = SCRAPED_X_NO_SOURCE_WARNING if enabled else SCRAPED_X_DISABLED_WARNING
        return {
            "scraped_x_enabled": enabled,
            "warning": warning,
            "backends": {},
        }

    def search(
        self,
        query: str,
        limit: int = 100,
        since: str | None = None,
        until: str | None = None,
        lang: str | None = None,
    ) -> list[Post]:
        """Always ``[]``: showme has no honest X source, so nothing is fetched."""
        return []


__all__ = ["Post", "SpontaneousXScraper", "clean_text", "scraped_x_enabled"]
