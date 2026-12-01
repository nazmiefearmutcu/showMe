"""Declared ``data_mode`` for function results (modesweep, 2026-11-29).

The pane chrome reads ``metadata.data_mode`` first and only falls back to the
source-name classifier when it is absent. A calculator, a local store or an
official-release reader that declares nothing is therefore labelled from its
source names, which is how user-input results once earned a LIVE pill.

Two rules are applied to every result that leaves :meth:`BaseFunction.execute_timed`:

1. A failure status is stamped as the honest failure mode whatever the class
   declares: ``provider_unavailable`` / ``not_configured`` / ``empty`` keep
   their name, every explicit error status becomes ``unavailable``. Statuses
   that describe success or a non-error state (``reference``, ``computed``,
   ``found``, ``stale``, ...) are never turned into a failure.
2. Otherwise an ok result that carries no mode of its own gets the handler's
   ``DATA_MODE`` class default. A ``modeled`` default becomes ``partial_live``
   when the result consumed a live market or rate feed (for example a DCF
   whose dividend came from yfinance, or Greeks priced on a yfinance history),
   so the envelope does not present provider-fed numbers as purely modelled.

A mode the handler already set is never overwritten, and ``live`` is always
set to ``False`` for a stamped mode, so the envelope cannot claim liveness
that the handler did not earn.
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

#: Statuses that mean "nothing to show" without being an error.
_EMPTY_STATUSES = frozenset({"no_data", "no_matches", "no_overlap", "empty_portfolio"})

#: Explicit error / unavailable statuses emitted by handlers. Anything not listed
#: (success-like or informational, e.g. ``reference``, ``computed``, ``found``,
#: ``stale``, ``warming``) is left to the declared default or the server.
_FAILURE_STATUSES = frozenset({
    "error",
    "failed",
    "run_failed",
    "run_timed_out",
    "timeout",
    "timed_out",
    "calc_error",
    "write_error",
    "input_error",
    "invalid",
    "invalid_input",
    "invalid_request",
    "invalid_window",
    "invalid_perturbation",
    "dsl_parse_error",
    "unsupported",
    "unsupported_algo",
    "unsupported_predicate",
    "not_implemented",
    "not_computed",
    "unreadable",
    "unavailable",
    "data_unavailable",
    "source_unavailable",
    "market_unavailable",
    "explicit_unavailable",
    "archive_unavailable",
    "unavailable_non_macos",
    "denied_non_macos",
    "needs_input",
    "input_required",
    "needs_data",
    "needs_key",
    "key_missing",
    "insufficient_data",
    "insufficient_history",
    "insufficient_coverage",
    "insufficient",
    "no_price",
    "no_price_history",
    "no_iv",
    "no_shares",
    "negative_value",
    "blocked",
})

#: Live provider sources. A ``modeled`` default is upgraded to ``partial_live``
#: when the result lists one of these among its sources.
_LIVE_INPUT_SOURCES = frozenset({"yfinance", "fred", "ecb", "exchangerate_host"})


def _status_of(result: FunctionResult) -> str:
    data = result.data
    if isinstance(data, dict):
        status = data.get("status")
        if isinstance(status, str) and status:
            return status.strip().lower()
    state = (result.metadata or {}).get("data_state")
    return str(state or "").strip().lower()


def failure_mode_for(status: str) -> str | None:
    """Honest data mode for a failure status, or ``None`` when it is not a failure."""
    if status in _NAMED_FAILURE_MODES:
        return _NAMED_FAILURE_MODES[status]
    if status.startswith("empty") or status in _EMPTY_STATUSES:
        return "empty"
    if status in _FAILURE_STATUSES:
        return "unavailable"
    return None


def _uses_live_input(result: FunctionResult) -> bool:
    return any(str(source).strip().lower() in _LIVE_INPUT_SOURCES for source in (result.sources or []))


def apply_data_mode(result: FunctionResult, declared: str | None) -> FunctionResult:
    """Stamp the honest data mode on ``result`` where it carries none."""
    metadata: dict[str, Any] = dict(result.metadata or {})
    if metadata.get("data_mode"):
        result.metadata = metadata
        return result
    mode = failure_mode_for(_status_of(result))
    if mode is None:
        mode = declared
        if mode == "modeled" and _uses_live_input(result):
            mode = "partial_live"
    if mode:
        metadata["data_mode"] = mode
        metadata["live"] = False
    result.metadata = metadata
    return result
