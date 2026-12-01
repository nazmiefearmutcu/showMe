"""Per-candidate evidence counts for the best-symbol agent.

The agent ranks candidates by running real functions. Each function row is
classified as one of:

* ``live``        the function reported ``data_mode == "live"``
* ``cached``      the function reported ``data_mode == "cached"``; ``as_of`` gives when the cached data was fetched
* ``synthetic``   a transparent fast-probe payload (not market data), or a function that reported ``synthetic``
* ``failed``      the function raised or returned an error status
* ``unreported``  the function succeeded but reported no mode, so it is never guessed into live or cached
* ``not_applicable`` the function does not apply to one candidate; it is left out of every count
* ``skipped``     the live run's time budget ended before the call started; left out of every count

Counts are honest: ``live`` and ``cached`` are ``None`` (not reported) when no
row of a candidate reported a data mode, so an unknown mode never shows as zero.
"""
from __future__ import annotations

from collections.abc import Iterable
from typing import Any

KNOWN_MODES = frozenset({"live", "cached", "synthetic"})
# Reason the runner gives for transparent fast-probe rows (no live call was made).
PROBE_REASON = "agent nonblocking probe"
PROBE_MODE_TAG = "agent_fast_probe"
_FAILED_STATUSES = frozenset({"fail", "failed", "error", "timeout", "unavailable"})
_NOT_APPLICABLE = "not_applicable"
_SKIPPED = "skipped"


def payload_data_mode(payload: Any) -> str | None:
    """The data mode a function payload reports, normalised; None when it reports none."""
    if not isinstance(payload, dict):
        return None
    if payload.get("probe_mode") == PROBE_MODE_TAG:
        return "synthetic"
    raw = payload.get("data_mode")
    if isinstance(raw, str) and raw.strip().lower() in KNOWN_MODES:
        return raw.strip().lower()
    return None


def payload_as_of(payload: Any) -> str | None:
    """When the function's data was fetched, if the payload says so (``fetched_at`` or ``as_of``)."""
    if not isinstance(payload, dict):
        return None
    for key in ("fetched_at", "as_of"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def classify_row(row: dict[str, Any]) -> str:
    """One function row's evidence class (see module docstring)."""
    status = str(row.get("status") or "").lower()
    if status == _NOT_APPLICABLE:
        return _NOT_APPLICABLE
    if status == _SKIPPED:
        return _SKIPPED
    if status in _FAILED_STATUSES:
        return "failed"
    mode = row.get("data_mode")
    if isinstance(mode, str) and mode.strip().lower() in KNOWN_MODES:
        return mode.strip().lower()
    if row.get("reason") == PROBE_REASON:
        return "synthetic"
    return "unreported"


def candidate_mode_counts(function_rows: Iterable[dict[str, Any]]) -> dict[str, Any]:
    """Per-candidate counts: ``live``, ``cached``, ``failed``, ``synthetic`` and ``unreported``.

    ``live`` and ``cached`` are ``None`` (not reported) unless every counted row
    reported a mode. ``cached_as_of`` is the oldest cached timestamp, or None.
    """
    tally = {"live": 0, "cached": 0, "failed": 0, "synthetic": 0, "unreported": 0}
    skipped = 0
    cached_stamps: list[str] = []
    for row in function_rows:
        cls = classify_row(row)
        if cls == _NOT_APPLICABLE:
            continue
        if cls == _SKIPPED:
            skipped += 1
            continue
        tally[cls] += 1
        if cls == "cached":
            stamp = row.get("as_of")
            if isinstance(stamp, str) and stamp.strip():
                cached_stamps.append(stamp.strip())
    reported = any(tally[mode] for mode in KNOWN_MODES)
    # A success with no reported mode could be either live or cached, so while any exist the split is unknown.
    split_known = reported and tally["unreported"] == 0
    return {
        "live": tally["live"] if split_known else None,
        "cached": tally["cached"] if split_known else None,
        "failed": tally["failed"],
        "synthetic": tally["synthetic"],
        "unreported": tally["unreported"],
        "skipped": skipped,
        "data_mode_reported": reported,
        "cached_as_of": min(cached_stamps) if cached_stamps else None,
    }


def attach_mode_counts(report: dict[str, Any], *, include_functions: bool) -> dict[str, Any]:
    """Adds ``modes`` to each ranked row and drops the function rows unless the caller asked for them."""
    # ``best`` is usually the same object as ``ranked[0]``: handle each row once.
    seen: set[int] = set()
    rows = [report.get("best"), *(report.get("ranked") or [])]
    for row in rows:
        if not isinstance(row, dict) or id(row) in seen:
            continue
        seen.add(id(row))
        function_rows = [f for f in (row.get("functions") or []) if isinstance(f, dict)]
        row["modes"] = candidate_mode_counts(function_rows)
        if not include_functions:
            # Same shape as before: the runtime sends an empty list when the caller did not ask for rows.
            row["functions"] = []
    return report


__all__ = [
    "KNOWN_MODES",
    "attach_mode_counts",
    "candidate_mode_counts",
    "classify_row",
    "payload_as_of",
    "payload_data_mode",
]
