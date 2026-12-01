"""Logging settings route: GET and PUT /api/logging/settings.

PUT validates the body, saves it and applies it to the running process, so a
new level or logger override takes effect at once without a restart.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, FastAPI, HTTPException

from . import AppDeps


def register(app: FastAPI, deps: AppDeps) -> None:
    from showme import logging_settings

    # Re-apply the saved settings at startup, but only when the user has saved
    # some: otherwise the level the launcher set (environment) stands.
    if logging_settings.settings_path().exists():
        try:
            logging_settings.apply(logging_settings.load())
        except Exception:  # noqa: BLE001 - logging must never block startup
            pass

    router = APIRouter()

    @router.get("/api/logging/settings")
    async def get_logging_settings() -> dict[str, Any]:
        return logging_settings.status()

    @router.put("/api/logging/settings")
    async def put_logging_settings(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
        try:
            clean = logging_settings.save(body)
        except logging_settings.LoggingSettingsError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except OSError as exc:
            raise HTTPException(status_code=503, detail=f"could not save settings: {exc}") from exc
        logging_settings.apply(clean)
        return logging_settings.status()

    app.include_router(router)
