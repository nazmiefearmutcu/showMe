"""Process-local ledger of connector outcomes, used by the CONX connector pane.

Adapters report every upstream success and failure here (see the hooks in
``engine/core/base_data_source.py`` and ``providers/base.py``). The ledger keeps
only the last success time and the last error per connector name, in memory.
Nothing is persisted and nothing is invented: a connector with no entry has
"not observed this session" status, which the UI shows as such.

The stream hub is exposed through a probe callable registered by the server, so
this module never constructs the hub itself.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from datetime import datetime, timezone
from typing import Any

LOG = logging.getLogger(__name__)

_lock = threading.Lock()
_last_success: dict[str, str] = {}
_last_error: dict[str, dict[str, str]] = {}
_hub_probe: Callable[[], Any] | None = None

_MAX_MESSAGE = 300


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _clean(message: object) -> str:
    text = str(message) or type(message).__name__
    try:
        from showme.providers.base import redact_secrets

        text = redact_secrets(text)
    except Exception:  # noqa: BLE001 - redaction must never break the hook
        pass
    return text[:_MAX_MESSAGE]


def record_success(name: str) -> None:
    """Note a successful upstream call for connector ``name``; clears its last error."""
    if not name:
        return
    with _lock:
        _last_success[name] = _now_iso()
        _last_error.pop(name, None)


def record_failure(name: str, message: object) -> None:
    """Note a failed upstream call for connector ``name``. The message is redacted."""
    if not name:
        return
    with _lock:
        _last_error[name] = {"at": _now_iso(), "message": _clean(message)}


def last_success(name: str) -> str | None:
    with _lock:
        return _last_success.get(name)


def last_error(name: str) -> dict[str, str] | None:
    with _lock:
        found = _last_error.get(name)
        return dict(found) if found else None


def reset() -> None:
    """Test helper: forget every recorded outcome."""
    with _lock:
        _last_success.clear()
        _last_error.clear()


def set_hub_probe(probe: Callable[[], Any] | None) -> None:
    """Register a zero-argument callable returning the live StreamHub or None.

    The probe must not construct the hub; it should return None until the server
    has created it.
    """
    global _hub_probe
    _hub_probe = probe


def stream_hub() -> Any | None:
    """The live StreamHub if the server registered one and it exists, else None."""
    probe = _hub_probe
    if probe is None:
        return None
    try:
        return probe()
    except Exception as exc:  # noqa: BLE001
        LOG.debug("connector_state: hub probe failed: %s", exc)
        return None


__all__ = [
    "record_success",
    "record_failure",
    "last_success",
    "last_error",
    "reset",
    "set_hub_probe",
    "stream_hub",
]
