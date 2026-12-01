"""Dhan adapter (API v2, httpx).

The user supplies ``client_id`` and an ``access_token`` from their own Dhan
developer account. Both are stored in the credential store.

Symbols are ``EXCHANGE_SEGMENT:SECURITY_ID``, for example ``NSE_EQ:1333``
(Dhan's security master gives the id). The same key is the ``symbol`` of every
position and order this adapter returns.

Dhan's funds endpoint spells the balance field ``availabelBalance``; that is
the vendor's field name and it is read as is.
"""
from __future__ import annotations

import csv
import io
import time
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
from .rest_base import RestBroker, as_float, check_prices, expect_rows, filter_status, position_from, side_of

DEFAULT_BASE_URL = "https://api.dhan.co/v2"

# Dhan's public security master (no login). It gives each instrument's lot size.
SCRIP_MASTER_URL = "https://images.dhan.co/api-data/api-scrip-master.csv"
SCRIP_MASTER_TTL_S = 24 * 3600.0
# Dhan's segment word in a symbol (NSE_EQ, NSE_FNO) -> the master's SEM_SEGMENT letter.
_SEGMENT_LETTER: dict[str, str] = {"EQ": "E", "FNO": "D", "CURRENCY": "C", "COMM": "M"}
_REQUIRED_MASTER_COLUMNS = frozenset({"SEM_EXM_EXCH_ID", "SEM_SEGMENT", "SEM_SMST_SECURITY_ID", "SEM_LOT_UNITS"})
_scrip_cache: dict[str, Any] = {"at": 0.0, "rows": None}


class DhanSymbolError(BrokerError, ValueError):
    """A symbol Dhan cannot address (not EXCHANGE_SEGMENT:SECURITY_ID). A broker error for
    callers that expect one, and a ValueError so the order gate reports it as a bad request."""


def _index_scrip_master(text: str) -> dict[tuple[str, str, str], dict[str, Any]]:
    """Index the master by (exchange, segment letter, security id). The first row wins."""
    # A UTF-8 byte-order mark would rename the first column and fail the layout check.
    reader = csv.DictReader(io.StringIO(text.lstrip("﻿")))
    if not _REQUIRED_MASTER_COLUMNS.issubset(reader.fieldnames or []):
        raise BrokerError("dhan: instrument master has an unexpected layout")
    index: dict[tuple[str, str, str], dict[str, Any]] = {}
    for row in reader:
        exch = (row.get("SEM_EXM_EXCH_ID") or "").strip().upper()
        seg = (row.get("SEM_SEGMENT") or "").strip().upper()
        sid = (row.get("SEM_SMST_SECURITY_ID") or "").strip()
        if not (exch and seg and sid):
            continue
        key = (exch, seg, sid)
        if key not in index:
            index[key] = {
                "lot_size": as_float(row.get("SEM_LOT_UNITS")),
                "trading_symbol": (row.get("SEM_TRADING_SYMBOL") or "").strip() or None,
            }
    return index


async def _scrip_master(transport: Any | None = None) -> dict[tuple[str, str, str], dict[str, Any]]:
    """The indexed public security master, cached in memory for a day. Network errors raise
    ``BrokerError`` so the order gate refuses instead of passing an unchecked quantity."""
    import httpx

    now = time.monotonic()
    cached = _scrip_cache.get("rows")
    if cached is not None and now - float(_scrip_cache.get("at") or 0.0) < SCRIP_MASTER_TTL_S:
        return cached
    kwargs: dict[str, Any] = {"timeout": 30.0}
    if transport is not None:
        kwargs["transport"] = transport
    try:
        async with httpx.AsyncClient(**kwargs) as client:
            res = await client.get(SCRIP_MASTER_URL)
    except httpx.TransportError as exc:
        raise BrokerError(f"dhan: instrument master unreachable ({type(exc).__name__})") from exc
    if res.status_code != 200:
        raise BrokerError(f"dhan: instrument master returned HTTP {res.status_code}")
    rows = _index_scrip_master(res.text)
    _scrip_cache.update(at=now, rows=rows)
    return rows

_STATUS: dict[str, OrderStatus] = {
    "TRANSIT": OrderStatus.NEW,
    "PENDING": OrderStatus.ACCEPTED,
    "PART_TRADED": OrderStatus.PARTIALLY_FILLED,
    "TRADED": OrderStatus.FILLED,
    "REJECTED": OrderStatus.REJECTED,
    "CANCELLED": OrderStatus.CANCELLED,
    "EXPIRED": OrderStatus.EXPIRED,
}

_TYPE: dict[str, OrderType] = {
    "MARKET": OrderType.MARKET,
    "LIMIT": OrderType.LIMIT,
    "STOP_LOSS": OrderType.STOP_LIMIT,
    "STOP_LOSS_MARKET": OrderType.STOP,
}


class DhanBroker(RestBroker):
    name = "dhan"
    base_url = DEFAULT_BASE_URL
    required_secrets = ("client_id", "access_token")

    def _headers(self) -> dict[str, str]:
        return {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "access-token": self._secret("access_token"),
            "client-id": self._secret("client_id"),
        }

    # ── contract ─────────────────────────────────────────────────────────

    async def account(self) -> dict[str, Any]:
        data = await self._request("GET", "/fundlimit")
        if not isinstance(data, dict):
            raise BrokerError("dhan: unexpected funds payload")
        available = as_float(data.get("availabelBalance"))
        return {
            "name": self.name,
            "cash": available,
            "equity": None,  # Dhan does not return total equity on this endpoint
            "buying_power": available,
            "withdrawable": as_float(data.get("withdrawableBalance")),
            "currency": "INR",
        }

    async def instrument_meta(self, symbol: str) -> dict[str, Any]:
        """Lot size for ``EXCHANGE_SEGMENT:SECURITY_ID`` from Dhan's public security master.

        An instrument the master does not list, or a row with no lot size, raises
        ``BrokerError``: the order gate then refuses the quantity (it is never passed
        as checked).
        """
        if ":" not in symbol:
            raise DhanSymbolError("dhan: symbol must be EXCHANGE_SEGMENT:SECURITY_ID, e.g. NSE_EQ:1333")
        head, security_id = symbol.split(":", 1)
        exch, _, segment = head.partition("_")
        letter = _SEGMENT_LETTER.get(segment.strip().upper())
        if not exch or letter is None:
            raise DhanSymbolError(f"dhan: unknown exchange segment '{head}'")
        rows = await _scrip_master(self._transport)
        record = rows.get((exch.strip().upper(), letter, security_id.strip()))
        if record is None:
            raise BrokerError(f"dhan: {symbol} is not in the instrument master")
        lot = record.get("lot_size")
        if lot is None or lot <= 0:
            raise BrokerError(f"dhan: the instrument master has no lot size for {symbol}")
        return {
            "symbol": symbol,
            "tradable": None,
            "fractionable": None,
            "lot_size": lot,
            "min_order_size": None,
            "trading_symbol": record.get("trading_symbol"),
            "source": "dhan public security master (SEM_LOT_UNITS)",
        }

    async def list_positions(self) -> list[Position]:
        rows = await self._request("GET", "/positions")
        out: list[Position] = []
        for row in expect_rows(rows, "dhan positions"):
            if str(row.get("positionType") or "").upper() == "CLOSED":
                continue
            size = as_float(row.get("netQty"), 0.0) or 0.0
            if size == 0:
                continue
            key = f"{row.get('exchangeSegment') or ''}:{row.get('securityId') or ''}"
            out.append(
                position_from(
                    key,
                    size,
                    entry_price=as_float(row.get("costPrice")),
                    current_price=as_float(row.get("ltp")),
                    unrealized_pnl=as_float(row.get("unrealizedProfit")),
                    realized_pnl=as_float(row.get("realizedProfit"), 0.0) or 0.0,
                    raw=row,
                )
            )
        return out

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        rows = await self._request("GET", "/orders")
        orders = [self._to_order(row) for row in expect_rows(rows, "dhan orders")]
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
            raise BrokerError("dhan: symbol must be EXCHANGE_SEGMENT:SECURITY_ID, e.g. NSE_EQ:1333")
        segment, security_id = symbol.split(":", 1)
        if float(quantity) <= 0 or float(quantity) != int(float(quantity)):
            raise BrokerError("dhan: quantity must be a positive whole number")
        side_enum = self.coerce_side(side)
        type_enum = self.coerce_type(order_type)
        tif = self.coerce_tif(time_in_force)
        dhan_type = {
            OrderType.MARKET: "MARKET",
            OrderType.LIMIT: "LIMIT",
            OrderType.STOP: "STOP_LOSS_MARKET",
            OrderType.STOP_LIMIT: "STOP_LOSS",
        }[type_enum]
        body = {
            "dhanClientId": self._secret("client_id"),
            "transactionType": side_enum.value.upper(),
            "exchangeSegment": segment,
            "productType": "CNC",
            "orderType": dhan_type,
            "validity": "IOC" if tif == TimeInForce.IOC else "DAY",
            "securityId": security_id,
            "quantity": int(quantity),
            "price": float(limit_price or 0),
            "triggerPrice": float(stop_price or 0),
            "disclosedQuantity": 0,
            "afterMarketOrder": False,
        }
        data = await self._request("POST", "/orders", json=body)
        order_id = str((data or {}).get("orderId") or "") if isinstance(data, dict) else ""
        if not order_id:
            raise BrokerError("dhan: order acknowledgement without an orderId")
        return Order(
            id=order_id,
            symbol=symbol,
            side=side_enum,
            quantity=float(quantity),
            order_type=type_enum,
            time_in_force=tif,
            limit_price=limit_price,
            stop_price=stop_price,
            status=_STATUS.get(str(data.get("orderStatus") or "").upper(), OrderStatus.NEW),
            notes=notes,
            raw=data,
        )

    async def cancel_order(self, order_id: str) -> bool:
        self._require("trade")
        data = await self._request("DELETE", f"/orders/{order_id}")
        return isinstance(data, dict) and str(data.get("orderStatus") or "").upper() in {"CANCELLED", "TRANSIT", "PENDING"}

    def _to_order(self, row: dict[str, Any]) -> Order:
        status = _STATUS.get(str(row.get("orderStatus") or "").upper(), OrderStatus.NEW)
        return Order(
            id=str(row.get("orderId") or ""),
            symbol=f"{row.get('exchangeSegment') or ''}:{row.get('securityId') or ''}",
            side=side_of(row.get("transactionType")),
            quantity=as_float(row.get("quantity"), 0.0) or 0.0,
            order_type=_TYPE.get(str(row.get("orderType") or "").upper(), OrderType.MARKET),
            time_in_force=TimeInForce.DAY,
            limit_price=as_float(row.get("price")) or None,
            stop_price=as_float(row.get("triggerPrice")) or None,
            status=status,
            filled_quantity=as_float(row.get("filledQty"), 0.0) or 0.0,
            avg_fill_price=as_float(row.get("averageTradedPrice")) or None,
            submitted_at=str(row.get("createTime") or ""),
            raw=row,
        )
