"""Declared ``data_mode`` for function results (modesweep, 2026-11-29).

The pane chrome reads ``metadata.data_mode`` first and only falls back to the
source-name classifier when it is absent. A calculator, a local store or an
official-release reader that declares nothing is therefore labelled from its
source names, which is how user-input results once earned a LIVE pill.

Two rules are applied to every result that leaves :meth:`BaseFunction.execute_timed`:

1. A handler-declared default (``DATA_MODE`` class attribute) is stamped on an
   ok result that carries no mode of its own. Only non-live handlers declare
   one (``modeled``, ``user_supplied``, ``reference``, ``user_input``); a live
   feed never does, so its mode still comes from the server's source check.
2. A failure status is stamped as the honest failure mode whatever the class
   declares: ``provider_unavailable`` / ``not_configured`` / ``empty`` keep
   their name, every other error status becomes ``unavailable``.

A mode the handler already set is never overwritten, and ``live`` is always
set to ``False`` for a stamped mode so the envelope cannot claim liveness.
"""

from __future__ import annotations

from typing import Any

from showme.engine.core.base_function import FunctionResult

#: Failure statuses that keep their own name as the data mode.
_NAMED_FAILURE_MODES = {
    "provider_unavailable": "provider_unavailable",
    "not_configured": "not_configured",
    "empty": "empty",
}

#: Statuses that mean "answered, nothing to show" but are not data.
_SUCCESS_STATUSES = frozenset({"", "ok", "success", "live", "partial", "complete"})


def _status_of(result: FunctionResult) -> str:
    data = result.data
    if isinstance(data, dict):
        status = data.get("status")
        if isinstance(status, str) and status:
            return status.strip().lower()
    state = (result.metadata or {}).get("data_state")
    return str(state or "").strip().lower()


def failure_mode_for(status: str) -> str | None:
    """Honest data mode for a failure status, or ``None`` for a success status."""
    if status in _SUCCESS_STATUSES:
        return None
    if status in _NAMED_FAILURE_MODES:
        return _NAMED_FAILURE_MODES[status]
    if status.startswith("empty") or status == "no_data":
        return "empty"
    return "unavailable"


def apply_data_mode(result: FunctionResult, declared: str | None) -> FunctionResult:
    """Stamp the honest data mode on ``result`` where it carries none."""
    metadata: dict[str, Any] = dict(result.metadata or {})
    if metadata.get("data_mode"):
        result.metadata = metadata
        return result
    mode = failure_mode_for(_status_of(result))
    if mode is None:
        mode = declared
    if mode:
        metadata["data_mode"] = mode
        metadata.setdefault("live", False)
    result.metadata = metadata
    return result
