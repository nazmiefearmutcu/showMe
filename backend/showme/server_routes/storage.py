"""Storage routes: /api/storage/usage, /api/storage/clear and /api/storage/sql.

Clearing removes only cache files and rotated logs; the SQL console is
read-only and works only on databases the usage listing reports.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, FastAPI, HTTPException

from . import AppDeps


def register(app: FastAPI, deps: AppDeps) -> None:
    from showme import storage_manager as sm

    router = APIRouter()

    @router.get("/api/storage/usage")
    async def storage_usage() -> dict[str, Any]:
        return sm.usage()

    @router.post("/api/storage/clear")
    async def storage_clear(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
        try:
            return sm.clear(str(body.get("category", "")))
        except sm.StorageError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except OSError as exc:
            raise HTTPException(status_code=503, detail=f"could not clear: {exc}") from exc

    @router.post("/api/storage/sql")
    async def storage_sql(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
        try:
            return sm.run_query(str(body.get("database", "")), str(body.get("query", "")))
        except sm.StorageError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    app.include_router(router)
