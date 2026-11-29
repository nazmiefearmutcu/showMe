"""Equity order preview: product types, lot-size validation and a margin preview.

Pure functions only (no I/O) so the route and the tests share one source of
truth. Every figure is either derived from a value the broker returned or is
``None``. Nothing is invented: a missing account field, lot size or price
yields ``None`` and the reason is carried in ``notes``.

Product types (Fincept EquityOrderEntry parity, honest about what Alpaca
exposes):

* ``delivery``  - cash purchase, no leverage. Required cash = full notional.
* ``intraday``  - day-trade margin. Needs a margin account (multiplier > 1).
* ``margin``    - overnight margin. Needs a margin account (multiplier > 1).

Which product types an account may use is read from the broker's own account
response (``multiplier``). When that field is missing only ``delivery`` is
offered.
"""
from __future__ import annotations

import math
import re
from typing import Any

PRODUCT_TYPES: tuple[str, ...] = ("delivery", "intraday", "margin")
MARGIN_PRODUCT_TYPES: frozenset[str] = frozenset({"intraday", "margin"})
# Overnight (Reg-T) margin is capped at 2x even when the account's day-trade
# multiplier is 4x (PDT); intraday uses the broker multiplier as reported.
OVERNIGHT_MAX_MULTIPLIER = 2.0
_LOT_TOLERANCE = 1e-6
_SYMBOL_RE = re.compile(r"^[A-Z0-9][A-Z0-9.\-]{0,15}$")


def valid_equity_symbol(symbol: str | None) -> bool:
    """Plain exchange symbol (letters, digits, dot, dash). Keeps paths and query text out of broker URLs."""
    return bool(symbol) and _SYMBOL_RE.match(symbol.strip().upper()) is not None


def normalise_product_type(value: str | None) -> str:
    """Return a lower-case product type or raise ``ValueError``."""
    text = (value or "delivery").strip().lower()
    if text not in PRODUCT_TYPES:
        raise ValueError(f"unknown product_type '{value}'; expected one of {', '.join(PRODUCT_TYPES)}")
    return text


def _finite_float(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def account_multiplier(account: dict[str, Any] | None) -> float | None:
    """Leverage multiplier the broker reports for the account, or ``None``."""
    raw = (account or {}).get("raw") or {}
    number = _finite_float(raw.get("multiplier"))
    if number is None or number < 1:
        return None
    return number


def buying_power_from_account(account: dict[str, Any] | None) -> float | None:
    """Buying power exactly as the broker reported it, or ``None``.

    ``AlpacaPaperBroker.account()`` coerces a missing field to 0, so when the raw
    broker payload is present it is read directly: a missing buying power must
    stay a gap, never a zero that would show a negative balance after the order.
    """
    if not account:
        return None
    raw = account.get("raw")
    if isinstance(raw, dict):
        return _finite_float(raw.get("buying_power"))
    return _finite_float(account.get("buying_power"))


def supported_product_types(account: dict[str, Any] | None) -> dict[str, Any]:
    """Product types the account may use, with the source of that answer."""
    multiplier = account_multiplier(account)
    if account is None:
        return {"supported": ["delivery"], "source": "account unavailable; only delivery is offered"}
    if multiplier is None:
        return {"supported": ["delivery"], "source": "broker account has no multiplier field; only delivery is offered"}
    if multiplier <= 1:
        return {"supported": ["delivery"], "source": f"broker account multiplier {multiplier:g} (cash account)"}
    return {
        "supported": list(PRODUCT_TYPES),
        "source": f"broker account multiplier {multiplier:g} (margin account)",
    }


def lot_size_error(quantity: float, lot_size: float | None, min_order_size: float | None = None) -> str | None:
    """Return a user-facing error when ``quantity`` breaks the broker's increments.

    ``None`` lot size or minimum means the broker did not say, so no check runs.
    """
    if min_order_size is not None and min_order_size > 0 and quantity + 1e-12 < min_order_size:
        return f"quantity {quantity:g} is below the broker minimum order size {min_order_size:g}"
    if lot_size is None or lot_size <= 0:
        return None
    ratio = quantity / lot_size
    nearest = round(ratio)
    if nearest < 1 or abs(ratio - nearest) > _LOT_TOLERANCE * max(1.0, abs(ratio)):
        return f"quantity {quantity:g} is not a multiple of the lot size {lot_size:g}"
    return None


def preview_equity_order(
    *,
    quantity: float,
    price: float | None,
    product_type: str,
    account: dict[str, Any] | None,
    lot_size: float | None = None,
    min_order_size: float | None = None,
    model_initial_margin: float | None = None,
) -> dict[str, Any]:
    """Cost, required cash and balance-after for one order, with sources.

    ``model_initial_margin`` is the Reg-T estimate from ``margin_engine``; it is
    shown beside the broker figure and never replaces it.
    """
    notes: list[str] = []
    notional = quantity * price if price is not None and price > 0 else None
    if notional is None:
        notes.append("no price available: notional and balance-after are unknown")

    multiplier = account_multiplier(account)
    if product_type == "delivery":
        required = notional
        rate = 1.0
        required_source = "delivery: full notional is paid in cash"
    elif multiplier is None:
        required = None
        rate = None
        required_source = "broker account multiplier unknown: margin requirement not shown"
        notes.append(required_source)
    else:
        effective = multiplier if product_type == "intraday" else min(multiplier, OVERNIGHT_MAX_MULTIPLIER)
        rate = 1.0 / effective
        required = notional * rate if notional is not None else None
        if product_type == "intraday":
            required_source = f"intraday: requirement = notional / broker multiplier {effective:g}"
        else:
            required_source = (
                f"overnight margin: requirement = notional / {effective:g} "
                f"(broker multiplier {multiplier:g}, overnight capped at {OVERNIGHT_MAX_MULTIPLIER:g}x)"
            )

    # Buying power is consumed by the order's notional at 1:1 (cash and margin
    # alike); the margin requirement is the equity needed, not buying power.
    buying_power = buying_power_from_account(account)
    balance_after = (buying_power - notional) if (buying_power is not None and notional is not None) else None
    if buying_power is None:
        notes.append("broker buying power unavailable: buying power after the order not shown")

    return {
        "quantity": quantity,
        "price": price,
        "notional": notional,
        "required_cash": required,
        "required_rate": rate,
        "required_source": required_source,
        "buying_power": buying_power,
        "balance_after": balance_after,
        "model_initial_margin": model_initial_margin,
        "model_source": "Reg-T model estimate (margin_engine, 50% initial); not a broker figure",
        "lot_size": lot_size,
        "min_order_size": min_order_size,
        "lot_error": lot_size_error(quantity, lot_size, min_order_size),
        "notes": notes,
    }


def reg_t_initial_margin(quantity: float, price: float | None, side: str) -> float | None:
    """Reg-T initial margin from ``margin_engine`` for one order (model estimate)."""
    if price is None or price <= 0:
        return None
    from showme.engine.services.margin_engine import DEFAULT_RULES, _position_margin

    signed = quantity if str(side).lower() == "buy" else -quantity
    initial, _maintenance = _position_margin(
        {"quantity": signed, "last": price}, dict(DEFAULT_RULES["reg_t"]),
    )
    return initial
