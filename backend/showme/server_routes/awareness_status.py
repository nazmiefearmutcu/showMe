"""Awareness dataset freshness: ``GET /api/awareness/status``.

Returns every dataset Awareness reports on ``/status`` (news, econ, corp, sentiment ...)
with its freshness (``fresh | stale | down | empty | unknown``), newest publication time,
age recomputed at read time, and provider health, plus ``cooling_hosts``. Nothing is
defaulted: when Awareness cannot be reached the route says so with ``ok: false`` and a reason.
"""
from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, FastAPI

from showme.engine.data_sources.awareness import get_awareness_client
from showme.engine.data_sources.awareness.freshness import status_overview

from . import AppDeps

LOG = logging.getLogger("showme.server.awareness_status")


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    @router.get("/api/awareness/status")
    async def awareness_status() -> dict[str, Any]:
        try:
            return await status_overview(get_awareness_client())
        except Exception as exc:  # noqa: BLE001 - the status strip must degrade, never 500
            LOG.warning("awareness status failed: %s", exc)
            return {
                "ok": False,
                "reason": f"awareness status failed: {type(exc).__name__}",
                "datasets": [],
                "cooling_hosts": {},
                "generated_at": None,
                "notes": [],
                "nlp": None,
            }

    app.include_router(router)
