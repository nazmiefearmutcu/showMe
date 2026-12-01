"""Storage manager: disk usage, clearing caches and rotated logs, and a
read-only SQL console over the app's own SQLite databases.

Only three things are ever deleted: files under ``cache/`` and the rotated
log backups (``logs/sidecar.log.N`` and ``logs/crash/``). ``runtime/`` and
``state/`` hold the user's alerts, watchlists and credentials and are never
touched. The SQL console opens a database read-only, allows a single SELECT
statement, caps the rows returned and stops a query that runs too long.
"""

from __future__ import annotations

import re
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

from showme.app_paths import app_home

MAX_ROWS = 500
MAX_QUERY_CHARS = 2000
QUERY_BUDGET_S = 3.0
_DB_SUFFIXES = (".db", ".sqlite", ".sqlite3")
# Files whose names say they hold secrets are never opened by the console.
_SECRETISH = re.compile(r"(secret|credential|token|vault|key|webauthn|passw|cookie|session|auth)", re.IGNORECASE)
_ROTATED_LOG = re.compile(r"^sidecar\.log\.\d+$")

_ALLOWED_ACTIONS = frozenset(
    {
        sqlite3.SQLITE_SELECT,
        sqlite3.SQLITE_READ,
        sqlite3.SQLITE_FUNCTION,
    }
)


class StorageError(ValueError):
    """A request the storage manager refuses, with the reason for the user."""


def _home() -> Path:
    return app_home()


def _dir_bytes(path: Path) -> tuple[int, int]:
    """(bytes, file count) under ``path``; symlinks are not followed."""
    total = 0
    count = 0
    if not path.exists():
        return 0, 0
    for p in path.rglob("*"):
        try:
            if p.is_file() and not p.is_symlink():
                total += p.stat().st_size
                count += 1
        except OSError:
            continue
    return total, count


def database_files() -> list[Path]:
    """SQLite database files under the app home, excluding names that look like secrets."""
    home = _home()
    if not home.exists():
        return []
    found: list[Path] = []
    for p in home.rglob("*"):
        try:
            if not (p.is_file() and not p.is_symlink()):
                continue
        except OSError:
            continue
        if p.suffix.lower() in _DB_SUFFIXES and not _SECRETISH.search(p.name):
            found.append(p)
    return sorted(found)


def usage() -> dict[str, Any]:
    home = _home()
    folders: dict[str, dict[str, Any]] = {}
    for name, clearable in (
        ("cache", True),
        ("logs", True),
        ("runtime", False),
        ("state", False),
    ):
        size, count = _dir_bytes(home / name)
        folders[name] = {"bytes": size, "files": count, "clearable": clearable}
    dbs = [
        {
            "path": str(p.relative_to(home)).replace("\\", "/"),
            "bytes": p.stat().st_size,
        }
        for p in database_files()
    ]
    total = sum(f["bytes"] for f in folders.values())
    return {
        "home": str(home),
        "total_bytes": total,
        "folders": folders,
        "databases": dbs,
        "as_of": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "note": "Sizes are measured now. Only cache and rotated logs can be cleared.",
    }


def _log_files() -> list[Path]:
    """Rotated log backups and crash reports. The live sidecar.log is never listed."""
    logs = _home() / "logs"
    if not logs.exists():
        return []
    out = [p for p in logs.iterdir() if p.is_file() and _ROTATED_LOG.match(p.name)]
    crash = logs / "crash"
    if crash.exists():
        out.extend(p for p in crash.rglob("*") if p.is_file() and not p.is_symlink())
    return out


def _cache_files() -> list[Path]:
    cache = _home() / "cache"
    if not cache.exists():
        return []
    return [p for p in cache.rglob("*") if p.is_file() and not p.is_symlink()]


def clear(category: str) -> dict[str, Any]:
    """Delete the files of one clearable category and report what was removed."""
    if category not in ("cache", "logs"):
        raise StorageError("only the cache and the old log files can be cleared")
    targets = _cache_files() if category == "cache" else _log_files()
    removed = 0
    freed = 0
    failed = 0
    for p in targets:
        try:
            size = p.stat().st_size
            p.unlink()
            removed += 1
            freed += size
        except OSError:
            failed += 1
    return {"category": category, "removed_files": removed, "freed_bytes": freed, "failed": failed}


def _resolve_database(relative: str) -> Path:
    if not relative or len(relative) > 300 or relative.startswith(("/", "\\")) or ".." in relative.split("/"):
        raise StorageError("unknown database")
    wanted = (_home() / relative).resolve()
    allowed = {p.resolve() for p in database_files()}
    if wanted not in allowed:
        raise StorageError("unknown database")
    return wanted


def _authorizer(action: int, *_args: Any) -> int:
    return sqlite3.SQLITE_OK if action in _ALLOWED_ACTIONS else sqlite3.SQLITE_DENY


def run_query(relative: str, query: str) -> dict[str, Any]:
    """Run one SELECT against a database, read-only. Refuses anything else."""
    path = _resolve_database(relative)
    text = (query or "").strip().rstrip(";").strip()
    if not text:
        raise StorageError("write a SELECT query")
    if len(text) > MAX_QUERY_CHARS:
        raise StorageError(f"the query is longer than {MAX_QUERY_CHARS} characters")
    if ";" in text:
        raise StorageError("one statement at a time")
    if not re.match(r"^(select|with)\b", text, re.IGNORECASE):
        raise StorageError("only SELECT queries can run here")

    # as_uri() percent-encodes "#", "%" and spaces; a raw path would be cut at "#".
    uri = f"{path.as_uri()}?mode=ro"
    started = time.monotonic()
    deadline = started + QUERY_BUDGET_S
    timed_out = threading.Event()

    def _progress() -> int:
        if time.monotonic() > deadline:
            timed_out.set()
            return 1
        return 0

    try:
        conn = sqlite3.connect(uri, uri=True, timeout=1.0)
    except sqlite3.Error as exc:
        raise StorageError(f"could not open the database: {exc}") from exc
    try:
        conn.set_authorizer(_authorizer)
        conn.set_progress_handler(_progress, 10_000)
        cur = conn.execute(text)
        columns = [d[0] for d in (cur.description or [])]
        rows = cur.fetchmany(MAX_ROWS + 1)
    except sqlite3.Error as exc:
        if timed_out.is_set():
            raise StorageError(f"the query stopped after {QUERY_BUDGET_S:g} s") from exc
        raise StorageError(str(exc)) from exc
    finally:
        conn.close()
    truncated = len(rows) > MAX_ROWS
    rows = rows[:MAX_ROWS]
    return {
        "database": relative,
        "columns": columns,
        "rows": [list(r) for r in rows],
        "row_count": len(rows),
        "truncated": truncated,
        "elapsed_ms": round((time.monotonic() - started) * 1000),
        "max_rows": MAX_ROWS,
        "mode": "read-only",
    }


__all__ = ["MAX_ROWS", "StorageError", "clear", "database_files", "run_query", "usage"]
