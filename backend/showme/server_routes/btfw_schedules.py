"""Routes: /api/btfw/* — rolling walk-forward re-fit schedules.

  GET    /api/btfw/schedules                    list schedules (summaries, with a due flag)
  POST   /api/btfw/schedules                    create a schedule (validated, 400 names the field)
  GET    /api/btfw/schedules/{id}               one schedule with its full run history
  DELETE /api/btfw/schedules/{id}               remove a schedule and its history
  POST   /api/btfw/schedules/{id}/run           run now; the run and its per-window results are stored
  POST   /api/btfw/schedules/run-due            run the schedules whose time has passed (at most 2 per call)
  GET    /api/btfw/windows/preview              the fold windows a run would use, before any data is fetched

Runs go through the real BTFW function (live=true). A run that cannot be
measured is stored with its named status; no metrics are invented.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException, Query

from . import AppDeps

MAX_DUE_PER_CALL = 2
_INTERVALS = ("1d", "1h", "1wk")


def _store() -> Any:
    from showme.engine.services.btfw_schedule_store import BtfwScheduleStore
    return BtfwScheduleStore.fresh()


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    @router.get("/api/btfw/schedules")
    async def list_schedules() -> dict[str, Any]:
        from showme.engine.services.btfw_schedule_store import CADENCE_DAYS, WINDOW_LENGTHS
        now = datetime.now(timezone.utc)
        rows = _store().list(now)
        return {
            "schedules": rows,
            "cadences": [{"id": k, "every_days": v} for k, v in CADENCE_DAYS.items()],
            "window_lengths": list(WINDOW_LENGTHS),
            "as_of": now.isoformat(),
            "source": "local schedule store; runs execute while the app is open",
        }

    @router.post("/api/btfw/schedules")
    async def create_schedule(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        from showme.engine.services.btfw_schedule_store import ScheduleSpecError
        store = _store()
        try:
            record = store.create(payload or {})
        except ScheduleSpecError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"schedule": record}

    @router.get("/api/btfw/schedules/{schedule_id}")
    async def get_schedule(schedule_id: str) -> dict[str, Any]:
        from showme.engine.services.btfw_schedule_store import UnknownSchedule
        try:
            record = _store().get(schedule_id)
        except UnknownSchedule as exc:
            raise HTTPException(status_code=404, detail="unknown schedule") from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="invalid id") from exc
        return {"schedule": record}

    @router.get("/api/btfw/schedules/{schedule_id}/history")
    async def schedule_history(
        schedule_id: str,
        limit: int = Query(30, ge=1, le=100),
    ) -> dict[str, Any]:
        from showme.engine.services.btfw_schedule_store import UnknownSchedule
        try:
            record = _store().get(schedule_id)
        except UnknownSchedule as exc:
            raise HTTPException(status_code=404, detail="unknown schedule") from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="invalid id") from exc
        runs = list(record.get("runs") or [])[-limit:]
        return {
            "schedule_id": schedule_id,
            "runs": list(reversed(runs)),
            "run_count": len(record.get("runs") or []),
            "source": "local run history (each window's out-of-sample result is stored with its run)",
        }

    @router.delete("/api/btfw/schedules/{schedule_id}")
    async def delete_schedule(schedule_id: str) -> dict[str, Any]:
        try:
            removed = _store().delete(schedule_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="invalid id") from exc
        return {"deleted": bool(removed), "schedule_id": schedule_id}

    @router.post("/api/btfw/schedules/run-due")
    async def run_due_schedules() -> dict[str, Any]:
        from showme.engine.services.btfw_schedule_runner import run_schedule
        from showme.engine.services.btfw_schedule_store import UnknownSchedule
        store = _store()
        now = datetime.now(timezone.utc)
        due = store.due(now)
        ran: list[dict[str, Any]] = []
        for schedule_id in due[:MAX_DUE_PER_CALL]:
            try:
                record = store.get(schedule_id)
            except UnknownSchedule:
                continue
            run = await run_schedule(record, now=now)
            store.record_run(schedule_id, run, now=now)
            ran.append({"schedule_id": schedule_id, "run_id": run["run_id"], "status": run["status"],
                        "reason": run.get("reason")})
        return {
            "due_count": len(due),
            "ran": ran,
            "deferred": max(0, len(due) - MAX_DUE_PER_CALL),
            "as_of": now.isoformat(),
        }

    @router.post("/api/btfw/schedules/{schedule_id}/run")
    async def run_schedule_now(schedule_id: str) -> dict[str, Any]:
        from showme.engine.services.btfw_schedule_runner import run_schedule
        from showme.engine.services.btfw_schedule_store import UnknownSchedule
        store = _store()
        try:
            record = store.get(schedule_id)
        except UnknownSchedule as exc:
            raise HTTPException(status_code=404, detail="unknown schedule") from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="invalid id") from exc
        now = datetime.now(timezone.utc)
        run = await run_schedule(record, now=now)
        updated = store.record_run(schedule_id, run, now=now)
        return {"run": run, "schedule": {k: v for k, v in updated.items() if k != "runs"}}

    @router.get("/api/btfw/windows/preview")
    async def window_preview(
        window_length: str = Query("3Y", max_length=4),
        walk_steps: int = Query(5, ge=2, le=200),
        train_pct: float = Query(0.7, ge=0.1, le=0.95),
        walk_mode: str = Query("anchored", max_length=12),
        interval: str = Query("1d", max_length=4),
        crypto: bool = Query(False),
    ) -> dict[str, Any]:
        from showme.engine.functions.portfolio.btfw import (
            WINDOW_DAYS, estimated_bars, window_preview as build_preview,
        )
        if window_length not in WINDOW_DAYS:
            raise HTTPException(status_code=400, detail=f"window_length must be one of {', '.join(WINDOW_DAYS)}")
        if interval not in _INTERVALS:
            raise HTTPException(status_code=400, detail=f"interval must be one of {', '.join(_INTERVALS)}")
        bars = estimated_bars(WINDOW_DAYS[window_length], interval, crypto=crypto)
        out = build_preview(bars, walk_steps=walk_steps, train_pct=train_pct, walk_mode=walk_mode)
        return {
            **out,
            "estimated": True,
            "estimate_note": (
                "Bar count is estimated from the calendar span. A run fetches the exact history, "
                "so the boundaries can shift by a few bars."
            ),
        }

    app.include_router(router)
