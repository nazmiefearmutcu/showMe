"""PAPER portfolios: persistent, live-marked simulated trading books.

Every portfolio here is fake money. Every view the engine returns carries
``label == "PAPER"`` so no paper number can be mistaken for a live account.

Model (deliberately simple, and stated as such in the output):

* Cash is the collateral pool. Opening exposure locks ``notional / leverage``
  as margin; closing releases the proportional margin and credits realised P&L.
* Market fills use the caller's live reference price, adjusted by
  ``slippage_bps`` against the trader. Limit and stop orders rest until the
  live price crosses them, then fill (limit at the better of limit and price,
  stop at the triggered price plus slippage). Every fill records the reference
  price and its quote timestamp.
* Fees are ``fee_bps`` of notional per fill, both default 0 and shown on every
  view.
* Leverage above 1x is accepted only for crypto symbols. Liquidation price is
  an estimate: ``(entry - M/q) / (1 - MMR)`` for longs and
  ``(entry + M/q) / (1 + MMR)`` for shorts, where ``M`` is the position margin
  plus, for ``cross`` mode, the free cash, ``q`` the quantity and ``MMR`` a flat
  0.5% maintenance rate. A crossed liquidation closes the position and loses its
  margin. Exchange-specific tiers and funding are not modelled.

The module is split in two layers: :class:`PaperBook` is a pure state machine
(no I/O) and the store functions persist it as JSON under
``<app_home>/state/paper``. :class:`PaperPortfolioBroker` adapts a stored book to
the :class:`BaseBroker` contract, registered as ``paper:<portfolio_id>``.
"""
from __future__ import annotations

import copy
import json
import math
import os
import re
import threading
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from showme.app_paths import app_home

from .base import (
    BaseBroker,
    BrokerError,
    Order,
    OrderSide,
    OrderStatus,
    OrderType,
    Position,
    TimeInForce,
)

PAPER_LABEL = "PAPER"
STATE_VERSION = 1
MAINTENANCE_MARGIN_RATE = 0.005
MAX_LEVERAGE = 125.0
MARGIN_MODES = ("cross", "isolated")
ORDER_TYPES = ("market", "limit", "stop", "stop_limit")
TIF_VALUES = ("day", "gtc", "ioc", "fok")
_RESTING = (OrderStatus.ACCEPTED.value, OrderStatus.PARTIALLY_FILLED.value)
_PORTFOLIO_ID = re.compile(r"^pf_[0-9a-f]{12}$")
_LOCK = threading.RLock()


class _Rejected(Exception):
    """Internal: an order cannot execute right now (recorded, not raised raw)."""


def _now() -> str:
    return datetime.now(tz=timezone.utc).isoformat()


def _positive(value: Any, what: str) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise BrokerError(f"{what} must be numeric") from exc
    if not math.isfinite(number) or number <= 0:
        raise BrokerError(f"{what} must be a positive finite number")
    return number


def _non_negative(value: Any, what: str, ceiling: float) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise BrokerError(f"{what} must be numeric") from exc
    if not math.isfinite(number) or number < 0 or number > ceiling:
        raise BrokerError(f"{what} must be between 0 and {ceiling:g}")
    return number


def _symbol(value: Any) -> str:
    text = str(value or "").strip().upper()
    if not text:
        raise BrokerError("symbol is required")
    return text


def _side(value: Any) -> str:
    text = str(getattr(value, "value", value) or "").strip().lower()
    if text not in ("buy", "sell"):
        raise BrokerError("side must be buy or sell")
    return text


def _is_crypto(symbol: str) -> bool:
    from showme.quotes import is_crypto_symbol

    return bool(is_crypto_symbol(symbol))


PRODUCTS = ("MIS", "NRML")


def _product(value: Any) -> str | None:
    """Optional intraday (MIS) or carry (NRML) tag, carried as order metadata."""
    if value is None or str(value).strip() == "":
        return None
    text = str(value).strip().upper()
    if text not in PRODUCTS:
        raise BrokerError("product must be MIS or NRML")
    return text


def _equity_product_type(value: Any) -> str:
    """Equity product type as stored on the order. Imported lazily to keep this module light."""
    from showme.brokers.equity_order import normalise_product_type

    try:
        return normalise_product_type(str(value))
    except ValueError as exc:
        raise BrokerError(str(exc)) from exc


def _lot_size(value: Any, qty: float) -> int | None:
    """Contract lot size: a whole number of lots, so quantity must be a whole multiple of it.

    Option orders are sized in lots (one lot is ``lot_size`` units of the contract),
    so a quantity that is not a whole multiple of the lot is refused before anything
    is recorded.
    """
    if value is None:
        return None
    try:
        lot = int(value)
    except (TypeError, ValueError) as exc:
        raise BrokerError("lot_size must be a whole number") from exc
    if lot < 1 or float(value) != float(lot):
        raise BrokerError("lot_size must be a whole number of at least 1")
    multiples = qty / lot
    if round(multiples) < 1 or abs(multiples - round(multiples)) > 1e-9:
        raise BrokerError(f"quantity must be a whole multiple of the lot size {lot}")
    return lot


class PaperBook:
    """Pure state machine for one PAPER portfolio. Never touches disk."""

    def __init__(self, state: dict[str, Any]) -> None:
        self.state = state

    # ── construction ──────────────────────────────────────────────────────

    @classmethod
    def new(
        cls,
        *,
        name: str,
        starting_cash: float = 100_000.0,
        slippage_bps: float = 0.0,
        fee_bps: float = 0.0,
    ) -> PaperBook:
        clean_name = str(name or "").strip()
        if not clean_name or len(clean_name) > 60:
            raise BrokerError("portfolio name must be 1-60 characters")
        cash = _positive(starting_cash, "starting_cash")
        now = _now()
        state = {
            "version": STATE_VERSION,
            "id": f"pf_{uuid.uuid4().hex[:12]}",
            "name": clean_name,
            "label": PAPER_LABEL,
            "starting_cash": cash,
            "cash": cash,
            "slippage_bps": _non_negative(slippage_bps, "slippage_bps", 1000.0),
            "fee_bps": _non_negative(fee_bps, "fee_bps", 1000.0),
            "realized_total": 0.0,
            "created_at": now,
            "updated_at": now,
            "marks": {},
            "positions": {},
            "orders": [],
            "fills": [],
            "ledger": [{"ts": now, "kind": "created", "amount": cash}],
        }
        return cls(state)

    @property
    def id(self) -> str:
        return str(self.state["id"])

    @property
    def name(self) -> str:
        return str(self.state["name"])

    def to_dict(self) -> dict[str, Any]:
        return copy.deepcopy(self.state)

    # ── margin helpers ────────────────────────────────────────────────────

    def _liquidation_price(self, pos: dict[str, Any]) -> float | None:
        collateral = float(pos["margin"])
        if pos["margin_mode"] == "cross":
            collateral += max(float(self.state["cash"]), 0.0)
        per_unit = collateral / float(pos["quantity"])
        entry = float(pos["entry_price"])
        if pos["side"] == "buy":
            liq = (entry - per_unit) / (1.0 - MAINTENANCE_MARGIN_RATE)
        else:
            liq = (entry + per_unit) / (1.0 + MAINTENANCE_MARGIN_RATE)
        return round(liq, 8) if liq > 0 else None

    def _refresh_liquidation(self) -> None:
        for pos in self.state["positions"].values():
            pos["liquidation_price"] = self._liquidation_price(pos)

    @staticmethod
    def _unrealized(pos: dict[str, Any]) -> float:
        sign = 1.0 if pos["side"] == "buy" else -1.0
        return float(pos["quantity"]) * (float(pos["mark_price"]) - float(pos["entry_price"])) * sign

    # ── order entry ───────────────────────────────────────────────────────

    def submit(
        self,
        *,
        symbol: str,
        side: Any,
        quantity: Any,
        order_type: Any = "market",
        time_in_force: Any = "day",
        limit_price: Any = None,
        stop_price: Any = None,
        leverage: Any = 1,
        margin_mode: Any = "cross",
        reduce_only: bool = False,
        notes: str = "",
        client_id: str | None = None,
        reference_price: Any = None,
        quote_ts: str | None = None,
        product: Any = None,
        lot_size: Any = None,
        product_type: str | None = None,
    ) -> dict[str, Any]:
        """Record and, when executable now, fill an order. Returns its dict.

        Raises :class:`BrokerError` for invalid requests (nothing recorded) and
        for orders rejected at entry (the rejected order is recorded first).
        A repeated ``client_id`` returns the original order (idempotent).
        """
        if client_id:
            for existing in self.state["orders"]:
                if existing.get("client_id") == client_id:
                    return copy.deepcopy(existing)
        sym = _symbol(symbol)
        side_value = _side(side)
        qty = _positive(quantity, "quantity")
        product_tag = _product(product)
        lot = _lot_size(lot_size, qty)
        kind = str(getattr(order_type, "value", order_type) or "market").strip().lower()
        if kind not in ORDER_TYPES:
            raise BrokerError(f"order_type must be one of {', '.join(ORDER_TYPES)}")
        tif = str(getattr(time_in_force, "value", time_in_force) or "day").strip().lower()
        if tif not in TIF_VALUES:
            raise BrokerError(f"time_in_force must be one of {', '.join(TIF_VALUES)}")
        lev = self._leverage(sym, leverage)
        mode = str(margin_mode or "cross").strip().lower()
        if mode not in MARGIN_MODES:
            raise BrokerError("margin_mode must be cross or isolated")
        lim = _positive(limit_price, "limit_price") if kind in ("limit", "stop_limit") else None
        stp = _positive(stop_price, "stop_price") if kind in ("stop", "stop_limit") else None
        if kind == "limit" and lim is None:
            raise BrokerError("limit orders need a limit_price")
        ref: float | None = None
        if reference_price is not None:
            ref = _positive(reference_price, "reference price")
        elif kind == "market" and limit_price is not None:
            ref = _positive(limit_price, "reference price")
        order: dict[str, Any] = {
            "id": str(uuid.uuid4()),
            "client_id": client_id or None,
            "symbol": sym,
            "side": side_value,
            "quantity": qty,
            "order_type": kind,
            "time_in_force": tif,
            "limit_price": lim,
            "stop_price": stp,
            "triggered": False,
            "leverage": lev,
            "margin_mode": mode,
            "reduce_only": bool(reduce_only),
            "status": OrderStatus.NEW.value,
            "filled_quantity": 0.0,
            "avg_fill_price": None,
            "fee_paid": 0.0,
            "submitted_at": _now(),
            "filled_at": None,
            "reject_reason": None,
            "notes": str(notes or ""),
            "label": PAPER_LABEL,
        }
        if product_tag is not None:
            order["product"] = product_tag
        if lot is not None:
            order["lot_size"] = lot
        if product_type is not None:
            # Equity product type (delivery | intraday | margin) is stored with the
            # order itself, so the ledger shows what was chosen at entry.
            order["product_type"] = _equity_product_type(product_type)
        self.state["orders"].append(order)
        self._touch()
        pos = self.state["positions"].get(sym)
        if order["reduce_only"] and (pos is None or pos["side"] == side_value):
            self._reject(order, "reduce_only order has no open position to reduce")
            raise BrokerError(order["reject_reason"])

        if kind == "market":
            if ref is None:
                self._reject(order, "paper market order requires a live price (last) or a limit_price reference")
                raise BrokerError(order["reject_reason"])
            try:
                self._execute(order, ref, _now(), quote_ts, slip=True)
            except _Rejected as exc:
                self._reject(order, str(exc))
                raise BrokerError(str(exc)) from exc
            return copy.deepcopy(order)

        order["status"] = OrderStatus.ACCEPTED.value
        if ref is not None:
            try:
                self._try_resting(order, ref, _now(), quote_ts)
            except _Rejected as exc:
                self._reject(order, str(exc))
                return copy.deepcopy(order)
        if order["status"] == OrderStatus.ACCEPTED.value and tif in ("ioc", "fok"):
            order["status"] = OrderStatus.CANCELLED.value
            order["reject_reason"] = f"{tif.upper()} order did not trade immediately"
        self._touch()
        return copy.deepcopy(order)

    def cancel(self, order_id: str) -> bool:
        for order in self.state["orders"]:
            if order["id"] == order_id:
                if order["status"] not in (OrderStatus.ACCEPTED.value, OrderStatus.PARTIALLY_FILLED.value):
                    return False
                order["status"] = OrderStatus.CANCELLED.value
                self._touch()
                return True
        return False

    # ── market data ───────────────────────────────────────────────────────

    def on_price(self, symbol: str, price: Any, ts: str | None = None) -> list[dict[str, Any]]:
        """Mark ``symbol`` to a live price, fire liquidations and crossed orders.

        Returns the fills created by this tick (oldest first).
        """
        sym = _symbol(symbol)
        mark = _positive(price, "mark price")
        stamp = ts or _now()
        self.state["marks"][sym] = {"price": mark, "ts": stamp}
        fills: list[dict[str, Any]] = []
        pos = self.state["positions"].get(sym)
        if pos is not None:
            pos["mark_price"] = mark
            pos["mark_ts"] = stamp
            liq = pos.get("liquidation_price")
            crossed = liq is not None and (
                (pos["side"] == "buy" and mark <= liq) or (pos["side"] == "sell" and mark >= liq)
            )
            if crossed:
                fills.append(self._liquidate(sym, float(liq), stamp))
        for order in list(self.state["orders"]):
            if order["symbol"] != sym or order["status"] not in _RESTING:
                continue
            try:
                fill = self._try_resting(order, mark, stamp, stamp)
            except _Rejected as exc:
                self._reject(order, str(exc))
                continue
            if fill is not None:
                fills.append(fill)
        self._refresh_liquidation()
        self._touch()
        return fills

    def mark_model(self, symbol: Any, price: Any, ts: str | None = None) -> None:
        """Mark a model-priced option position. Never fills orders or liquidates.

        Model marks come from the OSA Black-Scholes model with the underlying's
        live quote. They update the position's P&L but must not trigger resting
        orders, which only a live quote may do.
        """
        sym = _symbol(symbol)
        mark = _positive(price, "mark price")
        stamp = ts or _now()
        self.state["marks"][sym] = {"price": mark, "ts": stamp, "source": "model"}
        pos = self.state["positions"].get(sym)
        if pos is not None:
            pos["mark_price"] = mark
            pos["mark_ts"] = stamp
        self._touch()

    # ── internals ─────────────────────────────────────────────────────────

    def _leverage(self, symbol: str, value: Any) -> float:
        lev = 1.0 if value in (None, "") else _positive(value, "leverage")
        if lev < 1.0 or lev > MAX_LEVERAGE:
            raise BrokerError(f"leverage must be between 1 and {MAX_LEVERAGE:g}")
        if lev > 1.0 and not _is_crypto(symbol):
            raise BrokerError("leverage above 1x is only available for crypto symbols in PAPER portfolios")
        return lev

    def _touch(self) -> None:
        self.state["updated_at"] = _now()

    def _reject(self, order: dict[str, Any], reason: str) -> None:
        order["status"] = OrderStatus.REJECTED.value
        order["reject_reason"] = reason
        self._touch()

    def _try_resting(
        self,
        order: dict[str, Any],
        price: float,
        ts: str,
        quote_ts: str | None,
    ) -> dict[str, Any] | None:
        buy = order["side"] == "buy"
        kind = order["order_type"]
        lim = order.get("limit_price")
        stp = order.get("stop_price")
        if kind == "limit":
            if buy and price <= lim or (not buy and price >= lim):
                return self._execute(order, min(price, lim) if buy else max(price, lim), ts, quote_ts, slip=False)
            return None
        if kind == "stop":
            if buy and price >= stp or (not buy and price <= stp):
                return self._execute(order, price, ts, quote_ts, slip=True)
            return None
        if kind == "stop_limit":
            if not order.get("triggered") and (buy and price >= stp or (not buy and price <= stp)):
                order["triggered"] = True
            if order.get("triggered") and (buy and price <= lim or (not buy and price >= lim)):
                return self._execute(order, min(price, lim) if buy else max(price, lim), ts, quote_ts, slip=False)
        return None

    def _execute(
        self,
        order: dict[str, Any],
        base: float,
        ts: str,
        quote_ts: str | None,
        *,
        slip: bool,
    ) -> dict[str, Any]:
        sym = order["symbol"]
        side = order["side"]
        remaining = float(order["quantity"]) - float(order["filled_quantity"])
        if order["reduce_only"]:
            pos = self.state["positions"].get(sym)
            if pos is None or pos["side"] == side:
                raise _Rejected("reduce_only order has no open position to reduce")
            remaining = min(remaining, float(pos["quantity"]))
        price = float(base)
        slip_bps = float(self.state["slippage_bps"]) if slip else 0.0
        if slip and slip_bps:
            factor = 1.0 + slip_bps / 1e4 if side == "buy" else 1.0 - slip_bps / 1e4
            price = base * factor
        if remaining <= 1e-12:
            raise _Rejected("nothing left to fill")
        fill = self._apply(sym, side, remaining, price, float(order["leverage"]), order["margin_mode"], ts)
        fill.update({
            "order_id": order["id"],
            "ref_price": base,
            "slippage_bps": slip_bps,
            "quote_ts": quote_ts,
            "kind": "fill",
        })
        self.state["fills"].append(fill)
        filled_before = float(order["filled_quantity"])
        new_filled = filled_before + remaining
        prev_avg = float(order["avg_fill_price"] or 0.0)
        order["avg_fill_price"] = (prev_avg * filled_before + price * remaining) / new_filled
        order["filled_quantity"] = new_filled
        order["fee_paid"] = float(order["fee_paid"]) + fill["fee"]
        order["filled_at"] = ts
        order["status"] = (
            OrderStatus.FILLED.value
            if new_filled >= float(order["quantity"]) - 1e-12 or order["reduce_only"]
            else OrderStatus.PARTIALLY_FILLED.value
        )
        self._touch()
        return fill

    def _apply(
        self,
        sym: str,
        side: str,
        qty: float,
        price: float,
        lev: float,
        mode: str,
        ts: str,
    ) -> dict[str, Any]:
        st = self.state
        pos = st["positions"].get(sym)
        fee = qty * price * float(st["fee_bps"]) / 1e4
        close_q = 0.0
        realized = 0.0
        released = 0.0
        if pos is not None and pos["side"] != side:
            close_q = min(qty, float(pos["quantity"]))
            sign = 1.0 if pos["side"] == "buy" else -1.0
            realized = close_q * (price - float(pos["entry_price"])) * sign
            released = float(pos["margin"]) * close_q / float(pos["quantity"])
        open_q = qty - close_q
        margin_needed = open_q * price / lev
        cash_after = float(st["cash"]) + released + realized - fee - margin_needed
        if cash_after < -1e-9:
            raise _Rejected("insufficient PAPER cash for the required margin and fee")
        st["cash"] = cash_after
        st["realized_total"] = float(st["realized_total"]) + realized
        if close_q > 0 and pos is not None:
            pos["quantity"] = float(pos["quantity"]) - close_q
            pos["margin"] = float(pos["margin"]) - released
            pos["realized_pnl"] = float(pos.get("realized_pnl", 0.0)) + realized
            if pos["quantity"] <= 1e-12:
                st["positions"].pop(sym, None)
                pos = None
        if open_q > 0:
            if pos is None:
                pos = {
                    "symbol": sym,
                    "side": side,
                    "quantity": 0.0,
                    "entry_price": price,
                    "margin": 0.0,
                    "leverage": lev,
                    "margin_mode": mode,
                    "realized_pnl": 0.0,
                    "opened_at": ts,
                    "label": PAPER_LABEL,
                }
                st["positions"][sym] = pos
            new_qty = float(pos["quantity"]) + open_q
            pos["entry_price"] = (float(pos["entry_price"]) * float(pos["quantity"]) + price * open_q) / new_qty
            pos["quantity"] = new_qty
            pos["margin"] = float(pos["margin"]) + margin_needed
            pos["leverage"] = lev
            pos["margin_mode"] = mode
        if pos is not None:
            pos["mark_price"] = price
            pos["mark_ts"] = ts
        self._refresh_liquidation()
        return {
            "id": str(uuid.uuid4()),
            "symbol": sym,
            "side": side,
            "quantity": qty,
            "price": price,
            "fee": fee,
            "realized_pnl": realized,
            "ts": ts,
            "label": PAPER_LABEL,
        }

    def _liquidate(self, sym: str, liq: float, ts: str) -> dict[str, Any]:
        """Close a liquidated position at the liquidation price.

        Isolated: the position's margin is forfeited (realised loss = margin),
        as stated in the module doc. Cross: the loss is the position's P&L at
        ``liq``, capped at the margin plus the free cash, so equity never goes
        negative. Cash is credited with the margin the position held plus the
        loss, so the cash movement and the realised total always agree.
        """
        pos = self.state["positions"].pop(sym)
        sign = 1.0 if pos["side"] == "buy" else -1.0
        margin = float(pos["margin"])
        cash = float(self.state["cash"])
        if pos["margin_mode"] == "cross":
            pnl = float(pos["quantity"]) * (float(liq) - float(pos["entry_price"])) * sign
            loss = max(pnl, -(margin + max(cash, 0.0)))
        else:
            loss = -margin
        self.state["cash"] = cash + margin + loss
        self.state["realized_total"] = float(self.state["realized_total"]) + loss
        fill = {
            "id": str(uuid.uuid4()),
            "order_id": None,
            "symbol": sym,
            "side": "sell" if pos["side"] == "buy" else "buy",
            "quantity": float(pos["quantity"]),
            "price": float(liq),
            "ref_price": float(liq),
            "fee": 0.0,
            "slippage_bps": 0.0,
            "realized_pnl": loss,
            "quote_ts": ts,
            "ts": ts,
            "kind": "liquidation",
            "label": PAPER_LABEL,
        }
        self.state["fills"].append(fill)
        return fill

    # ── portfolio operations ──────────────────────────────────────────────

    def top_up(self, amount: Any) -> float:
        value = _positive(amount, "amount")
        self.state["cash"] = float(self.state["cash"]) + value
        self.state["starting_cash"] = float(self.state["starting_cash"]) + value
        self.state["ledger"].append({"ts": _now(), "kind": "top_up", "amount": value})
        self._touch()
        return value

    def reset(self) -> None:
        self.state["cash"] = float(self.state["starting_cash"])
        self.state["positions"] = {}
        self.state["orders"] = []
        self.state["fills"] = []
        self.state["marks"] = {}
        self.state["realized_total"] = 0.0
        self.state["ledger"].append({"ts": _now(), "kind": "reset", "amount": self.state["cash"]})
        self._touch()

    # ── views ─────────────────────────────────────────────────────────────

    def _mark_source(self, symbol: str) -> str | None:
        mark = self.state["marks"].get(symbol)
        if not mark:
            return None
        return "model" if mark.get("source") == "model" else "live"

    def positions_view(self) -> list[dict[str, Any]]:
        rows = []
        for pos in self.state["positions"].values():
            unreal = self._unrealized(pos)
            notional = float(pos["quantity"]) * float(pos["mark_price"])
            cost = float(pos["quantity"]) * float(pos["entry_price"])
            rows.append({
                "symbol": pos["symbol"],
                "side": pos["side"],
                "quantity": float(pos["quantity"]),
                "entry_price": float(pos["entry_price"]),
                "mark_price": float(pos["mark_price"]),
                "mark_ts": pos.get("mark_ts"),
                "mark_source": self._mark_source(pos["symbol"]),
                "notional": notional,
                "margin": float(pos["margin"]),
                "leverage": float(pos["leverage"]),
                "margin_mode": pos["margin_mode"],
                "liquidation_price": pos.get("liquidation_price"),
                "unrealized_pnl": unreal,
                "unrealized_pct": (unreal / cost * 100.0) if cost else None,
                "realized_pnl": float(pos.get("realized_pnl", 0.0)),
                "opened_at": pos.get("opened_at"),
                "label": PAPER_LABEL,
            })
        return sorted(rows, key=lambda r: r["symbol"])

    def account(self) -> dict[str, Any]:
        positions = self.state["positions"].values()
        margin = sum(float(p["margin"]) for p in positions)
        unreal = sum(self._unrealized(p) for p in positions)
        cash = float(self.state["cash"])
        equity = cash + margin + unreal
        marks = self.state["marks"].values()
        last_mark = max((m["ts"] for m in marks), default=None)
        return {
            "name": self.name,
            "label": PAPER_LABEL,
            "portfolio_id": self.id,
            "cash": round(cash, 8),
            "equity": round(equity, 8),
            "buying_power": round(cash, 8),
            "margin_used": round(margin, 8),
            "unrealized_pnl": round(unreal, 8),
            "realized_pnl": round(float(self.state["realized_total"]), 8),
            "starting_cash": float(self.state["starting_cash"]),
            "total_pnl": round(equity - float(self.state["starting_cash"]), 8),
            "slippage_bps": float(self.state["slippage_bps"]),
            "fee_bps": float(self.state["fee_bps"]),
            "n_positions": len(self.state["positions"]),
            "n_orders": len(self.state["orders"]),
            "n_open_orders": sum(1 for o in self.state["orders"] if o["status"] in _RESTING),
            "last_mark_ts": last_mark,
            "as_of": _now(),
            "created_at": self.state["created_at"],
        }

    def orders_view(self, *, status: str = "all", limit: int = 200) -> list[dict[str, Any]]:
        rows = list(reversed(self.state["orders"]))
        if status == "open":
            rows = [o for o in rows if o["status"] in _RESTING]
        elif status == "closed":
            rows = [o for o in rows if o["status"] not in _RESTING]
        return [copy.deepcopy(o) for o in rows[: max(1, int(limit))]]

    def fills_view(self, *, limit: int = 200) -> list[dict[str, Any]]:
        return [copy.deepcopy(f) for f in reversed(self.state["fills"])][: max(1, int(limit))]

    def marks_view(self) -> dict[str, dict[str, Any]]:
        return copy.deepcopy(self.state["marks"])


# ── persistence ─────────────────────────────────────────────────────────────


def portfolio_dir() -> Path:
    path = app_home() / "state" / "paper"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _file_for(portfolio_id: str) -> Path:
    if not _PORTFOLIO_ID.match(str(portfolio_id or "")):
        raise KeyError(f"unknown paper portfolio: {portfolio_id}")
    return portfolio_dir() / f"{portfolio_id}.json"


def _write_atomic(path: Path, payload: dict[str, Any]) -> None:
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, indent=1, sort_keys=True), encoding="utf-8")
    os.replace(tmp, path)


def load_book(portfolio_id: str) -> PaperBook:
    path = _file_for(portfolio_id)
    with _LOCK:
        if not path.exists():
            raise KeyError(f"unknown paper portfolio: {portfolio_id}")
        try:
            state = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise BrokerError(f"paper portfolio {portfolio_id} is unreadable: {exc}") from exc
    if not isinstance(state, dict) or state.get("version") != STATE_VERSION:
        raise BrokerError(f"paper portfolio {portfolio_id} has an unsupported state version")
    return PaperBook(state)


def save_book(book: PaperBook) -> None:
    with _LOCK:
        _write_atomic(_file_for(book.id), book.to_dict())


@contextmanager
def edit_book(portfolio_id: str) -> Iterator[PaperBook]:
    """Load, yield, and always persist a portfolio (rejections included)."""
    with _LOCK:
        book = load_book(portfolio_id)
        try:
            yield book
        finally:
            save_book(book)


def list_books() -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    with _LOCK:
        for path in sorted(portfolio_dir().glob("pf_*.json")):
            try:
                book = load_book(path.stem)
            except (KeyError, BrokerError):
                continue
            rows.append(book.account())
    return sorted(rows, key=lambda r: r["created_at"])


def create_book(
    *,
    name: str,
    starting_cash: float = 100_000.0,
    slippage_bps: float = 0.0,
    fee_bps: float = 0.0,
) -> PaperBook:
    with _LOCK:
        wanted = str(name or "").strip().lower()
        if any(str(r["name"]).lower() == wanted for r in list_books()):
            raise BrokerError(f"a PAPER portfolio named '{name}' already exists")
        book = PaperBook.new(
            name=name, starting_cash=starting_cash, slippage_bps=slippage_bps, fee_bps=fee_bps,
        )
        save_book(book)
        return book


def delete_book(portfolio_id: str) -> None:
    with _LOCK:
        path = _file_for(portfolio_id)
        if not path.exists():
            raise KeyError(f"unknown paper portfolio: {portfolio_id}")
        path.unlink()


# ── broker adapter ──────────────────────────────────────────────────────────


class PaperPortfolioBroker(BaseBroker):
    """BaseBroker view over one stored PAPER portfolio (``paper:<id>``)."""

    def __init__(self, portfolio_id: str) -> None:
        load_book(portfolio_id)  # raises KeyError when unknown
        self.portfolio_id = portfolio_id
        self.name = f"paper:{portfolio_id}"

    async def account(self) -> dict[str, Any]:
        return load_book(self.portfolio_id).account()

    async def list_positions(self) -> list[Position]:
        out: list[Position] = []
        for row in load_book(self.portfolio_id).positions_view():
            out.append(Position(
                symbol=row["symbol"],
                side=OrderSide(row["side"]),
                quantity=row["quantity"],
                entry_price=row["entry_price"],
                current_price=row["mark_price"],
                unrealized_pnl=row["unrealized_pnl"],
                realized_pnl=row["realized_pnl"],
                raw={k: row[k] for k in (
                    "margin", "leverage", "margin_mode", "liquidation_price", "label", "mark_ts",
                )},
            ))
        return out

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        out: list[Order] = []
        for row in load_book(self.portfolio_id).orders_view(status=status, limit=limit):
            out.append(_order_from_row(row))
        return out

    async def submit_order(
        self,
        *,
        symbol: str,
        side: OrderSide | str,
        quantity: float,
        order_type: OrderType | str = OrderType.MARKET,
        time_in_force: TimeInForce | str = TimeInForce.DAY,
        limit_price: float | None = None,
        stop_price: float | None = None,
        notes: str = "",
        leverage: float = 1,
        margin_mode: str = "cross",
        reduce_only: bool = False,
        client_id: str | None = None,
        reference_price: float | None = None,
        product: str | None = None,
        lot_size: int | None = None,
        product_type: str | None = None,
    ) -> Order:
        # The reference is taken only from the explicit argument. Free-text
        # notes are the caller's words; a "last:" typed there must not become
        # the fill price.
        ref = reference_price
        with edit_book(self.portfolio_id) as book:
            row = book.submit(
                symbol=symbol,
                side=side,
                quantity=quantity,
                order_type=order_type,
                time_in_force=time_in_force,
                limit_price=limit_price,
                stop_price=stop_price,
                leverage=leverage,
                margin_mode=margin_mode,
                reduce_only=reduce_only,
                notes=notes,
                client_id=client_id,
                reference_price=ref,
                quote_ts=None if ref is None else _now(),
                product=product,
                lot_size=lot_size,
                product_type=product_type,
            )
        return _order_from_row(row)

    async def cancel_order(self, order_id: str) -> bool:
        with edit_book(self.portfolio_id) as book:
            return book.cancel(order_id)

    async def close_position(self, symbol: str, *, quantity: float | None = None) -> Order:
        sym = _symbol(symbol)
        with edit_book(self.portfolio_id) as book:
            pos = book.state["positions"].get(sym)
            if pos is None:
                raise BrokerError(f"no position for {sym}")
            mark = book.state["marks"].get(sym)
            if mark is None:
                raise BrokerError(f"no live price for {sym}; refresh the PAPER portfolio marks first")
            qty = float(quantity) if quantity is not None else float(pos["quantity"])
            if qty > float(pos["quantity"]) + 1e-12:
                raise BrokerError(f"requested {qty} > held {pos['quantity']}")
            opposite = "sell" if pos["side"] == "buy" else "buy"
            row = book.submit(
                symbol=sym,
                side=opposite,
                quantity=qty,
                order_type="market",
                reduce_only=True,
                notes=f"close_position {sym}",
                reference_price=mark["price"],
                quote_ts=mark["ts"],
            )
        return _order_from_row(row)


def _hint_from_notes(notes: str) -> float | None:
    if notes and "last:" in notes:
        try:
            return float(notes.split("last:", 1)[1].split()[0])
        except (ValueError, IndexError):
            return None
    return None


def _order_from_row(row: dict[str, Any]) -> Order:
    order = Order(
        id=str(row["id"]),
        symbol=str(row["symbol"]),
        side=OrderSide(row["side"]),
        quantity=float(row["quantity"]),
        order_type=OrderType(row["order_type"]),
        time_in_force=TimeInForce(row["time_in_force"]),
        limit_price=row.get("limit_price"),
        stop_price=row.get("stop_price"),
        status=OrderStatus(row["status"]),
        filled_quantity=float(row.get("filled_quantity") or 0.0),
        avg_fill_price=row.get("avg_fill_price"),
        submitted_at=str(row["submitted_at"]),
        filled_at=row.get("filled_at"),
        notes=str(row.get("notes") or ""),
    )
    order.raw = {
        k: row.get(k) for k in (
            "leverage", "margin_mode", "reduce_only", "fee_paid", "reject_reason",
            "client_id", "label", "product_type",
        )
    }
    return order


def paper_broker_for(name: str) -> PaperPortfolioBroker:
    """Resolve ``paper:<id>``. Raises KeyError for unknown portfolios."""
    _, _, portfolio_id = name.partition(":")
    return PaperPortfolioBroker(portfolio_id)


__all__ = [
    "MAINTENANCE_MARGIN_RATE",
    "MAX_LEVERAGE",
    "PAPER_LABEL",
    "PaperBook",
    "PaperPortfolioBroker",
    "create_book",
    "delete_book",
    "edit_book",
    "list_books",
    "load_book",
    "paper_broker_for",
    "portfolio_dir",
    "save_book",
]
