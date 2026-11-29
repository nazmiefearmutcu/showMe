"""Alert fire feed: /api/alerts/fires.

The background AlertEngine (started by the server lifespan) appends every
fire to the local fire log. The notification centre polls this route with
the timestamp of the newest fire it has already shown, so each fire lands in
the history once. Nothing here evaluates a rule.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, FastAPI, Query

from . import AppDeps


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    @router.get("/api/alerts/fires")
    async def alert_fires(
        since: str | None = Query(None, max_length=40),
        limit: int = Query(50, ge=1, le=200),
    ) -> dict[str, Any]:
        from showme.engine.services.alert_engine import engine_status, fires_since

        fires = fires_since(since, limit)
        return {
            "fires": fires,
            "evaluator": engine_status(),
            "source": "local alert fire log (written by the background evaluator)",
        }

    app.include_router(router)
