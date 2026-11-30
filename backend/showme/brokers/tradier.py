"""Tradier adapter over the Tradier brokerage REST API (httpx).

The user supplies their own access token and account number from their Tradier
developer dashboard. Tradier answers with JSON and puts errors under ``errors``
with an HTTP error status, which becomes a :class:`BrokerError`. An empty book
is reported as the literal string ``"null"`` by Tradier, so it maps to an empty
list only after an explicit check, never to a zero balance.

Positions carry the cost basis but not a live price; ``current_price`` and
``unrealized_pnl`` stay ``None`` (a gap) instead of being guessed.
"""
from __future__ import annotations

from typing import Any

from .base import (
    BrokerError,
    Order,
    OrderSide,
    OrderStatus,
    OrderType,
    Position,
    TimeInForce,
)
from .rest_base import RestBroker, as_float, filter_status, position_from

DEFAULT_BASE_URL = "https://api.tradier.com"

_STATUS: dict[str, OrderStatus] = {
    "open": OrderStatus.ACCEPTED,
    "pending": OrderStatus.NEW,
    "partially_filled": OrderStatus.PARTIALLY_FILLED,
    "filled": OrderStatus.FILLED,
    "expired": OrderStatus.CANCELLED,
    "canceled": OrderStatus.CANCELLED,
    "cancelled": OrderStatus.CANCELLED,
    "rejected": OrderStatus.REJECTED,
}

_SIDE: dict[str, OrderSide] = {
    "buy": OrderSide.BUY,
    "buy_to_cover": OrderSide.BUY,
    "sell": OrderSide.SELL,
    "sell_short": OrderSide.SELL,
}

_TYPE: dict[str, OrderType] = {
    "market": OrderType.MARKET,
    "limit": OrderType.LIMIT,
    "stop": OrderType.STOP,
    "stop_limit": OrderType.STOP_LIMIT,
}

_DURATION: dict[TimeInForce, str] = {
    TimeInForce.DAY: "day",
    TimeInForce.GTC: "gtc",
    # Tradier has no IOC duration for equities; "day" is the nearest value and is
    # the reason the pane shows the duration that was actually sent.
    TimeInForce.IOC: "day",
}


def _rows(payload: Any, outer: str, inner: str) -> list[dict[str, Any]]:
    """Tradier wraps lists as ``{outer: {inner: [...] | {...}}}`` and empties as ``"null"``."""
    if not isinstance(payload, dict):
        raise BrokerError(f"tradier {outer}: unexpected payload")
    box = payload.get(outer)
    if box in (None, "null", ""):
        return []
    if not isinstance(box, dict):
        raise BrokerError(f"tradier {outer}: unexpected payload")
    items = box.get(inner)
    if items in (None, "null", ""):
        return []
    if isinstance(items, dict):
        return [items]
    if isinstance(items, list):
        return [row for row in items if isinstance(row, dict)]
    raise BrokerError(f"tradier {outer}: unexpected payload")


class TradierBroker(RestBroker):
    name = "tradier"
    base_url = DEFAULT_BASE_URL
    required_secrets = ("access_token", "account_id")

    def _headers(self) -> dict[str, str]:
        token = self._secrets.get("access_token", "")
        headers = {"Accept": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        return headers

    def _path(self, suffix: str) -> str:
        return f"/v1/accounts/{self._secret('account_id')}{suffix}"

    # ── contract ─────────────────────────────────────────────────────────

    async def account(self) -> dict[str, Any]:
        payload = await self._request("GET", self._path("/balances"))
        balances = payload.get("balances") if isinstance(payload, dict) else None
        if not isinstance(balances, dict):
            raise BrokerError("tradier balances: unexpected payload")
        cash_block = balances.get("cash") if isinstance(balances.get("cash"), dict) else {}
        margin_block = balances.get("margin") if isinstance(balances.get("margin"), dict) else {}
        buying = as_float(margin_block.get("stock_buying_power"))
        if buying is None:
            buying = as_float(cash_block.get("cash_available"))
        return {
            "name": self.name,
            "cash": as_float(balances.get("total_cash")),
            "equity": as_float(balances.get("total_equity")),
            "buying_power": buying,
            "currency": "USD",
        }

    async def list_positions(self) -> list[Position]:
        rows = _rows(await self._request("GET", self._path("/positions")), "positions", "position")
        out: list[Position] = []
        for row in rows:
            size = as_float(row.get("quantity"), 0.0) or 0.0
            if size == 0:
                continue
            cost = as_float(row.get("cost_basis"))
            entry = (cost / abs(size)) if cost is not None else None
            out.append(
                position_from(
                    str(row.get("symbol") or ""),
                    size,
                    entry_price=entry,
                    current_price=None,
                    unrealized_pnl=None,
                    raw=row,
                )
            )
        return out

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        rows = _rows(await self._request("GET", self._path("/orders")), "orders", "order")
        orders = [self._to_order(row) for row in rows]
        return filter_status(orders, status)[: max(0, int(limit))]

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
    ) -> Order:
        self._require("trade")
        if not symbol or not symbol.strip():
            raise BrokerError("tradier: symbol is required")
        if float(quantity) <= 0 or float(quantity) != int(float(quantity)):
            raise BrokerError("tradier: quantity must be a positive whole number of shares")
        side_enum = self.coerce_side(side)
        type_enum = self.coerce_type(order_type)
        tif = self.coerce_tif(time_in_force)
        tradier_type = {
            OrderType.MARKET: "market",
            OrderType.LIMIT: "limit",
            OrderType.STOP: "stop",
            OrderType.STOP_LIMIT: "stop_limit",
        }[type_enum]
        clean_symbol = symbol.strip().upper()
        form: dict[str, Any] = {
            "class": "equity",
            "symbol": clean_symbol,
            "side": "buy" if side_enum == OrderSide.BUY else "sell",
            "quantity": str(int(quantity)),
            "type": tradier_type,
            "duration": _DURATION[tif],
        }
        if type_enum in (OrderType.LIMIT, OrderType.STOP_LIMIT):
            if limit_price is None:
                raise BrokerError("tradier: a limit price is required for this order type")
            form["price"] = str(limit_price)
        if type_enum in (OrderType.STOP, OrderType.STOP_LIMIT):
            if stop_price is None:
                raise BrokerError("tradier: a stop price is required for this order type")
            form["stop"] = str(stop_price)
        payload = await self._request("POST", self._path("/orders"), data=form)
        order = payload.get("order") if isinstance(payload, dict) else None
        if not isinstance(order, dict) or not order.get("id"):
            raise BrokerError("tradier: order response carried no id")
        if str(order.get("status") or "").lower() != "ok":
            raise BrokerError(f"tradier: order not accepted ({order.get('status') or 'unknown'})")
        return Order(
            id=str(order["id"]),
            symbol=clean_symbol,
            side=side_enum,
            quantity=float(quantity),
            order_type=type_enum,
            time_in_force=tif,
            limit_price=limit_price,
            stop_price=stop_price,
            status=OrderStatus.NEW,
            notes=notes,
            raw=payload,
        )

    async def cancel_order(self, order_id: str) -> bool:
        self._require("trade")
        payload = await self._request("DELETE", self._path(f"/orders/{order_id}"))
        order = payload.get("order") if isinstance(payload, dict) else None
        return isinstance(order, dict) and str(order.get("status") or "").lower() == "ok"

    def _to_order(self, row: dict[str, Any]) -> Order:
        return Order(
            id=str(row.get("id") or ""),
            symbol=str(row.get("symbol") or ""),
            side=_SIDE.get(str(row.get("side") or "").lower(), OrderSide.SELL),
            quantity=as_float(row.get("quantity"), 0.0) or 0.0,
            order_type=_TYPE.get(str(row.get("type") or "").lower(), OrderType.MARKET),
            time_in_force=TimeInForce.GTC if str(row.get("duration") or "").lower() == "gtc" else TimeInForce.DAY,
            limit_price=as_float(row.get("price")) or None,
            stop_price=as_float(row.get("stop")) or None,
            status=_STATUS.get(str(row.get("status") or "").lower(), OrderStatus.NEW),
            filled_quantity=as_float(row.get("exec_quantity"), 0.0) or 0.0,
            avg_fill_price=as_float(row.get("avg_fill_price")) or None,
            submitted_at=str(row.get("create_date") or ""),
            raw=row,
        )
