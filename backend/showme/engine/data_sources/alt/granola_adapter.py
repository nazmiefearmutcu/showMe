"""Granola meeting notes adapter — local sqlite + REST.

Granola, macOS toplantı notu uygulaması; lokalde SQLite veritabanına
yazar. ``GRANOLA_DB_PATH`` ile direkt SQLite'a okuruz; aksi halde
public REST endpoint denenir (varsa).

DATA PIPELINE:
    Source 1: ~/Library/Application Support/Granola/notes.sqlite (default)
    Source 2: GRANOLA_API_TOKEN + REST (eğer kullanıcı kullanıyorsa)
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import sqlite3
from pathlib import Path
from typing import Any

from showme.engine.core.base_data_source import (
    BaseDataSource, DataKind, DataRequest
)


_DEFAULT_PATHS = [
    "~/Library/Application Support/Granola/notes.sqlite",
    "~/Library/Application Support/Granola/granola.sqlite",
    "~/.granola/notes.sqlite",
]

# Granola's schema is undocumented, so columns are matched by the names it is most likely to use.
_ID_COLUMNS = ("id", "uuid", "document_id", "meeting_id")
_TITLE_COLUMNS = ("title", "name", "subject", "meeting_title")
_BODY_COLUMNS = ("notes_markdown", "notes_plain", "markdown", "content", "body", "notes", "summary")
_CREATED_COLUMNS = ("created_at", "created", "start_time")
_UPDATED_COLUMNS = ("updated_at", "updated", "last_updated")


def _first_value(row: dict[str, Any], names: tuple[str, ...]) -> Any:
    for name in names:
        value = row.get(name)
        if value is not None and value != "":
            return value
    return None


def _text_from_structure(value: Any) -> list[str]:
    """Collect the ``text`` leaves of a ProseMirror-style JSON document, in order."""
    found: list[str] = []
    if isinstance(value, dict):
        text = value.get("text")
        if isinstance(text, str) and text.strip():
            found.append(text.strip())
        for child in value.get("content") or []:
            found.extend(_text_from_structure(child))
    elif isinstance(value, list):
        for child in value:
            found.extend(_text_from_structure(child))
    return found


def _plain_body(raw: Any) -> str:
    """Notes as plain text. A JSON document is flattened to its text; anything else is kept as written."""
    text = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else str(raw or "")
    stripped = text.lstrip()
    if stripped.startswith(("{", "[")):
        try:
            parsed = json.loads(stripped)
        except ValueError:
            return text
        pieces = _text_from_structure(parsed)
        return "\n".join(pieces) if pieces else text
    return text


def to_meeting_note(row: dict[str, Any]) -> dict[str, Any]:
    """Map one Granola row to the fields a note needs. Missing values stay empty, never invented."""
    ref = _first_value(row, _ID_COLUMNS)
    title = _first_value(row, _TITLE_COLUMNS)
    created = _first_value(row, _CREATED_COLUMNS)
    updated = _first_value(row, _UPDATED_COLUMNS)
    if ref is None:
        # No stable id column: derive one from the content so re-pulls still match the same note.
        ref = hashlib.sha1(f"{title}|{created}".encode("utf-8", errors="replace")).hexdigest()[:16]
    return {
        "source_ref": str(ref),
        "title": str(title or "").strip(),
        "body": _plain_body(_first_value(row, _BODY_COLUMNS) or ""),
        "created_at": str(created) if created is not None else None,
        "updated_at": str(updated) if updated is not None else None,
    }


class GranolaAdapter(BaseDataSource):
    name = "granola"
    supported_kinds = (DataKind.OTHER, DataKind.NEWS)
    rate_limit_rps = 5.0
    requires_api_key = False

    def __init__(self, config: dict[str, Any] | None = None) -> None:
        super().__init__(config)
        env_path = os.environ.get("GRANOLA_DB_PATH")
        candidates = [env_path] if env_path else []
        candidates += [str(Path(p).expanduser()) for p in _DEFAULT_PATHS]
        self.db_path: str | None = next((p for p in candidates if p and Path(p).exists()), None)

    def _has_local_db(self) -> bool:
        return self.db_path is not None

    def read_meetings(self, limit: int = 25) -> dict[str, Any]:
        """Meeting rows from the local database, read-only, with an honest status.

        ``status`` is one of ``not_configured`` (no database file), ``no_meeting_table``,
        ``empty``, ``unreadable`` (the file exists but cannot be read) or ``ok``. A failure
        is never reported as an empty list.
        """
        if not self._has_local_db():
            return {
                "status": "not_configured",
                "reason": "No Granola database was found. Set GRANOLA_DB_PATH to your Granola notes.sqlite, or leave it unset to use the default location.",
                "rows": [],
                "table": None,
            }
        try:
            # Read-only URI connection: the user's Granola data is never written to.
            uri = Path(str(self.db_path)).resolve().as_uri() + "?mode=ro"
            con = sqlite3.connect(uri, uri=True)
        except sqlite3.Error as exc:
            return {"status": "unreadable", "reason": f"The Granola database could not be opened ({type(exc).__name__}).", "rows": [], "table": None}
        try:
            tables = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()]
            target = next((t for t in tables if "note" in t.lower() or "meeting" in t.lower()), None)
            if target is None:
                return {
                    "status": "no_meeting_table",
                    "reason": "The Granola database has no table whose name looks like meeting notes, so nothing was read.",
                    "rows": [],
                    "table": None,
                }
            colnames = [c[1] for c in con.execute(f"PRAGMA table_info({target})").fetchall()]
            order_col = next((c for c in ("updated_at", "created_at") if c in colnames), None)
            order_sql = f" ORDER BY {order_col} DESC" if order_col else ""
            cursor = con.execute(f"SELECT * FROM {target}{order_sql} LIMIT ?", [int(limit)])
            rows = [dict(zip(colnames, values)) for values in cursor.fetchall()]
        except sqlite3.Error as exc:
            return {"status": "unreadable", "reason": f"The Granola database could not be read ({type(exc).__name__}).", "rows": [], "table": None}
        finally:
            con.close()
        if not rows:
            return {"status": "empty", "reason": "The Granola database has no meeting notes yet.", "rows": [], "table": target}
        return {"status": "ok", "reason": None, "rows": rows, "table": target}

    async def list_recent(self, limit: int = 25) -> list[dict[str, Any]]:
        if not self._has_local_db():
            return []
        # sqlite3 is sync — keep file I/O off the event loop.
        return await asyncio.to_thread(self._read_local_db, limit)

    def _read_local_db(self, limit: int) -> list[dict[str, Any]]:
        try:
            con = sqlite3.connect(self.db_path)  # type: ignore[arg-type]
            tables = [r[0] for r in con.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()]
            # Granola schema isn't documented; pick the most plausible table.
            target = next((t for t in tables if "note" in t.lower() or "meeting" in t.lower()), None)
            if not target:
                con.close()
                return []
            cols_info = con.execute(f"PRAGMA table_info({target})").fetchall()
            colnames = [c[1] for c in cols_info]
            order_col = "updated_at" if "updated_at" in colnames else (
                "created_at" if "created_at" in colnames else "rowid"
            )
            sql = f"SELECT * FROM {target} ORDER BY {order_col} DESC LIMIT ?"
            rows = con.execute(sql, [limit]).fetchall()
            con.close()
            return [dict(zip(colnames, r)) for r in rows]
        except Exception:
            return []

    async def fetch(self, request: DataRequest) -> Any:
        if not self._has_local_db():
            return {"error": "Granola DB not found",
                    "checked_paths": [str(p) for p in _DEFAULT_PATHS]}
        return await self.list_recent(limit=request.limit or 25)
