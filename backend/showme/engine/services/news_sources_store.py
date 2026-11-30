"""RSS source registry (SQLite): built-in feeds and the user's own feeds, with enable state and last test.

Built-in feeds are the RSS adapter's default lists. They are read-only rows (their URL is fixed and
they cannot be removed) but can be enabled or disabled and tested like user feeds. User feeds are
added, edited, enabled, tested and removed through the news source routes.

Every row keeps the outcome of its last test (time, status, item count, newest item, error text).
A row that was never tested has ``last_status: null``; the UI reports it as not tested, never healthy.
Single-user store, resolved through ``showme.app_paths.runtime_path`` like the reading list.
"""

from __future__ import annotations

import hashlib
import sqlite3
import threading
from datetime import datetime, timezone
from typing import Any

from showme.app_paths import runtime_path
from showme.engine.data_sources.news.rss_adapter import _CRYPTO_FEEDS, _MARKET_FEEDS, SourcePlan
from showme.persistence_helpers import open_sqlite

# Serialises the connection open. The WAL switch in open_sqlite can fail with "database is locked"
# when several threads open the file at once (the items route probes feeds in parallel).
_OPEN_LOCK = threading.Lock()

BUILTIN = "builtin"
USER = "user"
MAX_NAME_LEN = 120
MAX_URL_LEN = 2048


def source_id_for(url: str) -> str:
    return hashlib.sha1(url.strip().encode("utf-8")).hexdigest()[:16]


def builtin_feed_urls() -> list[str]:
    """The adapter's default feeds, in their configured order, without duplicates."""
    return list(dict.fromkeys([*_MARKET_FEEDS, *_CRYPTO_FEEDS]))


def default_name(url: str) -> str:
    host = url.split("://", 1)[-1].split("/", 1)[0]
    return host[:MAX_NAME_LEN] or url[:MAX_NAME_LEN]


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _db_file():
    return runtime_path("news_sources.sqlite")


class NewsSourceStore:
    """Registry over one SQLite file. Pass ``path`` in tests so the state directory is untouched."""

    def __init__(self, path: Any | None = None) -> None:
        self._path = path

    def _connect(self) -> sqlite3.Connection:
        with _OPEN_LOCK:
            con = open_sqlite(self._path or _db_file())
            self._create_table(con)
        return con

    @staticmethod
    def _create_table(con: sqlite3.Connection) -> None:
        con.execute(
            """
            CREATE TABLE IF NOT EXISTS news_sources (
                source_id        TEXT PRIMARY KEY,
                kind             TEXT NOT NULL,
                url              TEXT NOT NULL UNIQUE,
                name             TEXT NOT NULL,
                enabled          INTEGER NOT NULL DEFAULT 1,
                created_utc      TEXT NOT NULL,
                updated_utc      TEXT NOT NULL,
                last_test_utc    TEXT,
                last_status      TEXT,
                last_error       TEXT,
                last_items       INTEGER,
                last_newest_utc  TEXT,
                last_latency_ms  REAL,
                last_feed_title  TEXT
            )
            """
        )

    @staticmethod
    def _row(r: sqlite3.Row) -> dict[str, Any]:
        return {
            "source_id": r["source_id"],
            "kind": r["kind"],
            "provenance": "DEF" if r["kind"] == BUILTIN else "USR",
            "url": r["url"],
            "name": r["name"],
            "enabled": bool(r["enabled"]),
            "created_utc": r["created_utc"],
            "updated_utc": r["updated_utc"],
            "last_test_utc": r["last_test_utc"],
            "last_status": r["last_status"],
            "last_error": r["last_error"],
            "last_items": r["last_items"],
            "last_newest_utc": r["last_newest_utc"],
            "last_latency_ms": r["last_latency_ms"],
            "last_feed_title": r["last_feed_title"],
        }

    def ensure_builtins(self) -> None:
        now = _now()
        con = self._connect()
        try:
            for url in builtin_feed_urls():
                con.execute(
                    "INSERT OR IGNORE INTO news_sources (source_id, kind, url, name, enabled, created_utc, updated_utc) "
                    "VALUES (?, ?, ?, ?, 1, ?, ?)",
                    (source_id_for(url), BUILTIN, url, default_name(url), now, now),
                )
            con.commit()
        finally:
            con.close()

    def list(self) -> list[dict[str, Any]]:
        self.ensure_builtins()
        con = self._connect()
        try:
            con.row_factory = sqlite3.Row
            rows = con.execute(
                "SELECT * FROM news_sources ORDER BY CASE kind WHEN 'builtin' THEN 0 ELSE 1 END, created_utc, name"
            ).fetchall()
            return [self._row(r) for r in rows]
        finally:
            con.close()

    def get(self, source_id: str) -> dict[str, Any] | None:
        self.ensure_builtins()
        con = self._connect()
        try:
            con.row_factory = sqlite3.Row
            row = con.execute("SELECT * FROM news_sources WHERE source_id = ?", (source_id,)).fetchone()
            return self._row(row) if row else None
        finally:
            con.close()

    def get_by_url(self, url: str) -> dict[str, Any] | None:
        return self.get(source_id_for(url))

    def add_user(self, url: str, name: str | None) -> dict[str, Any]:
        """Insert a user feed. Raises ``sqlite3.IntegrityError`` when the URL is already registered."""
        now = _now()
        clean_name = (name or "").strip()[:MAX_NAME_LEN] or default_name(url)
        con = self._connect()
        try:
            con.execute(
                "INSERT INTO news_sources (source_id, kind, url, name, enabled, created_utc, updated_utc) "
                "VALUES (?, ?, ?, ?, 1, ?, ?)",
                (source_id_for(url), USER, url, clean_name, now, now),
            )
            con.commit()
        finally:
            con.close()
        row = self.get(source_id_for(url))
        assert row is not None
        return row

    def update(self, source_id: str, *, name: str | None = None, enabled: bool | None = None,
               url: str | None = None) -> dict[str, Any] | None:
        """Change name, enabled state or (user feeds only) URL. Returns None when the id is unknown."""
        current = self.get(source_id)
        if current is None:
            return None
        sets: list[str] = []
        values: list[Any] = []
        if name is not None:
            sets.append("name = ?")
            values.append(name.strip()[:MAX_NAME_LEN] or default_name(current["url"]))
        if enabled is not None:
            sets.append("enabled = ?")
            values.append(1 if enabled else 0)
        if url is not None and url != current["url"]:
            sets.append("url = ?")
            sets.append("source_id = ?")
            values.extend([url, source_id_for(url)])
            # A new URL has no test result yet; the route probes it before calling this.
            sets.extend(["last_test_utc = NULL", "last_status = NULL", "last_error = NULL", "last_items = NULL",
                         "last_newest_utc = NULL", "last_latency_ms = NULL", "last_feed_title = NULL"])
        if not sets:
            return current
        sets.append("updated_utc = ?")
        values.append(_now())
        values.append(source_id)
        con = self._connect()
        try:
            con.execute(f"UPDATE news_sources SET {', '.join(sets)} WHERE source_id = ?", values)
            con.commit()
        finally:
            con.close()
        new_id = source_id_for(url) if url is not None and url != current["url"] else source_id
        return self.get(new_id)

    def delete_user(self, source_id: str) -> bool:
        """Remove a user feed. Built-in rows are never deleted; returns False for them and for unknown ids."""
        con = self._connect()
        try:
            cur = con.execute("DELETE FROM news_sources WHERE source_id = ? AND kind = ?", (source_id, USER))
            con.commit()
            return cur.rowcount > 0
        finally:
            con.close()

    def record_test(self, source_id: str, probe: dict[str, Any]) -> dict[str, Any] | None:
        """Store the outcome of one probe on the row. Returns the updated row or None when the id is unknown."""
        con = self._connect()
        try:
            cur = con.execute(
                "UPDATE news_sources SET last_test_utc = ?, last_status = ?, last_error = ?, last_items = ?, "
                "last_newest_utc = ?, last_latency_ms = ?, last_feed_title = ? WHERE source_id = ?",
                (
                    _now(),
                    "ok" if probe.get("ok") else "error",
                    probe.get("error"),
                    probe.get("items"),
                    probe.get("newest_utc"),
                    probe.get("latency_ms"),
                    probe.get("feed"),
                    source_id,
                ),
            )
            con.commit()
            changed = cur.rowcount > 0
        finally:
            con.close()
        return self.get(source_id) if changed else None


def enabled_source_plan(path: Any | None = None) -> SourcePlan:
    """The registry as the RSS adapter reads it: built-in URLs switched off, and enabled user feeds with
    their provenance block (``kind``, ``label``, ``source_id``, ``source_name``, ``url``).

    Read on every adapter request, so an enable toggle applies to the next fetch. An unreadable registry
    raises here; the adapter catches it and falls back to its configured lists.
    """
    rows = NewsSourceStore(path).list()
    disabled = frozenset(r["url"] for r in rows if r["kind"] == BUILTIN and not r["enabled"])
    users = {
        r["url"]: {
            "kind": "user",
            "label": "USR",
            "source_id": r["source_id"],
            "source_name": r["name"],
            "url": r["url"],
        }
        for r in rows
        if r["kind"] == USER and r["enabled"]
    }
    return SourcePlan(disabled_builtin=disabled, user_feeds=users)
