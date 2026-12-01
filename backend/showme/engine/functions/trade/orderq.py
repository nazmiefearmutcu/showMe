"""ORDQ - Order Queue & Kill Switch (read model).

One read-only snapshot for the ORDQ pane: the approval queue (pending first, then
the decided tail), the saved pre-trade risk limits, the safety event log and the
per-order latency ring. Every block is read from its own store and reports its own
status, so an unreadable store is named in ``sources`` and its block is null. A
missing limit is never shown as zero.

Mutations (approve, reject, kill switch, limit save, order cancel) are NOT done
here. They go through the typed-confirmation routes in ``server_routes/broker_safety``
and ``server_routes/broker``, so the same gate covers every client.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument

QUEUE_RECENT_LIMIT = 50
EVENT_LIMIT = 100
LATENCY_LIMIT = 50
LATENCY_WINDOW_HOURS = 24.0

METHODOLOGY = (
    "Queue, limits, events and latency are read from the local trading-safety store and the "
    "in-process latency ring. Latency is the broker round-trip only (sent to acknowledged) and "
    "is lost on restart. Working orders are read by the pane from each live account; they are not "
    "part of this snapshot."
)


def _utc_now() -> datetime:
    return datetime.now(tz=timezone.utc)


@FunctionRegistry.register
class ORDQFunction(BaseFunction):
    """ORDQ - Order Queue & Kill Switch (read snapshot)."""

    code = "ORDQ"
    name = "Order Queue & Kill Switch"
    category = "trade"
    description = (
        "Approval queue, pre-trade risk limits, safety event log and per-order broker latency, "
        "read from the local trading-safety store. Mutations go through the typed-confirmation routes."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        from showme.trading_safety import events, queue as approval_queue
        from showme.trading_safety.latency import TRACKER
        from showme.trading_safety.limits import load_limits
        from showme.trading_safety.store import SafetyStoreCorrupt

        now = _utc_now()
        sources: list[dict[str, Any]] = []
        warnings: list[str] = []

        queue_block: dict[str, Any] | None = None
        try:
            rows = approval_queue.list_items()
            pending = [r for r in rows if r.get("status") == "pending"]
            decided = [r for r in rows if r.get("status") != "pending"]
            decided.sort(key=lambda r: str(r.get("decided_at") or r.get("created_at") or ""), reverse=True)
            queue_block = {
                "pending": pending,
                "recent": decided[:QUEUE_RECENT_LIMIT],
                "pending_count": len(pending),
            }
            sources.append({"name": "approval_queue", "status": "ok", "detail": f"{len(rows)} items"})
        except Exception as exc:  # noqa: BLE001
            sources.append({"name": "approval_queue", "status": "error", "detail": str(exc) or type(exc).__name__})
            warnings.append(f"approval queue unreadable: {exc}")

        limits_block: dict[str, Any] | None = None
        try:
            limits_block = load_limits().model_dump()
            sources.append({"name": "risk_limits", "status": "ok", "detail": "risk_limits.json"})
        except SafetyStoreCorrupt as exc:
            sources.append({"name": "risk_limits", "status": "error", "detail": str(exc)})
            warnings.append("risk limits unreadable: orders are blocked until they are re-saved")
        except Exception as exc:  # noqa: BLE001
            sources.append({"name": "risk_limits", "status": "error", "detail": str(exc) or type(exc).__name__})
            warnings.append(f"risk limits unreadable: {exc}")

        events_block: list[dict[str, Any]] | None = None
        try:
            events_block = events.list_events(limit=EVENT_LIMIT)
            sources.append({"name": "safety_events", "status": "ok", "detail": f"{len(events_block)} events"})
        except Exception as exc:  # noqa: BLE001
            sources.append({"name": "safety_events", "status": "error", "detail": str(exc) or type(exc).__name__})
            warnings.append(f"safety event log unreadable: {exc}")

        latency_block: dict[str, Any] | None = None
        try:
            latency_block = {
                "stats": TRACKER.stats(LATENCY_WINDOW_HOURS),
                "recent": TRACKER.recent(limit=LATENCY_LIMIT),
                "window_hours": LATENCY_WINDOW_HOURS,
                "basis": "broker round-trip only (sent to acknowledged); in memory, lost on restart",
            }
            sources.append({"name": "order_latency", "status": "ok", "detail": "in-memory ring"})
        except Exception as exc:  # noqa: BLE001
            sources.append({"name": "order_latency", "status": "error", "detail": str(exc) or type(exc).__name__})
            warnings.append(f"latency ring unreadable: {exc}")

        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={
                "as_of": now.isoformat(),
                "queue": queue_block,
                "risk_limits": limits_block,
                "events": events_block,
                "latency": latency_block,
                "sources": sources,
                "methodology": METHODOLOGY,
            },
            sources=["trading_safety"],
            warnings=warnings,
            # Local trading-safety store (the user's own queue, limits and log),
            # not a market feed: never labelled live.
            metadata={"data_mode": "user_supplied", "live": False},
        )


__all__ = ["ORDQFunction"]
