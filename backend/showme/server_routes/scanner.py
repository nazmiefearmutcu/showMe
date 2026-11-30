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
        from showme.scanner import UNIVERSES
        from showme.server_routes import bars as bars_route
        from showme.strategies.compute import computable_indicator_ids
        from showme.strategies.scan_rules import (
            MAX_SYMBOLS,
            normalize_symbols,
            scan_envelope,
            scan_symbols,
        )

        if body.symbols:
            symbols = normalize_symbols(body.symbols)
        elif body.universe and body.universe in UNIVERSES:
            symbols = normalize_symbols(UNIVERSES[body.universe])
        else:
            raise HTTPException(
                status_code=400,
                detail=f"unknown universe {body.universe!r}; pass one of {sorted(UNIVERSES)} or symbols",
            )
        if not symbols:
            raise HTTPException(status_code=400, detail="the universe has no symbols")
        if len(symbols) > MAX_SYMBOLS:
            raise HTTPException(
                status_code=400,
                detail=f"{len(symbols)} symbols requested; the rule scan takes at most {MAX_SYMBOLS}",
            )
        known = computable_indicator_ids()
        unknown = sorted({ref.id for ref in body.indicators if ref.id not in known})
        if unknown:
            raise HTTPException(status_code=400, detail="unknown indicator id(s): " + ", ".join(unknown))
        interval = bars_route.normalize_interval(body.interval)
        summary = await scan_symbols(
            symbols,
            interval=interval,
            indicators=body.indicators,
            rules=body.rules,
            logic=body.logic,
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

    app.include_router(router)
