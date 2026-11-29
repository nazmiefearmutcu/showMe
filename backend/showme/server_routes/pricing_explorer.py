"""Pricing and risk explorer routes: the curated endpoint catalogue and a validated run.

* ``GET  /api/pricing-explorer/catalogue``  modules, endpoints, typed parameter schemas, assumptions, sources.
* ``POST /api/pricing-explorer/run``        body ``{"endpoint": "...", "params": {...}}``.
* ``GET  /api/pricing-explorer/live-spot``  underlying spot from the keyless option-chain snapshot, for the
                                            ``spot`` or ``forward`` input. An unavailable provider is a named state.
* ``GET  /api/pricing-explorer/fred-rate``  latest allowlisted FRED Treasury yield as a decimal rate, for the
                                            ``rate`` / ``r0`` inputs. An unavailable provider is a named state.

Inputs are validated against the endpoint schema inside the service. An unusable input
returns HTTP 422 with ``status: input_error`` and the parameters it names; an unknown
endpoint returns 404. Runs are computed locally; only the live-spot and FRED-rate routes fetch.
"""

from __future__ import annotations

from typing import Any

import math
import re
import asyncio
from datetime import UTC, datetime

from fastapi import APIRouter, FastAPI, Query, Request
from fastapi.responses import JSONResponse

from showme.engine.services import pricing_explorer as pe
from showme.engine.services import fred_rate as fr
from showme.engine.services import straddle_intraday as si

from . import AppDeps

MAX_BODY_CHARS = 262144
SYMBOL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9.\-^=]{0,19}$")
LIVE_SOURCE = "yfinance option chain snapshot (keyless); spot as listed by the provider"


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    @router.get("/api/pricing-explorer/catalogue")
    async def catalogue() -> dict[str, Any]:
        return pe.catalogue()

    @router.post("/api/pricing-explorer/run")
    async def run(request: Request) -> JSONResponse:
        raw_bytes = await request.body()
        if len(raw_bytes) > MAX_BODY_CHARS:
            return JSONResponse({"status": "input_error", "errors": [{"param": "body", "message": "Request is too large."}]},
                                status_code=413)
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse({"status": "input_error", "errors": [{"param": "body", "message": "Body must be JSON."}]},
                                status_code=400)
        if not isinstance(body, dict):
            return JSONResponse({"status": "input_error", "errors": [{"param": "body", "message": "Body must be a JSON object."}]},
                                status_code=400)
        endpoint_id = str(body.get("endpoint") or "").strip()
        result = await asyncio.to_thread(pe.run_endpoint, endpoint_id, body.get("params"))
        if result["status"] == pe.ERROR_STATUS and result.get("errors") and result["errors"][0].get("param") == "endpoint":
            return JSONResponse(result, status_code=404)
        if result["status"] == pe.ERROR_STATUS:
            return JSONResponse(result, status_code=422)
        return JSONResponse(result, status_code=200)

    @router.get("/api/pricing-explorer/live-spot")
    async def live_spot(symbol: str = Query("")) -> JSONResponse:
        sym = symbol.strip().upper()
        as_of = datetime.now(UTC).isoformat()
        if not SYMBOL_RE.match(sym):
            return JSONResponse({"status": pe.ERROR_STATUS, "errors": [{"param": "symbol", "message": "Symbol is required."}]},
                                status_code=422)
        try:
            chain = await si.load_chain_yahoo(sym, None)
        except Exception as exc:  # noqa: BLE001 - a provider outage is a named state, not a zero
            return JSONResponse({"status": "provider_unavailable", "symbol": sym, "spot": None, "as_of": as_of,
                                 "source": LIVE_SOURCE, "reason": f"The live quote could not be loaded: {exc}"})
        spot = chain.get("spot")
        if not isinstance(spot, (int, float)) or isinstance(spot, bool) or not math.isfinite(spot) or spot <= 0:
            return JSONResponse({"status": "needs_input", "symbol": sym, "spot": None, "as_of": as_of,
                                 "source": LIVE_SOURCE, "reason": "The provider returned no usable spot for this symbol."})
        return JSONResponse({"status": "ok", "symbol": sym, "spot": float(spot), "expiry": chain.get("expiry"),
                             "as_of": as_of, "source": LIVE_SOURCE, "reason": None})

    @router.get("/api/pricing-explorer/fred-rate")
    async def fred_rate(series: str = Query(fr.DEFAULT_RATE_SERIES)) -> JSONResponse:
        result = await fr.latest_rate(series)
        status = 422 if result["status"] == "input_error" else 200
        return JSONResponse(result, status_code=status)

    app.include_router(router)


__all__ = ["register"]
