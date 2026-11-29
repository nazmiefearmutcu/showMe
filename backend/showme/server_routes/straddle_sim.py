"""Intraday short-ATM-straddle simulator route: ``GET /api/osa/straddle-sim``.

Query parameters (all validated; an invalid value is a 422 naming the parameter):

* ``symbol``        underlying ticker (required)
* ``expiry``        optional listed expiry, ``YYYY-MM-DD``; empty uses the nearest listed expiry
* ``threshold``     re-centre when spot moves this fraction from the strike (0.001 to 0.2)
* ``slippage_pct``  cost per leg as a fraction of premium (0 to 0.05)
* ``window_days``   trading window in days ending at ``as_of`` (1 to 5)
* ``as_of``         optional ISO-8601 window end; empty means now (UTC)
* ``rate``          risk-free rate used for the model (decimal, default 0.04)
* ``dividend``      dividend yield used for the model (decimal, default 0)

Returns the simulator result with its status (``ok``, ``needs_input``,
``provider_unavailable``, ``insufficient_bars`` ...), the model label, the sources and
the time of the request. Missing inputs are listed by name in ``missing``.
"""

from __future__ import annotations

from fastapi import APIRouter, FastAPI, Query
from fastapi.responses import JSONResponse

from showme.engine.services import straddle_intraday as si
from showme.engine.services.straddle_intraday import parse_straddle_query

from . import AppDeps


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    @router.get("/api/osa/straddle-sim")
    async def straddle_sim(
        symbol: str = Query(""),
        expiry: str | None = Query(None),
        threshold: str | None = Query(None),
        slippage_pct: str | None = Query(None),
        window_days: str | None = Query(None),
        as_of: str | None = Query(None),
        rate: str | None = Query(None),
        dividend: str | None = Query(None),
    ) -> JSONResponse:
        params, errors = parse_straddle_query(symbol, expiry, threshold, slippage_pct, window_days, as_of, rate, dividend)
        if errors:
            return JSONResponse({"status": "input_error", "errors": errors}, status_code=422)
        payload = await si.run_straddle(
            params["symbol"],
            expiry=params["expiry"],
            threshold=params["threshold"],
            slippage_pct=params["slippage_pct"],
            window_days=params["window_days"],
            as_of=params["as_of"],
            rate=params["rate"],
            dividend=params["dividend"],
        )
        return JSONResponse(payload, status_code=200)

    app.include_router(router)


__all__ = ["parse_straddle_query", "register"]
