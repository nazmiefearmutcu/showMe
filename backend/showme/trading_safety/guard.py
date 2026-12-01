"""The single order-submission funnel.

Every order that reaches a live or paper broker passes through
:func:`guarded_submit`, in this order:

1. read the stored limits (unreadable file -> reject, fail closed)
2. gather the inputs the enabled limits need (position, equity) lazily
3. evaluate the pre-trade gate; a rejection is recorded and raised
4. automated origins (bot / agent / workflow) are queued for approval instead
   of being sent; the caller receives :class:`OrderQueued`
5. the broker's ``submit_order`` is called and stage timings are recorded

Routes and bots both call this, so a rule cannot be bypassed by choosing a
different entry point. Approval re-enters here with ``queue_allowed=False``.
"""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime
from typing import Any

from . import events, queue as approval_queue
from .gate import OrderIntent, RiskRejected, evaluate
from .latency import TRACKER, Stopwatch
from .limits import RiskLimits, load_limits
from .order_events import publish_guard_outcome
from .store import SafetyStoreCorrupt, read_json, write_json

LOG = logging.getLogger("showme.trading_safety.guard")
ORIGINS = ("manual", "bot", "agent", "workflow")
AUTOMATED_ORIGINS = ("bot", "agent", "workflow")
BASELINE_FILE = "daily_baseline.json"
QUOTE_TIMEOUT_S = 5.0


class OrderQueued(Exception):
    def __init__(self, item: dict[str, Any], *, created: bool = True) -> None:
        super().__init__(f"order queued for approval: {item['id']}")
        self.item = item
        self.created = created


def _record_safely(kind: str, **fields: Any) -> None:
    """Write a safety event without ever raising into the order path."""
    try:
        events.record_event(kind, **fields)
    except Exception:  # noqa: BLE001 - the event log is best effort after the decision
        LOG.exception("could not record safety event %s", kind)


def normalize_origin(value: str | None) -> str:
    origin = (value or "manual").strip().lower()
    if origin not in ORIGINS:
        raise ValueError(f"origin must be one of {', '.join(ORIGINS)}")
    return origin


def _text(value: Any) -> str:
    return str(getattr(value, "value", value)).strip().lower()


async def fetch_reference_price(symbol: str) -> float | None:
    """Live last price for a market order's notional check. None when unavailable."""
    from showme.quotes import fetch_quote_snapshot

    try:
        snapshot = await asyncio.wait_for(fetch_quote_snapshot(symbol), timeout=QUOTE_TIMEOUT_S)
        price = float((snapshot or {}).get("last"))
    except Exception:  # noqa: BLE001 - no quote means no reference, handled by the gate
        return None
    return price if price > 0 else None


async def fetch_touch_price(symbol: str, side: Any) -> float | None:
    """Book touch on the consumed side at submit time: best ask for a buy, best bid for a sell.

    This is the reference that TCA's touch-basis slippage is measured against, so it
    is recorded on the order row as ``metadata.touch_price``. Returns None when the
    live quote is unavailable, carries no touch on that side, or is a template
    snapshot (the offline fallback has synthetic bid/ask). Never raises.
    """
    from showme.quotes import fetch_quote_snapshot

    touch_field = "ask" if _text(side) == "buy" else "bid"
    try:
        snapshot = await asyncio.wait_for(fetch_quote_snapshot(symbol), timeout=QUOTE_TIMEOUT_S)
    except Exception:  # noqa: BLE001 - no quote means no touch; the order is not blocked by it
        return None
    if not isinstance(snapshot, dict):
        return None
    if "template" in str(snapshot.get("source") or "").lower():
        return None
    try:
        touch = float(snapshot.get(touch_field))
    except (TypeError, ValueError):
        return None
    return touch if touch > 0 and touch != float("inf") else None


def _local_today() -> str:
    return datetime.now().astimezone().date().isoformat()


def day_baseline(broker_name: str, equity: float) -> float:
    """Equity at the first observation on the current local day (daily latch)."""
    today = _local_today()
    state = read_json(BASELINE_FILE, {})
    if not isinstance(state, dict):
        state = {}
    entry = state.get(broker_name)
    if not isinstance(entry, dict) or entry.get("date") != today:
        entry = {"date": today, "equity": equity}
        state[broker_name] = entry
        write_json(BASELINE_FILE, state)
    return float(entry["equity"])


async def _gate_inputs(
    broker: Any, symbol: str, limits: RiskLimits,
) -> tuple[float | None, float | None, float | None]:
    if not limits.numeric_limits_set():
        return None, None, None
    held: float | None = None
    try:
        positions = await broker.list_positions()
        held = 0.0
        for pos in positions:
            if str(pos.symbol).upper() == symbol:
                sign = 1.0 if _text(pos.side) == "buy" else -1.0
                held += sign * float(pos.quantity)
    except Exception:  # noqa: BLE001 - unreadable positions fail closed in evaluate
        held = None
    equity: float | None = None
    baseline: float | None = None
    if limits.max_daily_loss is not None:
        try:
            account = await broker.account()
            equity = float(account.get("equity"))
            baseline = day_baseline(getattr(broker, "name", "?"), equity)
        except Exception:  # noqa: BLE001 - evaluate blocks when equity is missing
            equity = None
            baseline = None
    return held, equity, baseline


async def guarded_submit(
    broker: Any,
    *,
    origin: str,
    symbol: str,
    side: Any,
    quantity: float,
    order_type: Any,
    time_in_force: Any = "day",
    limit_price: float | None = None,
    stop_price: float | None = None,
    notes: str = "",
    reference_price: float | None = None,
    reduce_only: bool = False,
    queue_allowed: bool = True,
    broker_kwargs: dict[str, Any] | None = None,
) -> Any:
    """Gate, queue or submit one order. Raises RiskRejected, OrderQueued or BrokerError.

    ``broker_kwargs`` are passed through to ``broker.submit_order`` unchanged
    (PAPER portfolio margin terms: leverage, margin_mode, reduce_only,
    reference_price)."""
    watch = Stopwatch()
    broker_name = str(getattr(broker, "name", "?"))
    sym = str(symbol).strip().upper()
    side_text = _text(side)
    type_text = _text(order_type)
    origin = normalize_origin(origin)

    def _outcome(outcome: str, order_id: str | None = None) -> None:
        TRACKER.record(broker=broker_name, symbol=sym, origin=origin, outcome=outcome, watch=watch,
                       order_id=order_id)

    try:
        limits = load_limits()
    except SafetyStoreCorrupt as exc:
        _record_safely("risk_rejected", broker=broker_name, symbol=sym, rule="limits_unreadable")
        _outcome("rejected")
        raise RiskRejected("limits_unreadable", f"risk limits cannot be read ({exc}); orders are blocked") from exc

    price = limit_price or reference_price or stop_price
    intent = OrderIntent(
        symbol=sym, side=side_text, quantity=float(quantity), order_type=type_text,
        price=float(price) if price else None,
    )
    try:
        if reduce_only:
            # Position-reducing exits skip size and loss rules by design, so an
            # unreadable position must not block them; blocklist and order
            # type rules still apply.
            evaluate(
                RiskLimits(
                    blocked_symbols=limits.blocked_symbols,
                    allowed_order_types=limits.allowed_order_types,
                ),
                intent, held=0.0, equity=None, baseline_equity=None,
            )
        else:
            held, equity, baseline = await _gate_inputs(broker, sym, limits)
            evaluate(limits, intent, held=held, equity=equity, baseline_equity=baseline)
    except RiskRejected as exc:
        _record_safely("risk_rejected", broker=broker_name, symbol=sym, origin=origin,
                            rule=exc.rule, reason=exc.reason)
        _outcome("rejected")
        publish_guard_outcome(broker=broker_name, symbol=sym, side=side_text,
                              quantity=float(quantity), origin=origin, state="rejected",
                              reason=str(exc.rule))
        raise
    watch.mark("risk_checked")

    if queue_allowed and not reduce_only and origin in AUTOMATED_ORIGINS and limits.queue_automated_orders:
        item, created = approval_queue.enqueue_or_existing(
            broker=broker_name, origin=origin, symbol=sym, side=side_text,
            quantity=float(quantity), order_type=type_text, time_in_force=_text(time_in_force),
            limit_price=limit_price, stop_price=stop_price, notes=notes,
            reference_price=intent.price, expiry_seconds=limits.queue_expiry_seconds,
        )
        if created:
            _record_safely("queued", broker=broker_name, symbol=sym, origin=origin, queue_id=item["id"])
            publish_guard_outcome(broker=broker_name, symbol=sym, side=side_text,
                                  quantity=float(quantity), origin=origin, state="queued",
                                  reason="awaiting approval", order_id=str(item.get("id") or ""))
        _outcome("queued")
        raise OrderQueued(item, created=created)

    watch.mark("sent")
    try:
        order = await broker.submit_order(
            symbol=sym,
            side=side,
            quantity=quantity,
            order_type=order_type,
            time_in_force=time_in_force,
            limit_price=limit_price,
            stop_price=stop_price,
            notes=notes,
            **(broker_kwargs or {}),
        )
    except Exception as exc:
        _outcome("failed")
        publish_guard_outcome(broker=broker_name, symbol=sym, side=side_text,
                              quantity=float(quantity), origin=origin, state="failed",
                              reason=str(exc) or type(exc).__name__)
        raise
    watch.mark("acknowledged")
    # The broker has accepted the order. Bookkeeping must not turn that into an
    # error: a raised exception here would make a caller retry a live order.
    _outcome("submitted", order_id=str(getattr(order, "id", "") or "") or None)
    _record_safely("submitted", broker=broker_name, symbol=sym, origin=origin, side=side_text,
                   quantity=float(quantity), order_id=getattr(order, "id", None))
    return order


__all__ = [
    "AUTOMATED_ORIGINS",
    "ORIGINS",
    "OrderQueued",
    "RiskRejected",
    "fetch_reference_price",
    "guarded_submit",
    "normalize_origin",
]
