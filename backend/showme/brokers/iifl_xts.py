"""IIFL Securities (XTS Interactive API) adapter over httpx.

XTS authenticates with the app key and secret key of the user's own XTS app. The
adapter exchanges them for an interactive session token with one call to
``/user/session`` (no OTP, no browser step) and keeps that token in memory for the
life of the adapter. A dead session (``e-session-*``) drops the cached token, so the
next call logs in again; a failed login is a :class:`BrokerError`.

Symbols are ``SEGMENT:EXCHANGEINSTRUMENTID``, for example ``NSECM:2885``, or
``NSE:2885`` (mapped to NSECM). XTS identifies instruments by number, and the
instrument master file is not loaded here, so a symbol that is not numeric is
refused. Every reply carries ``type`` ("success" or "error") and ``description``.
"""
from __future__ import annotations

from typing import Any

from .base import (
    BrokerError,
    NotSupported,
    Order,
    OrderSide,
    OrderStatus,
    OrderType,
    Position,
    TimeInForce,
)
from .rest_base import RestBroker, as_float, check_prices, filter_status, position_from

DEFAULT_BASE_URL = "https://ttblaze.iifl.com/interactive"
PRODUCT = "CNC"  # delivery; intraday product is not exposed by this adapter yet

_SEGMENT: dict[str, str] = {"NSE": "NSECM", "BSE": "BSECM", "NFO": "NSEFO", "BFO": "BSEFO"}
_SEGMENTS = frozenset(_SEGMENT.values())

_STATUS: dict[str, OrderStatus] = {
    "filled": OrderStatus.FILLED,
    "partiallyfilled": OrderStatus.PARTIALLY_FILLED,
    "new": OrderStatus.NEW,
    "pendingnew": OrderStatus.NEW,
    "open": OrderStatus.ACCEPTED,
    "accepted": OrderStatus.ACCEPTED,
    "cancelled": OrderStatus.CANCELLED,
    "canceled": OrderStatus.CANCELLED,
    "rejected": OrderStatus.REJECTED,
    "expired": OrderStatus.EXPIRED,
}

_TYPE_IN: dict[str, OrderType] = {
    "market": OrderType.MARKET,
    "limit": OrderType.LIMIT,
    "stopmarket": OrderType.STOP,
    "stoplimit": OrderType.STOP_LIMIT,
}
_TYPE_OUT: dict[OrderType, str] = {
    OrderType.MARKET: "MARKET",
    OrderType.LIMIT: "LIMIT",
    OrderType.STOP: "STOPMARKET",
    OrderType.STOP_LIMIT: "STOPLIMIT",
}


def _segment(exchange: str) -> str:
    text = exchange.upper()
    if text in _SEGMENTS:
        return text
    if text in _SEGMENT:
        return _SEGMENT[text]
    raise BrokerError(f"iifl: unsupported exchange segment '{exchange}'")


def _split_symbol(symbol: str) -> tuple[str, int]:
    text = str(symbol or "").strip()
    if ":" not in text:
        raise BrokerError("iifl: symbol must be SEGMENT:INSTRUMENTID, for example NSECM:2885")
    segment_text, token = (part.strip() for part in text.split(":", 1))
    if not token.isdigit():
        raise NotSupported(
            "iifl: the symbol must carry the numeric XTS instrument id; the instrument master is not loaded"
        )
    return _segment(segment_text), int(token)


class IIFLXTSBroker(RestBroker):
    name = "iifl"
    base_url = DEFAULT_BASE_URL
    required_secrets = ("api_key", "api_secret")

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self._token: str | None = None

    def _headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json", "Content-Type": "application/json"}
        if self._token:
            headers["authorization"] = self._token
        return headers

    # ── session ──────────────────────────────────────────────────────────

    async def _session(self) -> str:
        if self._token:
            return self._token
        payload = await self._request(
            "POST",
            "/user/session",
            json={
                "appKey": self._secret("api_key"),
                "secretKey": self._secret("api_secret"),
                "source": "WEBAPI",
            },
        )
        if not isinstance(payload, dict) or payload.get("type") != "success":
            description = payload.get("description") if isinstance(payload, dict) else None
            raise BrokerError(f"iifl login: {description or 'no session returned'}")
        token = str((payload.get("result") or {}).get("token") or "")
        if not token:
            raise BrokerError("iifl login: the reply carried no token")
        self._token = token
        return token

    async def _call(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json: Any | None = None,
        action: str,
    ) -> dict[str, Any]:
        token = await self._session()
        payload = await self._request(
            method, path, params=params, json=json, headers={"authorization": token},
        )
        if not isinstance(payload, dict):
            raise BrokerError(f"iifl {action}: unexpected payload")
        if payload.get("type") != "success":
            description = str(payload.get("description") or "request failed")
            code = str(payload.get("code") or "")
            if code.startswith("e-session"):
                self._token = None  # the session died; the next call logs in again
            raise BrokerError(f"iifl {action}: {description}")
        return payload

    # ── contract ─────────────────────────────────────────────────────────

    async def account(self) -> dict[str, Any]:
        payload = await self._call("GET", "/user/balance", action="balance")
        balances = (payload.get("result") or {}).get("BalanceList") or []
        if not balances:
            raise BrokerError("iifl balance: BalanceList missing from the reply")
        limits = ((balances[0].get("limitObject") or {}).get("RMSSubLimits")) or {}
        available = as_float(limits.get("netMarginAvailable"))
        used = as_float(limits.get("marginUtilized"))
        if available is None:
            raise BrokerError("iifl balance: netMarginAvailable missing from the reply")
        return {
            "name": self.name,
            "cash": available,
            "equity": available + (used or 0.0),
            "buying_power": available,
            "currency": "INR",
        }

    async def list_positions(self) -> list[Position]:
        payload = await self._call(
            "GET", "/portfolio/positions", params={"dayOrNet": "NET"}, action="positions",
        )
        rows = (payload.get("result") or {}).get("positionList") or []
        out: list[Position] = []
        for row in rows:
            quantity = as_float(row.get("Quantity"), 0.0) or 0.0
            if quantity == 0:
                continue
            segment = str(row.get("ExchangeSegment") or "")
            out.append(
                position_from(
                    f"{segment}:{row.get('TradingSymbol') or ''}",
                    quantity,
                    entry_price=as_float(row.get("AveragePrice")),
                    current_price=as_float(row.get("LastPrice")),
                    unrealized_pnl=as_float(row.get("UnrealizedMTM")),
                    raw=row,
                )
            )
        return out

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        payload = await self._call("GET", "/orders", action="orders")
        rows = payload.get("result") or []
        orders = [self._to_order(row) for row in rows if isinstance(row, dict)]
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
        segment, instrument_id = _split_symbol(symbol)
        if float(quantity) <= 0 or float(quantity) != int(float(quantity)):
            raise BrokerError("iifl: quantity must be a positive whole number")
        side_enum = self.coerce_side(side)
        type_enum = self.coerce_type(order_type)
        tif = self.coerce_tif(time_in_force)
        body = {
            "exchangeSegment": segment,
            "exchangeInstrumentID": instrument_id,
            "productType": PRODUCT,
            "orderType": _TYPE_OUT[type_enum],
            "orderSide": "BUY" if side_enum == OrderSide.BUY else "SELL",
            "timeInForce": "IOC" if tif == TimeInForce.IOC else "DAY",
            "disclosedQuantity": 0,
            "orderQuantity": int(quantity),
            "limitPrice": float(limit_price or 0),
            "stopPrice": float(stop_price or 0),
            "orderUniqueIdentifier": (notes or "showme")[:40],
        }
        payload = await self._call("POST", "/orders", json=body, action="place")
        order_id = str((payload.get("result") or {}).get("AppOrderID") or "")
        if not order_id:
            raise BrokerError("iifl place: acknowledgement without AppOrderID")
        return Order(
            id=order_id,
            symbol=f"{segment}:{instrument_id}",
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
        await self._call(
            "DELETE", "/orders", params={"appOrderID": str(order_id)}, action="cancel",
        )
        return True

    def _to_order(self, row: dict[str, Any]) -> Order:
        quantity = as_float(row.get("OrderQuantity"), 0.0) or 0.0
        leaves = as_float(row.get("LeavesQuantity"), 0.0) or 0.0
        segment = str(row.get("ExchangeSegment") or "")
        return Order(
            id=str(row.get("AppOrderID") or ""),
            symbol=f"{segment}:{row.get('TradingSymbol') or ''}",
            side=OrderSide.SELL if str(row.get("OrderSide") or "").upper() == "SELL" else OrderSide.BUY,
            quantity=quantity,
            order_type=_TYPE_IN.get(str(row.get("OrderType") or "").lower(), OrderType.MARKET),
            time_in_force=TimeInForce.DAY,
            limit_price=as_float(row.get("LimitPrice")) or None,
            stop_price=as_float(row.get("StopPrice")) or None,
            status=_STATUS.get(str(row.get("OrderStatus") or "").lower(), OrderStatus.NEW),
            filled_quantity=max(0.0, quantity - leaves),
            submitted_at=str(row.get("OrderGeneratedDateTime") or ""),
            raw=row,
        )
