"""Pre-trade risk evaluation.

``evaluate`` is pure: callers gather the inputs (position, equity, baseline)
and it either returns ``None`` or raises :class:`RiskRejected` with the rule
that blocked the order and a human-readable reason.

Position-reducing orders are exempt from size, notional and loss rules (they
lower exposure), but blocked symbols and disallowed order types still apply.
Missing inputs fail closed: a limit that cannot be measured blocks new risk.
"""
from __future__ import annotations

from dataclasses import dataclass

from .limits import RiskLimits


class RiskRejected(Exception):
    def __init__(self, rule: str, reason: str) -> None:
        super().__init__(f"risk gate [{rule}]: {reason}")
        self.rule = rule
        self.reason = reason


@dataclass(frozen=True)
class OrderIntent:
    symbol: str
    side: str
    quantity: float
    order_type: str
    price: float | None


def signed_delta(intent: OrderIntent) -> float:
    return intent.quantity if intent.side.lower() == "buy" else -intent.quantity


def is_reducing(held: float, delta: float) -> bool:
    """True when the order shrinks exposure without flipping the position."""
    new = held + delta
    return abs(new) < abs(held) and (new == 0 or new * held > 0)


def evaluate(
    limits: RiskLimits,
    intent: OrderIntent,
    *,
    held: float | None,
    equity: float | None,
    baseline_equity: float | None,
) -> None:
    symbol = intent.symbol.upper()
    if symbol in limits.blocked_symbols:
        raise RiskRejected("blocked_symbol", f"{symbol} is on the blocked symbols list")

    order_type = intent.order_type.lower()
    if limits.allowed_order_types is not None and order_type not in limits.allowed_order_types:
        raise RiskRejected(
            "order_type_not_allowed",
            f"order type '{order_type}' is not allowed "
            f"(allowed: {', '.join(limits.allowed_order_types) or 'none'})",
        )

    if not limits.numeric_limits_set():
        return

    if held is None:
        raise RiskRejected(
            "positions_unavailable",
            f"current {symbol} position could not be read; new risk is blocked until it can be",
        )

    delta = signed_delta(intent)
    if is_reducing(held, delta):
        return

    projected = held + delta
    if limits.needs_reference_price() and (intent.price is None or intent.price <= 0):
        raise RiskRejected(
            "no_reference_price",
            f"no reference price for {symbol}; notional limits cannot be checked",
        )

    if limits.max_order_notional is not None:
        notional = intent.quantity * float(intent.price or 0.0)
        if notional > limits.max_order_notional + 1e-9:
            raise RiskRejected(
                "max_order_notional",
                f"order notional {notional:,.2f} exceeds the limit {limits.max_order_notional:,.2f}",
            )

    if limits.max_position_notional is not None:
        resulting = abs(projected) * float(intent.price or 0.0)
        if resulting > limits.max_position_notional + 1e-9:
            raise RiskRejected(
                "max_position_notional",
                f"{symbol} position would be {resulting:,.2f} notional, "
                f"above the {limits.max_position_notional:,.2f} limit",
            )

    if limits.max_daily_loss is not None:
        if equity is None or baseline_equity is None:
            raise RiskRejected(
                "daily_loss_unavailable",
                "day P&L cannot be measured (account equity unavailable); new risk is blocked",
            )
        loss = baseline_equity - equity
        if loss >= limits.max_daily_loss:
            raise RiskRejected(
                "max_daily_loss",
                f"day loss {loss:,.2f} has reached the limit {limits.max_daily_loss:,.2f}; "
                "new risk is blocked until the next local day",
            )
