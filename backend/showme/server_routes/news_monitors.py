"""News keyword monitors, delivered news alerts and alert settings.

* ``GET /api/news/monitors/state``: monitors, hits in the last 24h grouped by story id, and the
  last scan time. One read feeds the watch counter, the row stripes and the drawer's Matches.
* ``POST /api/news/monitors``, ``PATCH|DELETE /api/news/monitors/{id}``: monitor CRUD.
* ``GET /api/news/alerts``: delivered news alerts, newest first, with the alert settings.
* ``GET|PUT /api/news/alert-settings``: per-type toggles and the age cutoff.

Nothing here scans the feed: the background evaluator (``AlertEngine``) does that once a
minute, so the routes only read and write local SQLite.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException, Path as PathParam, Query
from pydantic import BaseModel, ConfigDict, Field

from showme.engine.services import news_monitors as nm

from . import AppDeps

_MONITOR_ID = r"^[a-f0-9]{12}$"
_COLOR_PATTERN = "^(" + "|".join(nm.PALETTE) + ")$"


class MonitorBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    label: str = Field(..., min_length=1, max_length=nm.MAX_LABEL_LEN)
    keywords: list[str] = Field(..., min_length=1, max_length=nm.MAX_KEYWORDS)
    color: str | None = Field(default=None, pattern=_COLOR_PATTERN)
    enabled: bool = True


class MonitorPatch(BaseModel):
    model_config = ConfigDict(extra="ignore")

    label: str | None = Field(default=None, min_length=1, max_length=nm.MAX_LABEL_LEN)
    keywords: list[str] | None = Field(default=None, min_length=1, max_length=nm.MAX_KEYWORDS)
    color: str | None = Field(default=None, pattern=_COLOR_PATTERN)
    enabled: bool | None = None


class AlertSettingsPatch(BaseModel):
    model_config = ConfigDict(extra="ignore")

    monitor_hits: bool | None = None
    critical: bool | None = None
    volume_spikes: bool | None = None
    max_age_hours: int | None = Field(default=None, ge=nm.MAX_AGE_RANGE[0], le=nm.MAX_AGE_RANGE[1])


def _bad_request(exc: ValueError) -> HTTPException:
    return HTTPException(status_code=422, detail=str(exc))


def register(app: FastAPI, deps: AppDeps) -> None:  # noqa: ARG001 - deps unused; kept for the route contract
    router = APIRouter()

    @router.get("/api/news/monitors/state")
    async def monitors_state() -> dict[str, Any]:
        try:
            return await asyncio.to_thread(nm.state_payload, now=datetime.now(timezone.utc))
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    @router.post("/api/news/monitors", status_code=201)
    async def create_monitor(body: MonitorBody) -> dict[str, Any]:
        try:
            item = await asyncio.to_thread(
                nm.create_monitor,
                body.label,
                body.keywords,
                color=body.color,
                enabled=body.enabled,
            )
        except ValueError as exc:
            raise _bad_request(exc) from exc
        return {"item": item}

    @router.patch("/api/news/monitors/{monitor_id}")
    async def update_monitor(
        body: MonitorPatch,
        monitor_id: str = PathParam(..., pattern=_MONITOR_ID),
    ) -> dict[str, Any]:
        try:
            item = await asyncio.to_thread(
                nm.update_monitor,
                monitor_id,
                label=body.label,
                keywords=body.keywords,
                color=body.color,
                enabled=body.enabled,
            )
        except ValueError as exc:
            raise _bad_request(exc) from exc
        if item is None:
            raise HTTPException(status_code=404, detail="monitor not found")
        return {"item": item}

    @router.delete("/api/news/monitors/{monitor_id}")
    async def delete_monitor(monitor_id: str = PathParam(..., pattern=_MONITOR_ID)) -> dict[str, Any]:
        deleted = await asyncio.to_thread(nm.delete_monitor, monitor_id)
        return {"deleted": bool(deleted)}

    @router.get("/api/news/alerts")
    async def news_alerts(limit: int = Query(50, ge=1, le=200)) -> dict[str, Any]:
        items = await asyncio.to_thread(nm.list_alerts, limit)
        settings = await asyncio.to_thread(nm.get_settings)
        last_scan = await asyncio.to_thread(nm.last_scan_utc)
        return {
            "items": items,
            "count": len(items),
            "settings": settings,
            "last_scan_utc": last_scan,
            "source": "local news alert log (written by the background news scanner)",
        }

    @router.get("/api/news/alert-settings")
    async def get_alert_settings() -> dict[str, Any]:
        return {"settings": await asyncio.to_thread(nm.get_settings)}

    @router.put("/api/news/alert-settings")
    async def put_alert_settings(body: AlertSettingsPatch) -> dict[str, Any]:
        patch = body.model_dump(exclude_none=True)
        try:
            settings = await asyncio.to_thread(nm.save_settings, patch)
        except ValueError as exc:
            raise _bad_request(exc) from exc
        return {"settings": settings}

    app.include_router(router)
