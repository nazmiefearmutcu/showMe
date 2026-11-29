"""Test run for a studio agent: runs its allowed read-only functions and
returns a trace of every outcome.

The run is deterministic and needs no LLM key: each allowed function is
executed once (with the optional symbol), in order, under a per-function
timeout and an overall budget. Nothing is summarised into a claim: the
trace lists what answered, what failed, and which data mode each answer
carried. Enabled memory entries are echoed back as the context that was
injected, so the user can see exactly what the agent knew.
"""
from __future__ import annotations

import asyncio
import time
from typing import Any, Awaitable, Callable

from .studio import is_read_only_code, now_iso

MAX_TRACE_FUNCTIONS = 12
DEFAULT_PER_FUNCTION_TIMEOUT_S = 12.0
DEFAULT_BUDGET_S = 90.0
_UNAVAILABLE_MODES = ("provider_unavailable", "unavailable", "failed", "error")

Executor = Callable[[str, dict[str, Any]], Awaitable[Any]]


def _data_mode(payload: Any) -> str:
    if not isinstance(payload, dict):
        return "unlabelled"
    meta = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    # ``data_state`` is stamped by the server sanitizer and is the authoritative label.
    for value in (
        payload.get("data_state"),
        meta.get("data_mode"),
        payload.get("data_mode"),
        meta.get("mode"),
        payload.get("mode"),
    ):
        if value:
            return str(value)
    return "unlabelled"


def _row_count(payload: Any) -> int | None:
    payload = _as_payload(payload)
    if isinstance(payload, dict):
        data = payload.get("data")
        if isinstance(data, list):
            return len(data)
        if isinstance(data, dict) and data:
            return 1
        return None
    if isinstance(payload, list):
        return len(payload)
    return None


def _as_payload(value: Any) -> Any:
    """Turn a FunctionResult-like envelope into its dict view."""
    if value is not None and not isinstance(value, (dict, list)) and hasattr(value, "to_dict"):
        return value.to_dict()
    return value


def summarise_outcome(raw: Any) -> dict[str, Any]:
    """Classify one function payload as ok, unavailable or error.

    A payload is ``ok`` only when its data is live. Synthetic, reference,
    model or unlabelled rows are still shown (with their data mode) but the
    reason says they are not live, so they never pass as a live answer.
    """
    payload = _as_payload(raw)
    mode = _data_mode(payload)
    meta = payload.get("metadata") if isinstance(payload, dict) and isinstance(payload.get("metadata"), dict) else {}
    if isinstance(payload, dict) and payload.get("error"):
        return {"status": "error", "data_mode": mode, "rows": None,
                "reason": str(payload.get("error"))[:200]}
    if payload is None:
        return {"status": "unavailable", "data_mode": mode, "rows": None,
                "reason": "empty response"}
    failed = bool(meta.get("fallback") or meta.get("degraded"))
    if failed or mode.lower() in _UNAVAILABLE_MODES or mode.lower().startswith("provider_unavailable"):
        errors = meta.get("provider_errors") or []
        reason = str(errors[0])[:200] if errors else "provider did not answer"
        return {"status": "unavailable", "data_mode": mode, "rows": _row_count(payload),
                "reason": reason}
    if mode.lower() != "live":
        return {"status": "ok", "data_mode": mode, "rows": _row_count(payload),
                "reason": f"not live data ({mode})"}
    return {"status": "ok", "data_mode": mode, "rows": _row_count(payload), "reason": ""}


async def run_agent(
    agent: dict[str, Any],
    *,
    query: str,
    symbol: str | None,
    memory: list[dict[str, Any]],
    executor: Executor,
    per_function_timeout: float = DEFAULT_PER_FUNCTION_TIMEOUT_S,
    budget: float = DEFAULT_BUDGET_S,
) -> dict[str, Any]:
    """Execute the agent's allowed functions and return the full trace."""
    started = time.perf_counter()
    codes = [c for c in agent.get("functions", []) if is_read_only_code(c)][:MAX_TRACE_FUNCTIONS]
    injected = [
        {"id": m["id"], "type": m["type"], "text": m["text"]}
        for m in memory
        if m.get("enabled")
    ]
    trace: list[dict[str, Any]] = []
    params: dict[str, Any] = {"symbol": symbol} if symbol else {}
    for code in codes:
        remaining = budget - (time.perf_counter() - started)
        if remaining <= 0:
            trace.append({"code": code, "status": "skipped", "data_mode": "not_run",
                          "rows": None, "elapsed_ms": 0.0,
                          "reason": "run budget exhausted"})
            continue
        t0 = time.perf_counter()
        try:
            payload = await asyncio.wait_for(
                executor(code, dict(params)),
                timeout=min(per_function_timeout, remaining),
            )
            outcome = summarise_outcome(payload)
        except asyncio.TimeoutError:
            outcome = {"status": "error", "data_mode": "timeout", "rows": None,
                       "reason": f"no answer within {per_function_timeout:.0f}s"}
        except Exception as exc:  # noqa: BLE001 - a failing function is a trace row
            outcome = {"status": "error", "data_mode": "exception", "rows": None,
                       "reason": (str(exc) or type(exc).__name__)[:200]}
        trace.append({"code": code, **outcome,
                      "elapsed_ms": round((time.perf_counter() - t0) * 1000, 1)})

    answered = sum(1 for t in trace if t["status"] == "ok")
    failed = sum(1 for t in trace if t["status"] in ("error", "unavailable"))
    return {
        "agent_id": agent.get("id"),
        "agent_name": agent.get("name"),
        "query": query,
        "symbol": symbol or None,
        "trace": trace,
        "answered": answered,
        "failed": failed,
        "injected_memory": injected,
        "narrative": (
            f"{answered} of {len(trace)} allowed functions answered"
            + (f"; {failed} did not (see trace)" if failed else "")
            + ". No language model was called; the trace is the function output only."
            if trace else "This agent has no allowed functions, so nothing was run."
        ),
        "elapsed_ms": round((time.perf_counter() - started) * 1000, 1),
        "completed_at": now_iso(),
    }
