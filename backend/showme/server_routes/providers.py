"""Routes: GET /api/providers, the Sources listing of the provider AdapterRegistry.

Read-only. Each row is an adapter with its own data mode, keyed or keyless state and last
successful call. The listing makes no provider request; see engine/data_sources/provider_sources.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, FastAPI

from . import AppDeps


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    @router.get("/api/providers")
    def list_providers() -> dict[str, Any]:
        from showme.engine.data_sources import provider_sources

        return provider_sources.sources_payload()

    app.include_router(router)
