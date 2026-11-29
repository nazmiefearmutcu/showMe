"""Saved connector datasets: mapped rows persisted under the app data directory.

A dataset is written once from the mapping wizard and reread by name or id. It is
user-supplied content from a connector call or a pasted sample, so every saved
document records its source, its rows path, the mapping and the save time. Nothing
is generated to fill a gap; missing values stay null.

Layout: ``<app_home>/runtime/connectors/datasets/<id>.json``.
"""

from __future__ import annotations

import json
import re
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from showme.app_paths import app_home

MAX_DATASET_ROWS = 5000
MAX_NAME = 80
_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,80}$")


def datasets_dir() -> Path:
    return app_home() / "runtime" / "connectors" / "datasets"


def _slug(text: str) -> str:
    cleaned = re.sub(r"[^a-z0-9]+", "-", (text or "").lower()).strip("-")
    return cleaned[:40] or "dataset"


def _path_for(dataset_id: str) -> Path | None:
    if not _ID_RE.match(dataset_id or ""):
        return None
    return datasets_dir() / f"{dataset_id}.json"


def save_dataset(name: str, *, source: dict[str, Any], rows_path: str,
                 mapping: list[dict[str, str]], rows: list[dict[str, Any]],
                 stats: dict[str, Any]) -> dict[str, Any]:
    """Persist a mapped dataset and return its metadata."""
    title = (name or "").strip()[:MAX_NAME]
    if not title:
        raise ValueError("Give the dataset a name.")
    if not mapping:
        raise ValueError("Map at least one field before saving.")
    now = datetime.now(timezone.utc)
    dataset_id = f"{_slug(title)}-{now.strftime('%Y%m%d%H%M%S')}-{secrets.token_hex(2)}"
    stored = rows[:MAX_DATASET_ROWS]
    doc = {
        "id": dataset_id,
        "name": title,
        "saved_at": now.isoformat(),
        "source": source,
        "rows_path": rows_path,
        "mapping": mapping,
        "stats": stats,
        "row_count": len(stored),
        "source_row_count": len(rows),
        "truncated": len(rows) > MAX_DATASET_ROWS,
        "rows": stored,
    }
    target = _path_for(dataset_id)
    if target is None:
        raise ValueError("Dataset id is not valid.")
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False, default=str), encoding="utf-8")
    tmp.replace(target)
    return _meta(doc)


def _meta(doc: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": doc.get("id"),
        "name": doc.get("name"),
        "saved_at": doc.get("saved_at"),
        "row_count": doc.get("row_count"),
        "source_row_count": doc.get("source_row_count", doc.get("row_count")),
        "truncated": bool(doc.get("truncated")),
        "columns": [m.get("column") for m in doc.get("mapping", [])],
        "source": doc.get("source"),
    }


def list_datasets() -> list[dict[str, Any]]:
    folder = datasets_dir()
    if not folder.is_dir():
        return []
    out: list[dict[str, Any]] = []
    for path in sorted(folder.glob("*.json")):
        try:
            out.append(_meta(json.loads(path.read_text(encoding="utf-8"))))
        except (OSError, ValueError):
            continue
    out.sort(key=lambda m: str(m.get("saved_at") or ""), reverse=True)
    return out


def get_dataset(dataset_id: str) -> dict[str, Any] | None:
    path = _path_for(dataset_id)
    if path is None or not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
