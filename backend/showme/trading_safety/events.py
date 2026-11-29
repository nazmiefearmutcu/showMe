"""Bounded log of safety decisions (risk rejections, queue decisions, kill switch)."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from .store import LOCK, read_json, write_json

EVENTS_FILE = "events.json"
MAX_EVENTS = 500


def _now() -> str:
    return datetime.now(tz=timezone.utc).isoformat()


def record_event(kind: str, **fields: Any) -> dict[str, Any]:
    entry = {"ts": _now(), "kind": kind, **fields}
    with LOCK:
        rows = read_json(EVENTS_FILE, [])
        rows.append(entry)
        write_json(EVENTS_FILE, rows[-MAX_EVENTS:])
    return entry


def list_events(limit: int = 100) -> list[dict[str, Any]]:
    with LOCK:
        rows = read_json(EVENTS_FILE, [])
    return list(reversed(rows[-max(1, min(limit, MAX_EVENTS)):]))
