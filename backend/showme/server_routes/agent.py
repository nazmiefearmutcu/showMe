"""Best-symbol agent route."""
from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException

from . import AppDeps
from .agent_evidence import attach_mode_counts
from .agent_live import run_live_best_symbol_blocking

# HNT-06: route-level budget for the agent run. Live mode walks
# candidates x catalog functions serially; without a cap the worst case
# is hours of orphan server-side work after the client aborts (a
# cancelled to_thread keeps running). 120s covers the default probe
# profile (8 candidates, nonblocking) with wide margin.
_AGENT_ROUTE_BUDGET_S = 120.0


def _as_int(value: Any, default: int, *, low: int, high: int) -> int:
    # mis.py parity: a malformed ``max_candidates: "abc"`` used to raise
    # ValueError inside the runtime -> 500 instead of a clean 400.
    try:
        out = int(value) if value not in (None, "") else default
    except (TypeError, ValueError) as exc:
        raise HTTPException(
            status_code=400, detail=f"invalid integer value: {value!r} ({str(exc) or type(exc).__name__})"
        ) from exc
    return max(low, min(high, out))


def _as_float(value: Any, default: float, *, low: float, high: float) -> float:
    try:
        out = float(value) if value not in (None, "") else default
    except (TypeError, ValueError) as exc:
        raise HTTPException(
            status_code=400, detail=f"invalid number value: {value!r} ({str(exc) or type(exc).__name__})"
        ) from exc
    return max(low, min(high, out))


_FALSE_STRINGS = frozenset({"false", "0", "no", "off", ""})


def _live_requested(body: dict[str, Any]) -> bool:
    """Live is the default. Only an explicit false (``execute_functions`` or ``live_functions``) asks for the dry run."""
    for key in ("execute_functions", "live_functions"):
        flag = body.get(key)
        if flag is None:
            continue
        if isinstance(flag, str):
            return flag.strip().lower() not in _FALSE_STRINGS
        return bool(flag)
    return True


def register(app: FastAPI, deps: AppDeps) -> None:
    from showme.server import _run_best_symbol_agent_blocking

    router = APIRouter()

    @router.post("/api/agent/best-symbol")
    async def best_symbol_agent(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """Run the full function set over candidate symbols and rank the winner."""
        if not deps.boot_state.get("engine_attached"):
            raise HTTPException(status_code=503, detail="ShowMe engine not attached")
        body = payload or {}
        # HNT-06: validate + clamp the numeric knobs at the route layer
        # (the runtime's own int()/float() calls would 500 on bad types).
        _as_int(body.get("max_candidates"), 8, low=1, high=12)
        _as_float(body.get("per_function_timeout"), 12.0, low=2.0, high=30.0)
        # The per-candidate evidence counts (live / cached / failed / synthetic) are
        # computed from the function rows, so the runtime always returns them here;
        # the rows themselves go back to the caller only when it asked for them.
        wants_functions = bool(body.get("include_functions"))
        # Live runs (the default) call the real functions and label each evidence row with its data mode and
        # time; an explicit ``execute_functions: false`` keeps the transparent synthetic dry run. The flag is
        # normalised here and passed on, so the runtime never reads a different reading of it.
        live = _live_requested(body)
        run_body = {**body, "include_functions": True, "execute_functions": live, "live_functions": live}
        if live:
            # Live calls stop starting new functions a little before the route budget, so the caller gets a
            # partial, labelled result (``incomplete``) instead of a 504. Set here, never taken from the body.
            run_body["budget_s"] = _AGENT_ROUTE_BUDGET_S - 15.0
        runner = run_live_best_symbol_blocking if live else _run_best_symbol_agent_blocking
        try:
            report = await asyncio.wait_for(
                asyncio.to_thread(runner, run_body),
                timeout=_AGENT_ROUTE_BUDGET_S,
            )
            return attach_mode_counts(report, include_functions=wants_functions)
        except TimeoutError as exc:
            raise HTTPException(
                status_code=504,
                detail=(
                    "best-symbol agent exceeded its "
                    f"{_AGENT_ROUTE_BUDGET_S:.0f}s server budget; narrow "
                    "candidates or function_codes"
                ),
            ) from exc

    app.include_router(router)
