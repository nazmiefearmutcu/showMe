"""Persistent ASK conversations in the app data directory (SQLite).

Conversations are local to the runtime (``<app_home>/state/``), never browser
storage, and need no login. Tables:

* ``sessions``  - id, title, created_at, updated_at
* ``messages``  - id, session_id, role (user|assistant), content, trace_json,
  meta_json, created_at
* ``memory``    - editable agent memory: id, type, source, text, enabled, created_at,
  updated_at (+ an optional embedding BLOB, unused); ``memory_fts`` is its FTS5 index

Search is a case-insensitive LIKE over titles and message text. Each
operation opens its own short-lived connection, so the store is safe to use
from FastAPI worker threads.
"""
from __future__ import annotations

import json
import re
import sqlite3
import threading
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

TITLE_MAX = 120
QUERY_MAX = 2_000
CONTENT_MAX = 20_000
LIST_LIMIT_MAX = 500
_TITLE_FALLBACK = "New conversation"

_SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    trace_json TEXT,
    meta_json TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_session_idx ON messages(session_id, id);
CREATE TABLE IF NOT EXISTS memory (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,
    source TEXT NOT NULL,
    text TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    embedding BLOB,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""

# FTS5 index over memory text (retrieval). Kept in sync by triggers. Created
# separately because some SQLite builds ship without FTS5; without it the
# store falls back to scanning every memory row.
_MEMORY_FTS_STATEMENTS: tuple[str, ...] = (
    "CREATE VIRTUAL TABLE memory_fts USING fts5(text, content='memory', content_rowid='seq')",
    (
        "CREATE TRIGGER memory_ai AFTER INSERT ON memory BEGIN "
        "INSERT INTO memory_fts(rowid, text) VALUES (new.seq, new.text); END"
    ),
    (
        "CREATE TRIGGER memory_ad AFTER DELETE ON memory BEGIN "
        "INSERT INTO memory_fts(memory_fts, rowid, text) VALUES ('delete', old.seq, old.text); END"
    ),
    (
        "CREATE TRIGGER memory_au AFTER UPDATE OF text ON memory BEGIN "
        "INSERT INTO memory_fts(memory_fts, rowid, text) VALUES ('delete', old.seq, old.text); "
        "INSERT INTO memory_fts(rowid, text) VALUES (new.seq, new.text); END"
    ),
)
_MEMORY_WORD_RE = re.compile(r"[a-z0-9]{3,}")
MEMORY_ROW_FIELDS = ("id", "type", "source", "text", "enabled", "created_at", "updated_at")
_MEMORY_UPDATABLE = ("type", "source", "text", "enabled", "updated_at")

# Columns added after the first release. Each is applied only when missing, so
# opening an older database upgrades it in place and a second open is a no-op.
_MIGRATIONS: tuple[tuple[str, str, str], ...] = (
    # (table, column, column definition)
    ("messages", "outcome", "TEXT"),
)
OUTCOMES = ("answered", "failed")


def _now() -> str:
    return datetime.now(tz=timezone.utc).isoformat(timespec="seconds")


def _clip(text: str, limit: int) -> str:
    return (text or "").strip()[:limit]


def _like_escape(text: str) -> str:
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


# Cheap cache key: answer count and newest answer id. Saved traces are never
# rewritten in place, and every write path in this store calls
# ``_invalidate_usage`` so a stale fingerprint cannot survive a delete and insert.
_USAGE_FINGERPRINT_SQL = (
    "SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS max_id "
    "FROM messages WHERE role = 'assistant' AND trace_json IS NOT NULL"
)

_USAGE_SQL = """
WITH answers AS MATERIALIZED (
    SELECT id, trace_json, created_at FROM messages
    WHERE role = 'assistant' AND trace_json IS NOT NULL AND json_valid(trace_json)
)
SELECT UPPER(json_extract(c.value, '$.code')) AS code,
       COUNT(*) AS calls,
       MAX(a.created_at) AS last_used_at
FROM answers AS a, json_each(a.trace_json, '$.calls') AS c
WHERE c.type = 'object'
  AND json_type(c.value, '$.code') = 'text'
  AND json_extract(c.value, '$.code') <> ''
GROUP BY code
ORDER BY calls DESC, code
"""


def _scan_usage(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    """Fallback when SQLite lacks JSON functions: count calls per answer in Python, row by row."""
    totals: dict[str, dict[str, Any]] = {}
    for row in conn.execute(
        "SELECT trace_json, created_at FROM messages "
        "WHERE role = 'assistant' AND trace_json IS NOT NULL ORDER BY id"
    ):
        trace = _loads(row["trace_json"])
        calls = trace.get("calls") if isinstance(trace, dict) else None
        for call in calls or []:
            code = call.get("code") if isinstance(call, dict) else None
            if not isinstance(code, str) or not code:
                continue
            key = code.upper()
            entry = totals.setdefault(key, {"code": key, "calls": 0, "last_used_at": None})
            entry["calls"] += 1
            if entry["last_used_at"] is None or row["created_at"] > entry["last_used_at"]:
                entry["last_used_at"] = row["created_at"]
    return sorted(totals.values(), key=lambda r: (-r["calls"], r["code"]))


def memory_terms(text: str) -> set[str]:
    """Lower-cased words of 3+ letters/digits with light plural folding ("dividends" -> "dividend").

    Shared by the FTS candidate query and the overlap ranking so both agree on what a word is.
    """

    def stem(word: str) -> str:
        return word[:-1] if len(word) > 4 and word.endswith("s") and not word.endswith("ss") else word

    return {stem(word) for word in _MEMORY_WORD_RE.findall((text or "").lower())}


def _ensure_memory_fts(conn: sqlite3.Connection) -> bool:
    """Create the FTS5 index and its triggers once. Returns False when this SQLite build has no FTS5."""
    exists = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_fts'").fetchone()
    if exists:
        return True
    try:
        for statement in _MEMORY_FTS_STATEMENTS:
            conn.execute(statement)
    except sqlite3.OperationalError:
        return False
    # Index rows that existed before the FTS table was created.
    conn.execute("INSERT INTO memory_fts(memory_fts) VALUES ('rebuild')")
    return True


def _memory_row(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "type": row["type"],
        "source": row["source"],
        "text": row["text"],
        "enabled": bool(row["enabled"]),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


class _MemoryMixin:
    """Editable archival memory rows in the conversation store (``memory`` table + FTS5 index)."""

    path: Path
    _memory_fts: bool

    @property
    def memory_fts_enabled(self) -> bool:
        return bool(self._memory_fts)

    def memory_rows(self, enabled_only: bool = False) -> list[dict[str, Any]]:
        where = " WHERE enabled = 1" if enabled_only else ""
        with self._connect() as conn:
            rows = conn.execute(
                f"SELECT id, type, source, text, enabled, created_at, updated_at FROM memory{where} ORDER BY seq"
            ).fetchall()
        return [_memory_row(row) for row in rows]

    def memory_get(self, entry_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT id, type, source, text, enabled, created_at, updated_at FROM memory WHERE id = ?",
                (entry_id,),
            ).fetchone()
        return _memory_row(row) if row else None

    def memory_count(self) -> int:
        with self._connect() as conn:
            return int(conn.execute("SELECT COUNT(*) FROM memory").fetchone()[0])

    def memory_insert(self, row: dict[str, Any]) -> dict[str, Any]:
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO memory (id, type, source, text, enabled, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    row["id"],
                    row["type"],
                    row["source"],
                    row["text"],
                    1 if row.get("enabled", True) else 0,
                    row["created_at"],
                    row["updated_at"],
                ),
            )
        return self.memory_get(row["id"]) or {}

    def memory_update(self, entry_id: str, fields: dict[str, Any]) -> dict[str, Any] | None:
        changes = {k: v for k, v in fields.items() if k in _MEMORY_UPDATABLE}
        if "enabled" in changes:
            changes["enabled"] = 1 if changes["enabled"] else 0
        if not changes:
            return self.memory_get(entry_id)
        assignments = ", ".join(f"{column} = ?" for column in changes)
        with self._connect() as conn:
            cursor = conn.execute(
                f"UPDATE memory SET {assignments} WHERE id = ?", (*changes.values(), entry_id)
            )
            if cursor.rowcount == 0:
                return None
        return self.memory_get(entry_id)

    def memory_delete(self, entry_id: str) -> bool:
        with self._connect() as conn:
            return conn.execute("DELETE FROM memory WHERE id = ?", (entry_id,)).rowcount > 0

    def memory_clear(self) -> int:
        with self._connect() as conn:
            return conn.execute("DELETE FROM memory").rowcount

    def memory_candidate_ids(self, query: str, enabled_only: bool = False) -> set[str] | None:
        """Ids of entries whose text starts with a query word (FTS5 prefix match, OR across words).

        Returns None when FTS5 is unavailable, so the caller ranks every row instead. The
        prefix match is a superset of the stemmed word overlap used for scoring.
        """
        terms = memory_terms(query)
        if not terms or not self._memory_fts:
            return None
        match = " OR ".join(f'"{term}"*' for term in sorted(terms))
        where = " AND m.enabled = 1" if enabled_only else ""
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT m.id FROM memory_fts AS f JOIN memory AS m ON m.seq = f.rowid "
                f"WHERE memory_fts MATCH ?{where} ORDER BY bm25(memory_fts) LIMIT 1000",
                (match,),
            ).fetchall()
        return {row["id"] for row in rows}


class ConversationStore(_MemoryMixin):
    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._usage_lock = threading.Lock()
        self._usage_cache: tuple[tuple[int, int], list[dict[str, Any]]] | None = None
        with self._connect() as conn:
            conn.executescript(_SCHEMA)
            _apply_migrations(conn)
            self._memory_fts = _ensure_memory_fts(conn)

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        """Connection that commits on success, rolls back on error, and always closes."""
        conn = sqlite3.connect(self.path, timeout=5)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA foreign_keys = ON")
            with conn:
                yield conn
        finally:
            conn.close()

    # -- sessions ---------------------------------------------------------

    def create_session(self, title: str | None = None) -> dict[str, Any]:
        now = _now()
        session_id = uuid.uuid4().hex
        clean = _clip(title or "", TITLE_MAX) or _TITLE_FALLBACK
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
                (session_id, clean, now, now),
            )
        return self.get_session(session_id) or {}

    def list_sessions(self, q: str | None = None, limit: int = 100) -> list[dict[str, Any]]:
        capped = max(1, min(int(limit or 100), LIST_LIMIT_MAX))
        with self._connect() as conn:
            if q and q.strip():
                pattern = f"%{_like_escape(q.strip())}%"
                rows = conn.execute(
                    """
                    SELECT s.id, s.title, s.created_at, s.updated_at,
                           (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count,
                           (SELECT m.outcome FROM messages m WHERE m.session_id = s.id
                             AND m.role = 'assistant' ORDER BY m.id DESC LIMIT 1) AS outcome
                    FROM sessions s
                    WHERE s.title LIKE ? ESCAPE '\\'
                       OR EXISTS (SELECT 1 FROM messages m
                                  WHERE m.session_id = s.id AND m.content LIKE ? ESCAPE '\\')
                    ORDER BY s.updated_at DESC LIMIT ?
                    """,
                    (pattern, pattern, capped),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT s.id, s.title, s.created_at, s.updated_at,
                           (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count,
                           (SELECT m.outcome FROM messages m WHERE m.session_id = s.id
                             AND m.role = 'assistant' ORDER BY m.id DESC LIMIT 1) AS outcome
                    FROM sessions s ORDER BY s.updated_at DESC LIMIT ?
                    """,
                    (capped,),
                ).fetchall()
        return [dict(r) for r in rows]

    def get_session(self, session_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT id, title, created_at, updated_at FROM sessions WHERE id = ?",
                (session_id,),
            ).fetchone()
            if row is None:
                return None
            msgs = conn.execute(
                "SELECT id, role, content, trace_json, meta_json, created_at, outcome "
                "FROM messages WHERE session_id = ? ORDER BY id",
                (session_id,),
            ).fetchall()
        messages = []
        for m in msgs:
            messages.append({
                "id": m["id"],
                "role": m["role"],
                "content": m["content"],
                "trace": _loads(m["trace_json"]),
                "meta": _loads(m["meta_json"]),
                "created_at": m["created_at"],
                "outcome": m["outcome"],
            })
        return {**dict(row), "message_count": len(messages), "messages": messages}

    def rename_session(self, session_id: str, title: str) -> dict[str, Any] | None:
        clean = _clip(title, TITLE_MAX) or _TITLE_FALLBACK
        with self._connect() as conn:
            cur = conn.execute(
                "UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?",
                (clean, _now(), session_id),
            )
            if cur.rowcount == 0:
                return None
        return self.get_session(session_id)

    def _invalidate_usage(self) -> None:
        """Drop the cached per-code usage so the next read recomputes it from the store."""
        with self._usage_lock:
            self._usage_cache = None

    def delete_session(self, session_id: str) -> bool:
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM sessions WHERE id = ?", (session_id,))
            deleted = cur.rowcount > 0
        self._invalidate_usage()
        return deleted

    # -- turns ------------------------------------------------------------

    def delete_last_turn(self, session_id: str) -> dict[str, Any] | None:
        """Remove the newest question/answer pair so a regenerated answer replaces it.

        Returns None for an unknown session. A lone trailing row (an answer
        with no question before it) is removed on its own.
        """
        with self._connect() as conn:
            exists = conn.execute("SELECT 1 FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if exists is None:
                return None
            rows = conn.execute(
                "SELECT id, role FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT 2",
                (session_id,),
            ).fetchall()
            if rows:
                drop = [rows[0]["id"]]
                if rows[0]["role"] == "assistant" and len(rows) == 2 and rows[1]["role"] == "user":
                    drop.append(rows[1]["id"])
                marks = ",".join("?" for _ in drop)
                conn.execute(f"DELETE FROM messages WHERE id IN ({marks})", tuple(drop))
                conn.execute("UPDATE sessions SET updated_at = ? WHERE id = ?", (_now(), session_id))
        self._invalidate_usage()
        return self.get_session(session_id)

    def clear_turns(self, session_id: str) -> dict[str, Any] | None:
        """Remove every stored turn, keeping the conversation and its title. None if unknown."""
        with self._connect() as conn:
            exists = conn.execute("SELECT 1 FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if exists is None:
                return None
            conn.execute("DELETE FROM messages WHERE session_id = ?", (session_id,))
            conn.execute("UPDATE sessions SET updated_at = ? WHERE id = ?", (_now(), session_id))
        self._invalidate_usage()
        return self.get_session(session_id)

    def append_turn(
        self,
        session_id: str,
        query: str,
        answer: str,
        *,
        trace: dict[str, Any] | None = None,
        meta: dict[str, Any] | None = None,
        outcome: str | None = None,
    ) -> dict[str, Any] | None:
        """Store one user question and its answer. Returns None for an unknown session.

        ``outcome`` records how the answer ended: ``answered`` or ``failed``.
        Anything else (including None, used for turns from before outcomes were
        recorded) is stored as NULL, so the reader falls back to the old rule.
        """
        now = _now()
        clean_outcome = outcome if outcome in OUTCOMES else None
        with self._connect() as conn:
            exists = conn.execute("SELECT title FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if exists is None:
                return None
            conn.execute(
                "INSERT INTO messages (session_id, role, content, trace_json, meta_json, created_at) "
                "VALUES (?, 'user', ?, NULL, NULL, ?)",
                (session_id, _clip(query, QUERY_MAX), now),
            )
            conn.execute(
                "INSERT INTO messages (session_id, role, content, trace_json, meta_json, created_at, outcome) "
                "VALUES (?, 'assistant', ?, ?, ?, ?, ?)",
                (session_id, _clip(answer, CONTENT_MAX), _dumps(trace), _dumps(meta), now, clean_outcome),
            )
            title = exists["title"]
            if title == _TITLE_FALLBACK and query.strip():
                title = _clip(query, TITLE_MAX)
            conn.execute(
                "UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?",
                (title, now, session_id),
            )
        self._invalidate_usage()
        return self.get_session(session_id)

    def update_turn_plan(
        self,
        session_id: str,
        turn_id: int,
        plan_json: Any,
        run_results_json: Any,
    ) -> dict[str, Any] | None:
        """Store the edited plan steps and run history of one saved answer.

        The plan lives in the answer's ``meta_json`` under ``PLAN_META_KEY`` so
        other provenance fields stay untouched. Returns the stored plan, or None
        when the session or the assistant turn does not exist. Raises ValueError
        for malformed payloads (the route turns that into a 400).
        """
        steps = clean_plan_steps(plan_json)
        runs = clean_plan_runs(run_results_json)
        with self._connect() as conn:
            row = conn.execute(
                "SELECT meta_json FROM messages WHERE id = ? AND session_id = ? AND role = 'assistant'",
                (int(turn_id), session_id),
            ).fetchone()
            if row is None:
                return None
            meta = _loads(row["meta_json"])
            if not isinstance(meta, dict):
                meta = {}
            stored = {"steps": steps, "runs": runs, "updated_at": _now()}
            meta[PLAN_META_KEY] = stored
            conn.execute(
                "UPDATE messages SET meta_json = ? WHERE id = ?",
                (_dumps(meta), int(turn_id)),
            )
            conn.execute("UPDATE sessions SET updated_at = ? WHERE id = ?", (_now(), session_id))
        return {"turn_id": int(turn_id), **stored}

    def function_usage(self) -> list[dict[str, Any]]:
        """Calls per function code across every saved answer's trace.

        Each row is ``{code, calls, last_used_at}``. ``last_used_at`` is the
        newest answer that called the code. Codes never called in a saved
        answer are not listed. Sorted by calls (highest first), then code.
        """
        rows, _cached = self.usage_rows()
        return rows

    def usage_rows(self) -> tuple[list[dict[str, Any]], bool]:
        """The aggregated usage list and whether it came from the cache.

        Aggregation runs inside SQLite (``json_each`` over each answer's ``calls``),
        so trace JSON is never loaded into Python. The result is cached under a
        fingerprint of the saved answers (count of answers that carry a trace, and
        the newest id). Ids are AUTOINCREMENT, so an insert always moves the newest
        id, and a delete moves the count. Trace JSON is never rewritten in place
        (plan edits touch meta_json only), so the fingerprint is complete as long as
        every delete and insert goes through this store. Each of those calls
        ``_invalidate_usage`` as well. Without the JSON1 functions the old per-answer
        scan is used.
        """
        with self._connect() as conn:
            fp = conn.execute(_USAGE_FINGERPRINT_SQL).fetchone()
            fingerprint = (int(fp["n"]), int(fp["max_id"]))
            with self._usage_lock:
                cached = self._usage_cache
            if cached is not None and cached[0] == fingerprint:
                return [dict(row) for row in cached[1]], True
            try:
                rows = [
                    {"code": r["code"], "calls": int(r["calls"]), "last_used_at": r["last_used_at"]}
                    for r in conn.execute(_USAGE_SQL).fetchall()
                ]
            except sqlite3.OperationalError:
                rows = _scan_usage(conn)
        with self._usage_lock:
            self._usage_cache = (fingerprint, rows)
        return [dict(row) for row in rows], False

    def export_markdown(self, session_id: str) -> str | None:
        session = self.get_session(session_id)
        if session is None:
            return None
        lines = [
            f"# {session['title']}",
            "",
            f"Exported from showMe ASK on {_now()}. Messages: {session['message_count']}.",
            "",
        ]
        for msg in session["messages"]:
            heading = "You" if msg["role"] == "user" else "showMe"
            lines += [f"## {heading}", "", msg["content"], ""]
            trace = msg.get("trace") or {}
            calls = trace.get("calls") or []
            if msg["role"] == "assistant" and calls:
                lines += ["| Code | Status | Rows | Elapsed ms | As of |", "| --- | --- | --- | --- | --- |"]
                for c in calls:
                    lines.append(
                        f"| {c.get('code', '')} | {c.get('status', '')} | "
                        f"{'' if c.get('rows') is None else c['rows']} | "
                        f"{'' if c.get('elapsed_ms') is None else c['elapsed_ms']} | "
                        f"{c.get('as_of', '')} |"
                    )
                lines.append("")
            meta = msg.get("meta") or {}
            if msg["role"] == "assistant" and meta.get("method"):
                lines += [f"_Method: {meta.get('method')}. Model: {meta.get('model') or 'none'}._", ""]
        return "\n".join(lines).rstrip() + "\n"


def _apply_migrations(conn: sqlite3.Connection) -> None:
    """Add missing columns in place. Safe to run on every open."""
    for table, column, definition in _MIGRATIONS:
        present = {row[1] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}
        if column not in present:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")


def _dumps(value: Any) -> str | None:
    if value is None:
        return None
    return json.dumps(value, ensure_ascii=False, default=str)


def _loads(raw: str | None) -> Any:
    if not raw:
        return None
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return None


PLAN_META_KEY = "ask_plan"
PLAN_STEP_LIMIT = 50
PLAN_RUN_LIMIT = 20
_STEP_STATUSES = {"idle", "running", "done", "error", "blocked", "skipped"}


def _number_or_none(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if value == value and abs(value) != float("inf") else None


def _rows_or_none(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return int(value) if value == value and abs(value) != float("inf") else None


def clean_plan_steps(raw: Any) -> list[dict[str, Any]]:
    """Validate and bound plan steps. A null row count stays null (never zero)."""
    if not isinstance(raw, list):
        raise ValueError("steps must be a list")
    out: list[dict[str, Any]] = []
    for item in raw[:PLAN_STEP_LIMIT]:
        if not isinstance(item, dict):
            raise ValueError("each step must be an object")
        code = str(item.get("code") or "").strip().upper()[:32]
        params = item.get("params") if isinstance(item.get("params"), dict) else {}
        if len(json.dumps(params, default=str)) > 8_000:
            raise ValueError("step params are too large")
        status = str(item.get("status") or "idle")
        if status not in _STEP_STATUSES or status == "running":
            status = "idle"
        out.append({
            "id": str(item.get("id") or "")[:64],
            "code": code,
            "params": params,
            "enabled": bool(item.get("enabled", True)),
            "status": status,
            "elapsed_ms": _number_or_none(item.get("elapsed_ms")),
            "rows": _rows_or_none(item.get("rows")),
            "error": (str(item["error"])[:300] if isinstance(item.get("error"), str) else None),
        })
    return out


def clean_plan_runs(raw: Any) -> list[dict[str, Any]]:
    """Validate run history; keeps the newest PLAN_RUN_LIMIT runs."""
    if not isinstance(raw, list):
        raise ValueError("runs must be a list")
    out: list[dict[str, Any]] = []
    for item in raw[-PLAN_RUN_LIMIT:]:
        if not isinstance(item, dict):
            raise ValueError("each run must be an object")
        steps_raw = item.get("steps") if isinstance(item.get("steps"), list) else []
        steps: list[dict[str, Any]] = []
        for st in steps_raw[:PLAN_STEP_LIMIT]:
            if not isinstance(st, dict):
                continue
            status = str(st.get("status") or "idle")
            steps.append({
                "code": str(st.get("code") or "").strip().upper()[:32],
                "status": status if status in _STEP_STATUSES else "idle",
                "elapsed_ms": _number_or_none(st.get("elapsed_ms")),
                "rows": _rows_or_none(st.get("rows")),
            })
        out.append({
            "ran_at": str(item.get("ran_at") or "")[:40],
            "elapsed_ms": _number_or_none(item.get("elapsed_ms")),
            "steps": steps,
        })
    return out


_DEFAULT: ConversationStore | None = None


def default_store() -> ConversationStore:
    """Store under the app data directory, resolved at first use (honours SHOWME_HOME)."""
    global _DEFAULT
    from showme.app_paths import state_path

    target = state_path("assistant_conversations.sqlite")
    if _DEFAULT is None or _DEFAULT.path != target:
        _DEFAULT = ConversationStore(target)
    return _DEFAULT


__all__ = [
    "PLAN_META_KEY",
    "ConversationStore",
    "memory_terms",
    "CONTENT_MAX",
    "QUERY_MAX",
    "TITLE_MAX",
    "clean_plan_runs",
    "clean_plan_steps",
    "default_store",
]
