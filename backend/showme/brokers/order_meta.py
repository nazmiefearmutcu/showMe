"""Local sidecar for showMe-only order metadata on live (non-PAPER) venues.

Live venues do not store showMe's equity ``product_type`` (delivery, intraday,
margin) on their order records, so it is written here instead, keyed by the
broker name and the broker's own order id. The file lives under
``<app_home>/state/broker/order_meta.json``. Only values showMe itself
submitted are recorded; nothing is inferred for orders placed elsewhere.

Reads and writes never raise to the caller: a missing or corrupt file reads as
"no metadata", and a failed write is reported through the return value so the
order response can say the product type was not stored.
"""
from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from typing import Any

from showme.app_paths import app_home

_LOCK = threading.RLock()
_MAX_ENTRIES = 5000


def _path() -> Path:
    return app_home() / "state" / "broker" / "order_meta.json"


def _load() -> dict[str, dict[str, Any]]:
    try:
        raw = json.loads(_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return raw if isinstance(raw, dict) else {}


def _key(broker: str, order_id: str) -> str:
    return f"{broker}:{order_id}"


def record_order_meta(broker: str, order_id: str, meta: dict[str, Any]) -> bool:
    """Store ``meta`` for one order. Returns False when the store could not be written."""
    if not broker or not order_id:
        return False
    with _LOCK:
        data = _load()
        data[_key(broker, order_id)] = {**meta}
        if len(data) > _MAX_ENTRIES:
            for old in list(data)[: len(data) - _MAX_ENTRIES]:
                data.pop(old, None)
        path = _path()
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(data, sort_keys=True), encoding="utf-8")
            os.replace(tmp, path)
        except OSError:
            return False
        return True


def order_meta(broker: str, order_id: str) -> dict[str, Any] | None:
    with _LOCK:
        found = _load().get(_key(broker, order_id))
    return dict(found) if isinstance(found, dict) else None


def enrich_rows(broker: str, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Attach stored ``product_type`` to order dicts that carry an ``id``."""
    with _LOCK:
        data = _load()
    for row in rows:
        meta = data.get(_key(broker, str(row.get("id") or "")))
        if isinstance(meta, dict) and meta.get("product_type"):
            row.setdefault("product_type", meta["product_type"])
            row["product_type_source"] = "local_order_meta"
    return rows
