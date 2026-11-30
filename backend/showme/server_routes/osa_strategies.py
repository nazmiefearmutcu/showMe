"""Saved OSA option strategies: list, save and delete, kept in the app home."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from showme.trading_safety.option_strategies import (
    MAX_LEGS,
    StrategyInvalid,
    delete_strategy,
    list_strategies,
    save_strategy,
)
from showme.trading_safety.store import SafetyStoreCorrupt

from . import AppDeps

SOURCE = "app home (trading_safety/option_strategies.json)"


class SavedLegIn(BaseModel):
    model_config = ConfigDict(extra="ignore")

    qty: float
    type: str = Field(max_length=8)
    strike: float | None = None
    expiry_date: str | None = Field(default=None, max_length=10)
    expiry: float | None = None
    vol: float | None = None


class SaveStrategyIn(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str = Field(min_length=1, max_length=120)
    preset: str = Field(default="custom", max_length=32)
    legs: list[SavedLegIn] = Field(min_length=1, max_length=MAX_LEGS)


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    @router.get("/api/osa/strategies")
    async def osa_strategies_list() -> dict[str, Any]:
        try:
            items = list_strategies()
        except SafetyStoreCorrupt as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        return {"status": "ok", "strategies": items, "count": len(items), "source": SOURCE}

    @router.post("/api/osa/strategies")
    async def osa_strategies_save(body: SaveStrategyIn) -> dict[str, Any]:
        try:
            row = save_strategy(body.name, body.preset, [leg.model_dump() for leg in body.legs])
        except StrategyInvalid as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except SafetyStoreCorrupt as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        return {"status": "ok", "strategy": row, "source": SOURCE}

    @router.delete("/api/osa/strategies/{name}")
    async def osa_strategies_delete(name: str) -> dict[str, Any]:
        try:
            deleted = delete_strategy(name)
        except SafetyStoreCorrupt as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        if not deleted:
            raise HTTPException(status_code=404, detail=f"no saved strategy named '{name}'")
        return {"status": "ok", "deleted": name, "source": SOURCE}

    app.include_router(router)
