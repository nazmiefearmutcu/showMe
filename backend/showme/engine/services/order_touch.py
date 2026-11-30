"""Submit-time book touch for order paths that bypass the EMSX ticket.

TCA's touch-basis slippage compares each fill with the book touch on the consumed side at
the moment the order was sent (best ask for a buy, best bid for a sell). The EMSX/trade
function already records it; the algo engine and the execution agent did not, so their
child orders could never be measured on that basis. This module gives both paths the same
capture and the same order-row shape.

The touch is captured with the existing guard helper, which returns None when the quote is
unavailable, a template, or has no touch on that side. A missing touch is stored as null and
is never inferred from the arrival price. Recording never blocks the order: a failed touch
lookup yields None, and the caller decides what to do about a failed row write.
"""

from __future__ import annotations

from typing import Any

from showme.engine.services import order_history


async def touch_at_submit(symbol: str, side: Any) -> float | None:
    """Book touch on the consumed side for ``symbol`` right before submission. Never raises."""
    try:
        from showme.trading_safety.guard import fetch_touch_price

        return await fetch_touch_price(symbol, side)
    except Exception:  # noqa: BLE001 - a missing touch is a gap, not a failed order
        return None


def record_submitted_order(
    *,
    broker_name: str,
    order_id: str,
    symbol: str,
    asset_class: str,
    side: str,
    quantity: float,
    price: float | None,
    order_type: str,
    tif: str,
    leverage: int | None,
    touch_price: float | None,
    metadata: dict[str, Any] | None = None,
) -> int:
    """Append one order row with the submit-time touch. Returns the row id."""
    meta: dict[str, Any] = dict(metadata or {})
    meta["touch_price"] = touch_price
    return order_history.record_order(
        broker=broker_name,
        order_id=str(order_id),
        symbol=symbol,
        asset_class=asset_class,
        side=side,
        quantity=float(quantity),
        price=price,
        leverage=leverage,
        type=order_type,
        tif=tif,
        metadata=meta,
    )
