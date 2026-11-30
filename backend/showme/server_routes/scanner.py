"""Scanner routes: universes index + run."""
from __future__ import annotations

import logging
from typing import Any, Literal

from fastapi import APIRouter, FastAPI, HTTPException
from pydantic import BaseModel, Field

from showme.strategies.spec import IndicatorRef, Rule

from . import AppDeps

LOG = logging.getLogger("showme.server.scanner")


class ScanRulesBody(BaseModel):
    """Body of POST /api/scanner/rules: a universe (or explicit symbols) plus the
    STRA indicator refs and rules, combined with all/any over the last bar."""

    universe: str | None = Field(None, max_length=64)
    symbols: list[str] | None = Field(None, max_length=200)
    interval: str = Field("1d", max_length=8)
    indicators: list[IndicatorRef] = Field(..., min_length=1, max_length=12)
    rules: list[Rule] = Field(..., min_length=1, max_length=12)
    logic: Literal["all", "any"] = "all"


def register(app: FastAPI, deps: AppDeps) -> None:
    from showme.server import _safe_import

    router = APIRouter()

    def _as_int(value: Any, default: int, *, low: int | None = None, high: int | None = None) -> int:
        # mis.py parity (HNT-13): ``top_n: "fast"`` or ``fine_top_k: [1]``
        # used to raise ValueError/TypeError -> 500. Validate to a clean 400.
        try:
            out = int(value) if value not in (None, "") else default
        except (TypeError, ValueError) as exc:
            raise HTTPException(
                status_code=400, detail=f"invalid integer value: {value!r} ({str(exc) or type(exc).__name__})"
            ) from exc
        if low is not None:
            out = max(low, out)
        if high is not None:
            out = min(high, out)
        return out

    @router.get("/api/scanner/universes")
    async def scanner_universes() -> list[dict[str, Any]]:
        from showme.scanner import list_universes
        return list_universes()

    @router.post("/api/scanner/rules")
    async def scanner_rules(body: ScanRulesBody) -> dict[str, Any]:
        """Rule scan over a universe: bars per symbol through the keyless providers,
        STRA indicators and rule semantics, one row per matching symbol."""
        from showme.scanner import resolve_universe
        from showme.server_routes import bars as bars_route
        from showme.strategies.compute import computable_indicator_ids
        from showme.strategies.scan_rules import (
            MAX_SYMBOLS,
            normalize_symbols,
            scan_envelope,
            scan_symbols,
        )

        members = resolve_universe(body.universe) if body.universe else None
        if body.symbols:
            symbols = normalize_symbols(body.symbols)
        elif members is not None:
            symbols = normalize_symbols(members)
        else:
            from showme.scanner import catalog

            raise HTTPException(
                status_code=400,
                detail=f"unknown universe {body.universe!r}; pass one of {sorted(catalog())} or symbols",
            )
        if not symbols:
            raise HTTPException(status_code=400, detail="the universe has no symbols")
        from showme.strategies.scan_rules import MAX_UNIVERSE_SYMBOLS

        # A named universe may be scanned in full; a hand-typed symbol list keeps the 40 cap.
        cap = MAX_UNIVERSE_SYMBOLS if (members is not None and not body.symbols) else MAX_SYMBOLS
        if len(symbols) > cap:
            raise HTTPException(
                status_code=400,
                detail=f"{len(symbols)} symbols requested; the rule scan takes at most {cap}",
            )
        known = computable_indicator_ids()
        unknown = sorted({ref.id for ref in body.indicators if ref.id not in known})
        if unknown:
            raise HTTPException(status_code=400, detail="unknown indicator id(s): " + ", ".join(unknown))
        interval = bars_route.normalize_interval(body.interval)
        # A named universe runs under the same time budget as a background watch pass:
        # a full roster returns what it loaded in time, and the rest is listed as
        # unreached (never as no match). A hand-typed list has no budget.
        from showme.engine.services import scan_watches

        universe_scan = members is not None and not body.symbols
        summary = await scan_symbols(
            symbols,
            interval=interval,
            indicators=body.indicators,
            rules=body.rules,
            logic=body.logic,
            budget_s=scan_watches.WATCH_PASS_BUDGET_S if universe_scan else None,
        )
        return scan_envelope(
            universe=body.universe,
            interval=interval,
            logic=body.logic,
            rules=body.rules,
            summary=summary,
        )

    @router.post("/api/scanner/run")
    async def scanner_run(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        from showme.scanner import ScanRequest, run_scan

        if not deps.boot_state.get("engine_attached"):
            raise HTTPException(status_code=503, detail="ShowMe engine not attached")
        factory_mod = _safe_import("showme.engine.services.function_factory")
        if factory_mod is None:
            raise HTTPException(status_code=503, detail="ShowMe modules unavailable")
        try:
            factory = factory_mod.get_factory()
        except Exception as exc:  # noqa: BLE001
            LOG.exception("get_factory failed")
            raise HTTPException(status_code=500, detail=f"factory: {str(exc) or type(exc).__name__}") from exc
        body = payload or {}
        phases = body.get("phases")
        if isinstance(phases, list):
            phases = ",".join(str(p) for p in phases)
        top_n = _as_int(body.get("top_n"), 20, low=1, high=500)
        fine_top_k = (
            _as_int(body["fine_top_k"], 20, low=1, high=500)
            if body.get("fine_top_k") not in (None, "")
            else None
        )
        req = ScanRequest(
            intent=str(body.get("intent") or ""),
            universe=body.get("universe"),
            asset_class=body.get("asset_class"),
            timeframes=body.get("timeframes"),
            top_n=top_n,
            phases=str(phases) if phases else "A,B",
            fine_top_k=fine_top_k,
        )
        result = await run_scan(req, getattr(factory, "deps", None))
        return result.to_dict()

    @router.get("/api/scanner/watches")
    async def scanner_watches() -> dict[str, Any]:
        """Saved scan watches with their last run and next run. The background
        evaluator runs them while showMe runs; ``evaluator_running`` says whether it is."""
        from showme.engine.services import alert_engine
        from showme.engine.services import scan_watches

        status = alert_engine.engine_status()
        from showme.strategies.scan_rules import MAX_SYMBOLS, MAX_UNIVERSE_SYMBOLS

        rows = scan_watches.list_watches()
        return {
            "rows": rows,
            "count": len(rows),
            "evaluator_running": bool(status.get("running")),
            "evaluator_last_tick_at": status.get("last_tick_at"),
            "limits": {
                "min_interval_minutes": scan_watches.MIN_INTERVAL_MINUTES,
                "max_interval_minutes": scan_watches.MAX_INTERVAL_MINUTES,
                "max_watches": scan_watches.MAX_WATCHES,
                "max_symbols": MAX_SYMBOLS,
                "max_universe_symbols": MAX_UNIVERSE_SYMBOLS,
            },
        }

    @router.post("/api/scanner/watches")
    async def scanner_watch_create(payload: dict[str, Any]) -> dict[str, Any]:
        from showme.engine.services import scan_watches

        try:
            row = scan_watches.create_watch(payload or {})
        except scan_watches.ScanWatchError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"status": "ok", "watch": row}

    @router.post("/api/scanner/watches/{watch_id}/enabled")
    async def scanner_watch_enabled(watch_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        from showme.engine.services import scan_watches

        enabled = payload.get("enabled")
        if not isinstance(enabled, bool):
            raise HTTPException(status_code=400, detail="enabled must be true or false")
        try:
            row = scan_watches.set_enabled(watch_id, enabled)
        except scan_watches.ScanWatchError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if row is None:
            raise HTTPException(status_code=404, detail=f"no scan watch {watch_id!r}")
        return {"status": "ok", "watch": row}

    @router.delete("/api/scanner/watches/{watch_id}")
    async def scanner_watch_delete(watch_id: str) -> dict[str, Any]:
        from showme.engine.services import scan_watches

        try:
            removed = scan_watches.delete_watch(watch_id)
        except scan_watches.ScanWatchError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if not removed:
            raise HTTPException(status_code=404, detail=f"no scan watch {watch_id!r}")
        return {"status": "ok", "removed": watch_id}

    app.include_router(router)
