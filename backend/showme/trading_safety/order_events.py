"""Order state events pushed to the UI over ``/ws/trading/orders``.

Producers are the paper broker (accepted, filled, cancelled) and the order
guard (rejected, queued, failed: the states a broker never reports). Consumers
are websocket subscribers, each with a bounded queue.

Publishing is best effort and never raises into the trading path: an event that
cannot be delivered is counted as dropped, and the order itself is unaffected.
The UI keeps polling the order list as a fallback, so a dropped push only delays
a row, it never hides a fill.
"""

from __future__ import annotations

import asyncio
import logging
import threading
from collections import deque
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

LOG = logging.getLogger("showme.trading.order_events")

RECENT_CAP = 200
SUBSCRIBER_QUEUE_CAP = 500

# Every state a pushed order event can carry.
STATES = frozenset({
    "queued", "rejected", "failed",
    "accepted", "partially_filled", "filled", "cancelled", "expired",
})


def _now() -> str:
    return datetime.now(UTC).isoformat()


@dataclass
class OrderSubscriber:
    loop: asyncio.AbstractEventLoop
    queue: asyncio.Queue = field(default_factory=lambda: asyncio.Queue(maxsize=SUBSCRIBER_QUEUE_CAP))
    dropped: int = 0

    def deliver(self, event: dict[str, Any]) -> None:
        """Thread-safe hand-off into this subscriber's loop."""
        if self.loop.is_closed():
            return
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is self.loop:
            self._put(event)
        else:
            try:
                self.loop.call_soon_threadsafe(self._put, event)
            except RuntimeError:
                self.dropped += 1

    def _put(self, event: dict[str, Any]) -> None:
        try:
            self.queue.put_nowait(event)
        except asyncio.QueueFull:
            self.dropped += 1


class OrderEventHub:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._subscribers: list[OrderSubscriber] = []
        self._recent: deque[dict[str, Any]] = deque(maxlen=RECENT_CAP)
        self._seq = 0

    def publish(self, **fields: Any) -> dict[str, Any] | None:
        state = str(fields.get("state") or "")
        if state not in STATES:
            LOG.debug("order event dropped: unknown state %r", state)
            return None
        with self._lock:
            self._seq += 1
            event = {"type": "order", "seq": self._seq, "ts": _now(), **fields}
            self._recent.append(event)
            subscribers = list(self._subscribers)
        for sub in subscribers:
            sub.deliver(event)
        return event

    def subscribe(self) -> OrderSubscriber:
        sub = OrderSubscriber(loop=asyncio.get_running_loop())
        with self._lock:
            self._subscribers.append(sub)
        return sub

    def unsubscribe(self, sub: OrderSubscriber) -> None:
        with self._lock:
            if sub in self._subscribers:
                self._subscribers.remove(sub)

    def recent(self, limit: int = 50) -> list[dict[str, Any]]:
        with self._lock:
            rows = list(self._recent)
        return rows[-max(1, min(int(limit), RECENT_CAP)):]

    def stats(self) -> dict[str, int]:
        with self._lock:
            return {"subscribers": len(self._subscribers), "published": self._seq}


ORDER_EVENTS = OrderEventHub()


def publish_order_event(**fields: Any) -> None:
    """Publish one order state change. Never raises."""
    try:
        ORDER_EVENTS.publish(**fields)
    except Exception:  # noqa: BLE001 - a push failure must not affect the order
        LOG.warning("order event publish failed", exc_info=True)


def _paper_fields(order: Any, broker_name: str) -> dict[str, Any]:
    return {
        "broker": broker_name,
        "order_id": str(getattr(order, "id", "") or ""),
        "symbol": str(getattr(order, "symbol", "") or ""),
        "side": str(getattr(getattr(order, "side", None), "value", getattr(order, "side", "")) or ""),
        "quantity": float(getattr(order, "quantity", 0.0) or 0.0),
        "filled_quantity": float(getattr(order, "filled_quantity", 0.0) or 0.0),
        "avg_fill_price": getattr(order, "avg_fill_price", None),
        "status": str(getattr(getattr(order, "status", None), "value", getattr(order, "status", "")) or ""),
    }


def publish_paper_order(order: Any, state: str, broker_name: str = "paper") -> None:
    """Publish a paper order transition. ``state`` is accepted, filled or cancelled."""
    publish_order_event(source="paper", state=state, **_paper_fields(order, broker_name))


def publish_guard_outcome(
    *,
    broker: str,
    symbol: str,
    side: str,
    quantity: float,
    origin: str,
    state: str,
    reason: str | None = None,
    order_id: str | None = None,
) -> None:
    """Publish an order the guard stopped before the broker (queued, rejected, failed)."""
    publish_order_event(
        source="guard",
        state=state,
        broker=broker,
        order_id=order_id or "",
        symbol=symbol,
        side=side,
        quantity=float(quantity),
        origin=origin,
        reason=reason,
    )
