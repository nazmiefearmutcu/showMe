"""Trading safety routes: risk limits, approval queue, kill switch, latency, events.

Mounted from ``broker.register``. Every live-affecting action (approve, kill
switch) re-uses the typed account-label gate from the broker routes, so a
client cannot act on an account without echoing its label.
"""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException, Query
from pydantic import ValidationError

from showme.brokers.base import BrokerError
from showme.brokers.paper import PaperBroker
from showme.trading_safety import events, queue as approval_queue
from showme.trading_safety.gate import RiskRejected
from showme.trading_safety.guard import fetch_reference_price, guarded_submit
from showme.trading_safety.killswitch import preview_kill_switch, run_kill_switch
from showme.trading_safety.latency import TRACKER
from showme.trading_safety.limits import RiskLimits, load_limits, save_limits
from showme.trading_safety.store import SafetyStoreCorrupt

from . import AppDeps

LOG = logging.getLogger("showme.server.broker_safety")
KILL_CONFIRMATION = "KILL"


def _now() -> str:
    return datetime.now(tz=timezone.utc).isoformat()


def _reject_text(text: str, field: str = "reason") -> str:
    value = (text or "").strip()
    if len(value) < 3:
        raise HTTPException(status_code=400, detail=f"{field} must be at least 3 characters")
    return value[:200]


def register(app: FastAPI, deps: AppDeps) -> None:
    from .broker import _provided_confirmation, _require_typed_confirmation

    router = APIRouter()

    @router.get("/api/trading/risk-limits")
    async def get_risk_limits() -> dict[str, Any]:
        try:
            limits = load_limits()
        except SafetyStoreCorrupt as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc
        return {"limits": limits.model_dump(), "as_of": _now(), "source": "risk_limits.json (app data dir)"}

    @router.put("/api/trading/risk-limits")
    async def put_risk_limits(payload: dict[str, Any]) -> dict[str, Any]:
        try:
            limits = RiskLimits.model_validate(payload or {})
        except ValidationError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        save_limits(limits)
        events.record_event("limits_changed", limits=limits.model_dump())
        return {"limits": limits.model_dump(), "as_of": _now()}

    @router.get("/api/trading/queue")
    async def list_queue(status: str | None = None) -> dict[str, Any]:
        rows = approval_queue.list_items(status=status)
        return {"items": rows, "count": len(rows), "as_of": _now()}

    @router.post("/api/trading/queue/{item_id}/approve")
    async def approve_queue_item(item_id: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
        from showme.brokers import get_broker

        body = body or {}
        try:
            item = approval_queue.get(item_id)
        except approval_queue.UnknownQueueItem as exc:
            raise HTTPException(status_code=404, detail="unknown queue item") from exc
        if item["status"] != "pending":
            raise HTTPException(status_code=409, detail=f"item is {item['status']}, not pending")
        try:
            broker = get_broker(item["broker"])
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        # Same typed-label gate as a manual submit: approving sends the order.
        _require_typed_confirmation(broker, _provided_confirmation(body))

        symbol = item["symbol"]
        is_market = item["order_type"] == "market"
        reference = item.get("reference_price")
        current: float | None = None
        if is_market:
            # Re-validate against the live price: refuse beyond tolerance.
            current = await fetch_reference_price(symbol)
            if current is None:
                raise HTTPException(status_code=503,
                                    detail="live price unavailable; approval refused (fail closed)")
            if reference is None or reference <= 0:
                raise HTTPException(status_code=409,
                                    detail="no reference price was captured when queued; reject and resubmit")
            drift_pct = abs(current - reference) / reference * 100.0
            try:
                tolerance = load_limits().approval_price_tolerance_pct
            except SafetyStoreCorrupt as exc:
                raise HTTPException(status_code=503,
                                    detail=f"risk limits unreadable; approval refused (fail closed): {exc}") from exc
            if drift_pct > tolerance:
                raise HTTPException(
                    status_code=409,
                    detail=(f"live price {current:g} moved {drift_pct:.2f}% from the queued "
                            f"reference {reference:g}, beyond the {tolerance:g}% tolerance; "
                            "reject and resubmit"),
                )
        else:
            current = item.get("limit_price") or reference

        try:
            approval_queue.claim(item_id)
        except approval_queue.QueueConflict as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

        notes = item.get("notes") or ""
        if is_market and isinstance(broker, PaperBroker) and "last:" not in notes and current:
            notes = f"{notes} last:{current}".strip()
        try:
            order = await guarded_submit(
                broker,
                origin=item["origin"],
                symbol=symbol,
                side=item["side"],
                quantity=item["quantity"],
                order_type=item["order_type"],
                time_in_force=item["time_in_force"],
                limit_price=item.get("limit_price"),
                stop_price=item.get("stop_price"),
                notes=notes,
                reference_price=current,
                queue_allowed=False,
            )
        except RiskRejected as exc:
            approval_queue.finish(item_id, "failed", reason=str(exc))
            events.record_event("approve_failed", queue_id=item_id, reason=str(exc))
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except BrokerError as exc:
            approval_queue.finish(item_id, "failed", reason=str(exc))
            events.record_event("approve_failed", queue_id=item_id, reason=str(exc))
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:  # noqa: BLE001
            approval_queue.finish(item_id, "failed", reason=str(exc) or type(exc).__name__)
            events.record_event("approve_failed", queue_id=item_id, reason=str(exc))
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        done = approval_queue.finish(item_id, "approved", order_id=order.id)
        events.record_event("approved", queue_id=item_id, order_id=order.id, broker=item["broker"])
        return {"item": done, "order": order.to_dict()}

    @router.post("/api/trading/queue/{item_id}/reject")
    async def reject_queue_item(item_id: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
        reason = _reject_text((body or {}).get("reason", ""))
        try:
            item = approval_queue.reject_pending(item_id, reason)
        except approval_queue.UnknownQueueItem as exc:
            raise HTTPException(status_code=404, detail="unknown queue item") from exc
        except approval_queue.QueueConflict as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        events.record_event("rejected", queue_id=item_id, reason=reason)
        return {"item": item}

    @router.get("/api/trading/kill-switch/preview")
    async def kill_switch_preview(accounts: list[str] = Query(default=[])) -> dict[str, Any]:
        """What the kill switch would do now: positions to close, bots to stop, queued orders.

        Read-only. The pane shows these counts before the typed KILL word is accepted.
        """
        from showme.brokers import get_broker
        names = [str(a).strip() for a in accounts if str(a).strip()]
        if not names:
            raise HTTPException(status_code=400, detail="select at least one account")
        if len(names) > 50:
            raise HTTPException(status_code=400, detail="too many accounts in one preview request")
        for name in names:
            try:
                get_broker(name)
            except KeyError as exc:
                raise HTTPException(status_code=404, detail=str(exc)) from exc
        return await preview_kill_switch(accounts=names, get_broker=get_broker)

    @router.post("/api/trading/kill-switch")
    async def kill_switch(body: dict[str, Any]) -> dict[str, Any]:
        from showme.brokers import get_broker

        accounts = [str(a).strip() for a in (body.get("accounts") or []) if str(a).strip()]
        if not accounts:
            raise HTTPException(status_code=400, detail="select at least one account")
        if len(accounts) > 50:
            raise HTTPException(status_code=400, detail="too many accounts in one kill switch request")
        if str(body.get("confirmation") or "").strip() != KILL_CONFIRMATION:
            raise HTTPException(status_code=400,
                                detail=f"type {KILL_CONFIRMATION} to confirm the kill switch")
        labels = body.get("account_labels") or {}
        brokers: dict[str, Any] = {}
        for name in accounts:
            try:
                broker = get_broker(name)
            except KeyError as exc:
                raise HTTPException(status_code=404, detail=str(exc)) from exc
            # Every selected account must echo its label before anything runs.
            _require_typed_confirmation(broker, str(labels.get(name, "")).strip())
            brokers[name] = broker
        result = await run_kill_switch(
            accounts=accounts,
            flatten=bool(body.get("flatten", False)),
            stop_bots=bool(body.get("stop_bots", True)),
            get_broker=lambda name: brokers[name],
        )
        return result

    @router.get("/api/trading/latency")
    async def latency(window_hours: float = 24.0, broker: str | None = None, limit: int = 50) -> dict[str, Any]:
        window = max(0.1, min(float(window_hours), 168.0))
        return {
            "stats": TRACKER.stats(window),
            "recent": TRACKER.recent(broker=broker, limit=limit),
            "as_of": _now(),
            "basis": "stages: received, risk_checked, sent, acknowledged; round-trip = sent to acknowledged",
        }

    @router.get("/api/trading/events")
    async def list_safety_events(limit: int = 100) -> dict[str, Any]:
        return {"events": events.list_events(limit=limit), "as_of": _now()}

    app.include_router(router)
