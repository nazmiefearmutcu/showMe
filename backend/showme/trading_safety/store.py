"""Atomic JSON persistence for trading safety state.

Corrupt or unreadable files raise :class:`SafetyStoreCorrupt` instead of
being silently replaced: callers that gate live orders must fail closed.
"""
from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from typing import Any

from showme.app_paths import app_home

LOCK = threading.RLock()


class SafetyStoreCorrupt(RuntimeError):
    """A safety state file exists but cannot be parsed."""


def safety_dir() -> Path:
    path = app_home() / "trading_safety"
    path.mkdir(parents=True, exist_ok=True)
    return path


def read_json(name: str, default: Any) -> Any:
    path = safety_dir() / name
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return default
    if not raw.strip():
        return default
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise SafetyStoreCorrupt(f"{name} is unreadable: {exc}") from exc


def write_json(name: str, data: Any) -> None:
    path = safety_dir() / name
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2, sort_keys=True), encoding="utf-8")
    os.replace(tmp, path)
