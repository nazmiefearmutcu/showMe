"""Upstox adapter (API v2, httpx).

The user supplies an access token from their own Upstox developer app; it is
stored in the credential store (``access_token``). Upstox issues daily tokens,
so an expired token shows up as an HTTP error and the adapter reports it.

Symbols are Upstox instrument keys, for example ``NSE_EQ|INE002A01018``. The
same key is the ``symbol`` of every position and order this adapter returns.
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
from .public_master import MasterSymbolError, decode_json, load_master
from .rest_base import RestBroker, as_float, check_prices, filter_status, position_from, side_of

DEFAULT_BASE_URL = "https://api.upstox.com/v2"

# Upstox's public instrument master (no login): every listed instrument with its
# ``instrument_key`` (the symbol this adapter uses) and ``lot_size``.
INSTRUMENT_MASTER_URL = "https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz"
_MASTER_KEY = "upstox:complete"


def _index_instrument_master(body: bytes) -> dict[str, dict[str, Any]]:
    rows = decode_json(body, "upstox")
    if not isinstance(rows, list) or (rows and not (isinstance(rows[0], dict) and "instrument_key" in rows[0] and "lot_size" in rows[0])):
        raise BrokerError("upstox: instrument master has an unexpected layout")
    index: dict[str, dict[str, Any]] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        key = str(row.get("instrument_key") or "").strip()
        if key and key not in index:
            index[key] = {
                "lot_size": as_float(row.get("lot_size")),
                "trading_symbol": str(row.get("trading_symbol") or "").strip() or None,
            }
    return index

_STATUS: dict[str, OrderStatus] = {
    "complete": OrderStatus.FILLED,
    "open": OrderStatus.ACCEPTED,
    "open pending": OrderStatus.ACCEPTED,
    "trigger pending": OrderStatus.ACCEPTED,
    "modify pending": OrderStatus.ACCEPTED,
    "cancel pending": OrderStatus.ACCEPTED,
    "rejected": OrderStatus.REJECTED,
    "cancelled": OrderStatus.CANCELLED,
    "put order req received": OrderStatus.NEW,
    "validation pending": OrderStatus.NEW,
}

_TYPE: dict[str, OrderType] = {
    "MARKET": OrderType.MARKET,
    "LIMIT": OrderType.LIMIT,
    "SL": OrderType.STOP_LIMIT,
    "SL-M": OrderType.STOP,
}


class UpstoxBroker(RestBroker):
    name = "upstox"
    base_url = DEFAULT_BASE_URL
    required_secrets = ("access_token",)

    def _headers(self) -> dict[str, str]:
        return {
            "Accept": "application/json",
            "Authorization": f"Bearer {self._secret('access_token')}",
        }

    # ── contract ─────────────────────────────────────────────────────────

    async def account(self) -> dict[str, Any]:
        payload = await self._request("GET", "/user/get-funds-and-margin")
        equity = (payload.get("data") or {}).get("equity") or {}
        available = as_float(equity.get("available_margin"))
        used = as_float(equity.get("used_margin"))
        return {
            "name": self.name,
            "cash": available,
            "equity": (available + used) if available is not None and used is not None else None,
            "buying_power": available,
            "currency": "INR",
        }

    async def instrument_meta(self, symbol: str) -> dict[str, Any]:
        """Lot size for an instrument key (``NSE_EQ|INE002A01018``) from Upstox's public master.

        A key the master does not list, or a row with no lot size, raises ``BrokerError``:
        the order gate then refuses the quantity instead of passing it unchecked.
        """
        key = str(symbol or "").strip()
        if "|" not in key:
            raise MasterSymbolError("upstox: symbol must be an instrument key such as NSE_EQ|INE002A01018")
        index = await load_master(
            _MASTER_KEY, INSTRUMENT_MASTER_URL, _index_instrument_master,
            label="upstox", transport=self._transport,
        )
        record = index.get(key)
        if record is None:
            raise BrokerError(f"upstox: {key} is not in the instrument master")
        lot = record.get("lot_size")
        if lot is None or lot <= 0:
            raise BrokerError(f"upstox: the instrument master has no lot size for {key}")
        return {
            "symbol": key,
            "tradable": None,
            "fractionable": None,
            "lot_size": lot,
            "min_order_size": None,
            "trading_symbol": record.get("trading_symbol"),
            "source": "upstox public instrument master (lot_size)",
        }

    async def list_positions(self) -> list[Position]:
        payload = await self._request("GET", "/portfolio/short-term-positions")
        out: list[Position] = []
        for row in payload.get("data") or []:
            size = as_float(row.get("quantity"), 0.0) or 0.0
            if size == 0:
                continue
            out.append(
                position_from(
                    str(row.get("instrument_token") or ""),
                    size,
                    entry_price=as_float(row.get("average_price")),
                    current_price=as_float(row.get("last_price")),
                    unrealized_pnl=as_float(row.get("pnl")),
                    raw=row,
                )
            )
        return out

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        payload = await self._request("GET", "/order/retrieve-all")
        orders = [self._to_order(row) for row in payload.get("data") or [] if isinstance(row, dict)]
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
        check_prices(order_type, limit_price, stop_price)
        if "|" not in symbol:
            raise BrokerError("upstox: symbol must be an instrument key such as NSE_EQ|INE002A01018")
        if float(quantity) <= 0 or float(quantity) != int(float(quantity)):
            raise BrokerError("upstox: quantity must be a positive whole number")
        side_enum = self.coerce_side(side)
        type_enum = self.coerce_type(order_type)
        tif = self.coerce_tif(time_in_force)
        upstox_type = {
            OrderType.MARKET: "MARKET",
            OrderType.LIMIT: "LIMIT",
            OrderType.STOP: "SL-M",
            OrderType.STOP_LIMIT: "SL",
        }[type_enum]
        body = {
            "quantity": int(quantity),
            "product": "D",
            "validity": "IOC" if tif == TimeInForce.IOC else "DAY",
            "price": float(limit_price or 0),
            "tag": (notes or "showme")[:40],
            "instrument_token": symbol,
            "order_type": upstox_type,
            "transaction_type": side_enum.value.upper(),
            "disclosed_quantity": 0,
            "trigger_price": float(stop_price or 0),
            "is_amo": False,
        }
        payload = await self._request("POST", "/order/place", json=body)
        order_id = str((payload.get("data") or {}).get("order_id") or "")
        if not order_id:
            raise BrokerError("upstox: order acknowledgement without an order_id")
        return Order(
            id=order_id,
            symbol=symbol,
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
        payload = await self._request("DELETE", "/order/cancel", params={"order_id": order_id})
        return payload.get("status") == "success"

    def _to_order(self, row: dict[str, Any]) -> Order:
        status = _STATUS.get(str(row.get("status") or "").lower(), OrderStatus.NEW)
        return Order(
            id=str(row.get("order_id") or ""),
            symbol=str(row.get("instrument_token") or ""),
            side=side_of(row.get("transaction_type")),
            quantity=as_float(row.get("quantity"), 0.0) or 0.0,
            order_type=_TYPE.get(str(row.get("order_type") or "").upper(), OrderType.MARKET),
            time_in_force=TimeInForce.DAY,
            limit_price=as_float(row.get("price")) or None,
            stop_price=as_float(row.get("trigger_price")) or None,
            status=status,
            filled_quantity=as_float(row.get("filled_quantity"), 0.0) or 0.0,
            avg_fill_price=as_float(row.get("average_price")) or None,
            submitted_at=str(row.get("order_timestamp") or ""),
            raw=row,
        )
