"""Live best-symbol run: real function outputs, a short cache, and a data mode per evidence row.

The ranker in ``_agent_runtime`` answers the dry-run question (``execute_functions`` false) with
transparent synthetic ``agent_fast_probe`` payloads. This module answers the live question: every
candidate runs the real read-only functions, and each function row says where its output came from:

* ``live``      the function reported ``data_mode == "live"`` on a fresh call; ``as_of`` is when it was fetched
* ``cached``    the output was served from this process's cache (``as_of`` is when it was first fetched),
                or the function itself reported ``data_mode == "cached"``
* ``None``      the function reported no data mode, so it is never guessed into live or cached
* failed rows   carry ``status: "fail"`` and contribute no ranking weight

Only fresh outputs that reported ``live`` (and are not fallbacks) enter the cache, so a cached answer is
always a real answer. The cache is bounded and expires after ``LIVE_CACHE_TTL_S`` seconds. Nothing here
invents a value: an absent split stays ``None`` in the evidence counts (see ``agent_evidence``).

The scoring rules (weights, signal density, PORT_OPT not-applicable handling) are the runtime's own, so a
live run ranks with the same method as before; only the evidence labelling and the cache are new.
"""

from __future__ import annotations

import asyncio
import json
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from showme.server_routes import _agent_runtime as rt
from showme.server_routes.agent_evidence import payload_as_of, payload_data_mode

LIVE_CACHE_TTL_S = 300.0
LIVE_CACHE_MAX_ENTRIES = 512
LIVE_METHOD = "all_function_symbol_agent_v2_live"
LIVE_METHODOLOGY = (
    "Each candidate runs the real read-only functions. A row is labelled live when the function reported a "
    "fresh live answer, cached when it was served from the last 5 minutes of real answers (with the time "
    "they were fetched), and unlabelled when the function reports no data mode. Failed calls carry no weight. "
    "Scores are signal density from the function outputs, not model confidence."
)


@dataclass(frozen=True)
class _CallOutcome:
    """What one function call contributed to a candidate's evidence."""

    status: str  # "pass" or "fail"
    payload: dict[str, Any]
    data_mode: str | None
    as_of: str | None
    from_cache: bool
    reason: str = ""


@dataclass(frozen=True)
class _CachedOutput:
    payload: dict[str, Any]
    fetched_at: str
    stored_at: float


_CACHE: "OrderedDict[str, _CachedOutput]" = OrderedDict()
_CACHE_LOCK = threading.Lock()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def cache_key(code: str, params: dict[str, Any]) -> str:
    return f"{code.upper()}|{json.dumps(params, sort_keys=True, default=str)}"


def cache_get(key: str, *, now: float | None = None, ttl: float = LIVE_CACHE_TTL_S) -> _CachedOutput | None:
    """A cached real output younger than ``ttl`` seconds, or None."""
    moment = time.monotonic() if now is None else now
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
        if hit is None:
            return None
        if moment - hit.stored_at > ttl:
            _CACHE.pop(key, None)
            return None
        _CACHE.move_to_end(key)
        return hit


def cache_put(key: str, payload: dict[str, Any], fetched_at: str, *, now: float | None = None) -> None:
    moment = time.monotonic() if now is None else now
    with _CACHE_LOCK:
        _CACHE[key] = _CachedOutput(payload=payload, fetched_at=fetched_at, stored_at=moment)
        _CACHE.move_to_end(key)
        while len(_CACHE) > LIVE_CACHE_MAX_ENTRIES:
            _CACHE.popitem(last=False)


def clear_live_cache() -> None:
    with _CACHE_LOCK:
        _CACHE.clear()


def live_cache_size() -> int:
    with _CACHE_LOCK:
        return len(_CACHE)


def _row_mode_and_stamp(payload: dict[str, Any], fetched_at: str) -> tuple[str | None, str]:
    """Data mode and as-of stamp of a fresh live call's payload."""
    metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    if metadata.get("fallback"):
        # A fallback payload is a placeholder, whatever mode it names: it carries no evidence label.
        return None, fetched_at
    reported = payload_data_mode(payload)
    stamp = payload_as_of(payload) or fetched_at
    if reported == "live":
        return "live", stamp
    if reported == "cached":
        return "cached", stamp
    return None, stamp


async def _call_function(
    code: str,
    params: dict[str, Any],
    timeout: float,
    *,
    use_cache: bool,
    deadline: float | None = None,
) -> _CallOutcome:
    """Run one function for one candidate, or serve its real output from the cache.

    Past ``deadline`` (a ``time.monotonic`` instant) a fresh call is not started: the row is
    ``skipped``. Cached real outputs are still served, since they cost nothing.
    """
    key = cache_key(code, params)
    if use_cache:
        hit = cache_get(key)
        if hit is not None:
            return _CallOutcome("pass", hit.payload, "cached", hit.fetched_at, True)
    if deadline is not None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return _CallOutcome("skipped", {}, None, None, False, "route time budget reached")
        timeout = min(timeout, max(0.5, remaining))
    try:
        result = await asyncio.wait_for(rt._execute_showme_function(code, params), timeout=timeout)
        if hasattr(result, "to_dict"):
            payload = rt.sanitize_function_payload(code, params, rt.json_safe(result.to_dict()))
        elif isinstance(result, dict):
            payload = rt.sanitize_function_payload(code, params, rt.json_safe(result))
        else:
            payload = rt.sanitize_function_payload(code, params, rt.json_safe({"code": code, "data": result}))
    except Exception as exc:  # noqa: BLE001 - a failed call is a failed row, never a zero
        reason = str(exc) or type(exc).__name__
        payload = rt.fallback_function_payload(code, params, reason, type(exc).__name__)
        return _CallOutcome("fail", payload, None, None, False, reason)
    fetched_at = _now_iso()
    mode, stamp = _row_mode_and_stamp(payload, fetched_at)
    if use_cache and mode == "live":
        cache_put(key, payload, stamp)
    return _CallOutcome("pass", payload, mode, stamp, False)


async def run_live_best_symbol(request: dict[str, Any]) -> dict[str, Any]:
    """Rank candidates by real function outputs. ``use_cache: false`` bypasses the cache."""
    candidates = rt._parse_agent_candidates(request.get("candidates") or request.get("symbols"))
    max_candidates = max(1, min(int(request.get("max_candidates") or 8), 12))
    candidates = candidates[:max_candidates]
    requested_codes = {str(code).upper() for code in (request.get("function_codes") or []) if str(code).strip()}
    entries = [
        entry for entry in rt._load_function_index()
        if not requested_codes or entry.code.upper() in requested_codes
    ]
    per_function_timeout = rt._clamp(float(request.get("per_function_timeout") or 12), 2, 30)
    use_cache = request.get("use_cache") is not False
    # ``budget_s`` is set by the route (never by the caller): calls past it are skipped, not run.
    budget_s = request.get("budget_s")
    deadline = time.monotonic() + float(budget_s) if budget_s is not None else None
    started_at = datetime.now(timezone.utc)
    candidate_reports: list[dict[str, Any]] = []

    for candidate in candidates:
        function_rows: list[dict[str, Any]] = []
        weighted_score = 0.0
        total_weight = 0.0
        pass_count = 0
        fail_count = 0
        skipped_count = 0
        fallback_count = 0
        for entry in entries:
            params = rt._agent_function_params(entry, candidate)
            native_asset_match = rt._function_code_supports_asset(entry.code, candidate["asset_class"])
            start = time.perf_counter()
            status = "pass"
            reason = ""
            mode: str | None = None
            as_of: str | None = None
            from_cache = False
            if entry.code.upper() == "PORT_OPT":
                status = "not_applicable"
                reason = rt.AGENT_PORT_OPT_NOT_APPLICABLE_REASON
                payload = rt._port_opt_agent_payload(entry, candidate)
            else:
                outcome = await _call_function(
                    entry.code, params, per_function_timeout, use_cache=use_cache, deadline=deadline,
                )
                status, payload = outcome.status, outcome.payload
                mode, as_of, from_cache, reason = outcome.data_mode, outcome.as_of, outcome.from_cache, outcome.reason
            elapsed_ms = int((time.perf_counter() - start) * 1000)
            if from_cache:
                elapsed_ms = 0
            score = rt._agent_payload_score(entry.code, payload)
            if score["fallback"]:
                fallback_count += 1
            if status == "pass":
                pass_count += 1
            elif status == "fail":
                fail_count += 1
            elif status == "skipped":
                skipped_count += 1
            if score["signal_count"] > 0:
                weight = 0.2 + min(int(score["signal_count"]), 8) * 0.1
                weight *= max(float(score["confidence"]), 0.05)
                if not native_asset_match:
                    weight *= 0.18
                if status != "pass":
                    weight *= 0.25
                weighted_score += float(score["score"]) * weight
                total_weight += weight
            function_rows.append({
                "code": entry.code,
                "category": entry.category,
                "status": status,
                "reason": reason,
                "score": score["score"],
                "confidence": score["confidence"],
                "signal_count": score["signal_count"],
                "fallback": score["fallback"],
                "native_asset_match": native_asset_match,
                "elapsed_ms": elapsed_ms,
                "signals": score["signals"],
                "data_mode": mode,
                "as_of": as_of,
                "from_cache": from_cache,
            })
        final_score = weighted_score / total_weight if total_weight else 0.0
        evidence = sorted(
            [row for row in function_rows if row["status"] == "pass" and row["signal_count"] > 0],
            key=lambda row: abs(float(row["score"])) * float(row["confidence"]),
            reverse=True,
        )[:12]
        candidate_reports.append({
            "symbol": candidate["symbol"],
            "asset_class": candidate["asset_class"],
            "score": round(rt._clamp(final_score, -1.0, 1.0), 4),
            "pass": pass_count,
            "fail": fail_count,
            "skipped": skipped_count,
            "fallback": fallback_count,
            "signal_functions": sum(1 for row in function_rows if row["signal_count"] > 0),
            "function_count": len(function_rows),
            "top_evidence": evidence,
            "functions": function_rows,
        })

    ranked = sorted(candidate_reports, key=lambda row: row["score"], reverse=True)
    # A winner needs evidence: when no candidate produced a single signal (every call failed or was
    # skipped), no symbol is named best. The ranked rows still show what was attempted.
    evidenced = [row for row in ranked if row["signal_functions"] > 0]
    skipped_total = sum(row["skipped"] for row in ranked)
    completed_at = datetime.now(timezone.utc)
    return {
        "best": evidenced[0] if evidenced else None,
        "ranked": ranked,
        "function_count": len(entries),
        "catalog_count": len(entries) + len(rt.AGENT_EXCLUDED_FUNCTIONS),
        "excluded_functions": rt.AGENT_EXCLUDED_FUNCTIONS,
        "candidate_count": len(candidates),
        "started_at": started_at.isoformat(),
        "completed_at": completed_at.isoformat(),
        "elapsed_ms": int((completed_at - started_at).total_seconds() * 1000),
        "incomplete": skipped_total > 0,
        "skipped_count": skipped_total,
        "method": LIVE_METHOD,
        "methodology": LIVE_METHODOLOGY,
        "cache": {
            "enabled": use_cache,
            "ttl_s": LIVE_CACHE_TTL_S,
            "entries": live_cache_size(),
        },
    }


def run_live_best_symbol_blocking(request: dict[str, Any]) -> dict[str, Any]:
    return asyncio.run(run_live_best_symbol(request))


__all__ = [
    "LIVE_CACHE_TTL_S",
    "LIVE_METHOD",
    "cache_get",
    "cache_key",
    "cache_put",
    "clear_live_cache",
    "live_cache_size",
    "run_live_best_symbol",
    "run_live_best_symbol_blocking",
]
