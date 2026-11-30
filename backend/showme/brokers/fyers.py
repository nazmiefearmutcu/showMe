"""Fyers API v3 adapter (httpx).

The user supplies the app id (``app_id``, for example ``XXXXXXX-100``) and an
access token from their own Fyers app. The token is issued after Fyers' login
flow and expires daily, so an expired token is reported as an error.

Symbols are Fyers symbols, for example ``NSE:SBIN-EQ``. The same symbol is
returned for every position and order.

Fyers answers with ``s: "ok"`` on success. Any other ``s`` value, or an HTTP
error, is a :class:`BrokerError` carrying the vendor message.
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
from .rest_base import RestBroker, as_float, check_prices, filter_status, position_from

DEFAULT_BASE_URL = "https://api-t1.fyers.in/api/v3"

# Fyers' public symbol masters (no login), one JSON object per segment file, keyed by
# the Fyers symbol (``NSE:SBIN-EQ``). ``minLotSize`` is the lot size for the instrument.
SYMBOL_MASTER_BASE = "https://public.fyers.in/sym_details/"
_MASTER_FILES: dict[str, tuple[str, ...]] = {
    "NSE": ("NSE_CM", "NSE_FO"),
    "BSE": ("BSE_CM", "BSE_FO"),
    "MCX": ("MCX_COM",),
}


def _index_symbol_master(body: bytes) -> dict[str, dict[str, Any]]:
    data = decode_json(body, "fyers")
    if not isinstance(data, dict):
        raise BrokerError("fyers: instrument master has an unexpected layout")
    first = next((row for row in data.values() if isinstance(row, dict)), None)
    if first is not None and "minLotSize" not in first:
        raise BrokerError("fyers: instrument master has an unexpected layout")
    index: dict[str, dict[str, Any]] = {}
    for key, row in data.items():
        if isinstance(row, dict):
            index[str(key)] = {
                "lot_size": as_float(row.get("minLotSize")),
                "trading_symbol": str(row.get("exSymbol") or "").strip() or None,
            }
    return index

# Fyers numeric codes (order status, order type, side).
_STATUS: dict[int, OrderStatus] = {
    1: OrderStatus.CANCELLED,
    2: OrderStatus.FILLED,
    4: OrderStatus.NEW,
    5: OrderStatus.REJECTED,
    6: OrderStatus.ACCEPTED,
    7: OrderStatus.EXPIRED,
}
_TYPE: dict[int, OrderType] = {
    1: OrderType.LIMIT,
    2: OrderType.MARKET,
    3: OrderType.STOP,
    4: OrderType.STOP_LIMIT,
}
_TYPE_CODE: dict[OrderType, int] = {
    OrderType.LIMIT: 1,
    OrderType.MARKET: 2,
    OrderType.STOP: 3,
    OrderType.STOP_LIMIT: 4,
}


def _ok(payload: Any, action: str) -> dict[str, Any]:
    if not isinstance(payload, dict) or payload.get("s") != "ok":
        message = payload.get("message") if isinstance(payload, dict) else None
        raise BrokerError(f"fyers {action}: {message or 'not ok'}")
    return payload


class FyersBroker(RestBroker):
    name = "fyers"
    base_url = DEFAULT_BASE_URL
    required_secrets = ("app_id", "access_token")

    def _headers(self) -> dict[str, str]:
        return {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Authorization": f"{self._secret('app_id')}:{self._secret('access_token')}",
        }

    # ── contract ─────────────────────────────────────────────────────────

    async def account(self) -> dict[str, Any]:
        payload = _ok(await self._request("GET", "/funds"), "funds")
        rows = payload.get("fund_limit") or []

        def amount(title_part: str) -> float | None:
            for row in rows:
                if isinstance(row, dict) and title_part in str(row.get("title") or ""):
                    return as_float(row.get("equityAmount"))
            return None

        return {
            "name": self.name,
            "cash": amount("Available"),
            "equity": amount("Total Balance"),
            "buying_power": amount("Available"),
            "currency": "INR",
        }

    async def instrument_meta(self, symbol: str) -> dict[str, Any]:
        """Lot size for ``EXCHANGE:SYMBOL`` from Fyers' public symbol master for that segment.

        The NSE, BSE and MCX segment files are read in turn until the symbol is found. A
        symbol no file lists, or a row with no lot size, raises ``BrokerError`` so the
        order gate refuses the quantity.
        """
        text = str(symbol or "").strip().upper()
        exchange, sep, _rest = text.partition(":")
        files = _MASTER_FILES.get(exchange)
        if not sep or files is None:
            raise MasterSymbolError("fyers: symbol must be EXCHANGE:SYMBOL on NSE, BSE or MCX, e.g. NSE:SBIN-EQ")
        record: dict[str, Any] | None = None
        for name in files:
            index = await load_master(
                f"fyers:{name}", f"{SYMBOL_MASTER_BASE}{name}_sym_master.json", _index_symbol_master,
                label="fyers", transport=self._transport,
            )
            record = index.get(text)
            if record is not None:
                break
        if record is None:
            raise BrokerError(f"fyers: {text} is not in the instrument master")
        lot = record.get("lot_size")
        if lot is None or lot <= 0:
            raise BrokerError(f"fyers: the instrument master has no lot size for {text}")
        return {
            "symbol": text,
            "tradable": None,
            "fractionable": None,
            "lot_size": lot,
            "min_order_size": None,
            "trading_symbol": record.get("trading_symbol"),
            "source": "fyers public symbol master (minLotSize)",
        }

    async def list_positions(self) -> list[Position]:
        payload = _ok(await self._request("GET", "/positions"), "positions")
        out: list[Position] = []
        for row in payload.get("netPositions") or []:
            size = as_float(row.get("netQty"), 0.0) or 0.0
            if size == 0:
                continue
            out.append(
                position_from(
                    str(row.get("symbol") or ""),
                    size,
                    entry_price=as_float(row.get("avgPrice")),
                    current_price=as_float(row.get("ltp")),
                    unrealized_pnl=as_float(row.get("unrealized_profit")),
                    realized_pnl=as_float(row.get("realized_profit"), 0.0) or 0.0,
                    raw=row,
                )
            )
        return out

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        payload = _ok(await self._request("GET", "/orders"), "orders")
        orders = [self._to_order(row) for row in payload.get("orderBook") or [] if isinstance(row, dict)]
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
        if ":" not in symbol:
            raise BrokerError("fyers: symbol must be EXCHANGE:SYMBOL, e.g. NSE:SBIN-EQ")
        if float(quantity) <= 0 or float(quantity) != int(float(quantity)):
            raise BrokerError("fyers: quantity must be a positive whole number")
        side_enum = self.coerce_side(side)
        type_enum = self.coerce_type(order_type)
        tif = self.coerce_tif(time_in_force)
        body = {
            "symbol": symbol,
            "qty": int(quantity),
            "type": _TYPE_CODE[type_enum],
            "side": 1 if side_enum == OrderSide.BUY else -1,
            "productType": "CNC",
            "limitPrice": float(limit_price or 0),
            "stopPrice": float(stop_price or 0),
            "validity": "IOC" if tif == TimeInForce.IOC else "DAY",
            "disclosedQty": 0,
            "offlineOrder": False,
        }
        payload = _ok(await self._request("POST", "/orders/sync", json=body), "place")
        order_id = str(payload.get("id") or "")
        if not order_id:
            raise BrokerError("fyers: order acknowledgement without an id")
        return Order(
            id=order_id,
            symbol=symbol,
            side=side_enum,
            quantity=float(quantity),
            order_type=type_enum,
            time_in_force=tif,
            limit_price=limit_price,
            stop_price=stop_price,
            status=OrderStatus.ACCEPTED,
            notes=notes,
            raw=payload,
        )

    async def cancel_order(self, order_id: str) -> bool:
        self._require("trade")
        payload = await self._request("DELETE", "/orders/sync", json={"id": order_id})
        return isinstance(payload, dict) and payload.get("s") == "ok"

    def _to_order(self, row: dict[str, Any]) -> Order:
        side_code = int(as_float(row.get("side"), 0.0) or 0)
        type_code = int(as_float(row.get("type"), 2.0) or 2)
        status_code = int(as_float(row.get("status"), 6.0) or 6)
        return Order(
            id=str(row.get("id") or ""),
            symbol=str(row.get("symbol") or ""),
            side=OrderSide.BUY if side_code == 1 else OrderSide.SELL,
            quantity=as_float(row.get("qty"), 0.0) or 0.0,
            order_type=_TYPE.get(type_code, OrderType.MARKET),
            time_in_force=TimeInForce.DAY,
            limit_price=as_float(row.get("limitPrice")) or None,
            stop_price=as_float(row.get("stopPrice")) or None,
            status=_STATUS.get(status_code, OrderStatus.NEW),
            filled_quantity=as_float(row.get("filledQty"), 0.0) or 0.0,
            avg_fill_price=as_float(row.get("tradedPrice")) or None,
            submitted_at=str(row.get("orderDateTime") or ""),
            raw=row,
        )
