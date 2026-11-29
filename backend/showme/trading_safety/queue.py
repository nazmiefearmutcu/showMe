"""Semi-automatic approval queue.

Orders raised by bots, agents or workflows (never manual tickets) wait here as
``pending`` until a human approves or rejects them. Each item expires after
``queue_expiry_seconds`` because the price a bot saw decays.

Lifecycle: pending -> approving -> approved | failed, or pending -> rejected |
expired. ``approving`` is a claim so a double click cannot submit twice; an
``approving`` item older than the claim timeout is marked failed on the next
sweep, because the broker may already have accepted it and must be checked.
"""
from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from .store import LOCK, read_json, write_json

QUEUE_FILE = "approval_queue.json"
CLAIM_TIMEOUT = timedelta(seconds=120)
TERMINAL = ("approved", "rejected", "expired", "failed")


class UnknownQueueItem(KeyError):
    pass


class QueueConflict(RuntimeError):
    pass


def _now() -> datetime:
    return datetime.now(tz=timezone.utc)


def _load() -> list[dict[str, Any]]:
    rows = read_json(QUEUE_FILE, [])
    return rows if isinstance(rows, list) else []


def _save(rows: list[dict[str, Any]]) -> None:
    write_json(QUEUE_FILE, rows)


def _sweep(rows: list[dict[str, Any]], now: datetime) -> bool:
    changed = False
    for row in rows:
        if row["status"] == "pending" and datetime.fromisoformat(row["expires_at"]) <= now:
            row["status"] = "expired"
            row["decided_at"] = now.isoformat()
            row["decision_reason"] = "expired before approval"
            changed = True
        elif row["status"] == "approving" and datetime.fromisoformat(row["claimed_at"]) + CLAIM_TIMEOUT <= now:
            row["status"] = "failed"
            row["decided_at"] = now.isoformat()
            row["decision_reason"] = (
                "approval was interrupted before the broker answered; "
                "check the order book before resubmitting"
            )
            changed = True
    return changed


def enqueue(
    *,
    broker: str,
    origin: str,
    symbol: str,
    side: str,
    quantity: float,
    order_type: str,
    time_in_force: str,
    limit_price: float | None,
    stop_price: float | None,
    notes: str,
    reference_price: float | None,
    expiry_seconds: int,
) -> dict[str, Any]:
    now = _now()
    item = {
        "id": uuid.uuid4().hex,
        "created_at": now.isoformat(),
        "expires_at": (now + timedelta(seconds=expiry_seconds)).isoformat(),
        "broker": broker,
        "origin": origin,
        "symbol": symbol.upper(),
        "side": side,
        "quantity": float(quantity),
        "order_type": order_type,
        "time_in_force": time_in_force,
        "limit_price": limit_price,
        "stop_price": stop_price,
        "notes": notes,
        "reference_price": reference_price,
        "reference_at": now.isoformat(),
        "status": "pending",
        "decided_at": None,
        "decision_reason": None,
        "claimed_at": None,
        "order_id": None,
    }
    with LOCK:
        rows = _load()
        _sweep(rows, now)
        rows.append(item)
        _save(rows[-1000:])
    return item


def list_items(status: str | None = None) -> list[dict[str, Any]]:
    now = _now()
    with LOCK:
        rows = _load()
        if _sweep(rows, now):
            _save(rows)
    if status:
        rows = [r for r in rows if r["status"] == status]
    return list(reversed(rows))


def get(item_id: str) -> dict[str, Any]:
    with LOCK:
        rows = _load()
        if _sweep(rows, _now()):
            _save(rows)
    for row in rows:
        if row["id"] == item_id:
            return row
    raise UnknownQueueItem(item_id)


def claim(item_id: str) -> dict[str, Any]:
    """Atomically move a pending, unexpired item to ``approving``."""
    now = _now()
    with LOCK:
        rows = _load()
        _sweep(rows, now)
        for row in rows:
            if row["id"] != item_id:
                continue
            if row["status"] != "pending":
                raise QueueConflict(f"item is {row['status']}, not pending")
            row["status"] = "approving"
            row["claimed_at"] = now.isoformat()
            _save(rows)
            return row
    raise UnknownQueueItem(item_id)


def finish(item_id: str, status: str, *, reason: str | None = None, order_id: str | None = None) -> dict[str, Any]:
    if status not in TERMINAL:
        raise ValueError(f"not a terminal status: {status}")
    now = _now()
    with LOCK:
        rows = _load()
        for row in rows:
            if row["id"] == item_id:
                row["status"] = status
                row["decided_at"] = now.isoformat()
                row["decision_reason"] = reason
                row["order_id"] = order_id
                _save(rows)
                return row
    raise UnknownQueueItem(item_id)


def reject_pending(item_id: str, reason: str) -> dict[str, Any]:
    now = _now()
    with LOCK:
        rows = _load()
        _sweep(rows, now)
        for row in rows:
            if row["id"] != item_id:
                continue
            if row["status"] != "pending":
                raise QueueConflict(f"item is {row['status']}, not pending")
            row["status"] = "rejected"
            row["decided_at"] = now.isoformat()
            row["decision_reason"] = reason
            _save(rows)
            return row
    raise UnknownQueueItem(item_id)


def reject_all_pending(broker: str | None, reason: str) -> list[str]:
    """Reject every pending item (optionally for one broker). Returns the ids."""
    now = _now()
    ids: list[str] = []
    with LOCK:
        rows = _load()
        _sweep(rows, now)
        for row in rows:
            if row["status"] != "pending":
                continue
            if broker is not None and row["broker"] != broker:
                continue
            row["status"] = "rejected"
            row["decided_at"] = now.isoformat()
            row["decision_reason"] = reason
            ids.append(row["id"])
        if ids:
            _save(rows)
    return ids
