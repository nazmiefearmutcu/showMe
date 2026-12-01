"""Groww adapter over the Groww Trade API (httpx).

The user supplies the API key and API secret from their own Groww developer
account. The adapter performs Groww's checksum exchange once per session: it
posts ``key_type=approval`` with ``checksum = SHA-256(api_secret + timestamp)``
to ``/v1/token/api/access`` and keeps the returned access token in memory. No
browser or OTP step is involved. A session that Groww rejects (HTTP 401, or a
non-success status) drops the cached token, so the next call exchanges again.

Symbols are ``EXCHANGE:TRADINGSYMBOL``, for example ``NSE:RELIANCE``. Groww takes
the trading symbol directly, so no instrument master is needed. Cash segment only.
Replies carry ``status`` ("SUCCESS" or not) and the data under ``payload``.
"""
from __future__ import annotations

import hashlib
import uuid
from datetime import datetime, timezone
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

DEFAULT_BASE_URL = "https://api.groww.in"
SEGMENT = "CASH"
PRODUCT = "CNC"
EXCHANGES = frozenset({"NSE", "BSE"})

_STATUS: dict[str, OrderStatus] = {
    "NEW": OrderStatus.NEW,
    "OPEN": OrderStatus.ACCEPTED,
    "TRIGGER_PENDING": OrderStatus.ACCEPTED,
    "MODIFICATION_REQUESTED": OrderStatus.ACCEPTED,
    "CANCELLATION_REQUESTED": OrderStatus.ACCEPTED,
    "COMPLETED": OrderStatus.FILLED,
    "EXECUTED": OrderStatus.FILLED,
    "CANCELLED": OrderStatus.CANCELLED,
    "REJECTED": OrderStatus.REJECTED,
    "FAILED": OrderStatus.REJECTED,
    "EXPIRED": OrderStatus.EXPIRED,
}

_TYPE_IN: dict[str, OrderType] = {
    "MARKET": OrderType.MARKET,
    "LIMIT": OrderType.LIMIT,
    "STOP_LOSS_MARKET": OrderType.STOP,
    "STOP_LOSS_LIMIT": OrderType.STOP_LIMIT,
}
_TYPE_OUT: dict[OrderType, str] = {
    OrderType.MARKET: "MARKET",
    OrderType.LIMIT: "LIMIT",
    OrderType.STOP: "STOP_LOSS_MARKET",
    OrderType.STOP_LIMIT: "STOP_LOSS_LIMIT",
}


def checksum_for(api_secret: str, timestamp: str) -> str:
    """Groww's approval checksum: hex SHA-256 of secret followed by timestamp."""
    return hashlib.sha256((api_secret + timestamp).encode("utf-8")).hexdigest()


def _payload(reply: Any, action: str) -> dict[str, Any]:
    if not isinstance(reply, dict):
        raise BrokerError(f"groww {action}: unexpected payload")
    if str(reply.get("status") or "").upper() != "SUCCESS":
        message = reply.get("message") or reply.get("error") or "request failed"
        raise BrokerError(f"groww {action}: {message}")
    data = reply.get("payload")
    return data if isinstance(data, dict) else {}


def _split_symbol(symbol: str) -> tuple[str, str]:
    text = str(symbol or "").strip()
    if ":" not in text:
        raise BrokerError("groww: symbol must be EXCHANGE:TRADINGSYMBOL, for example NSE:RELIANCE")
    exchange, trading = (part.strip().upper() for part in text.split(":", 1))
    if exchange not in EXCHANGES:
        raise BrokerError(f"groww: unsupported exchange '{exchange}'")
    if not trading:
        raise BrokerError("groww: the trading symbol is empty")
    return exchange, trading


class GrowwBroker(RestBroker):
    name = "groww"
    base_url = DEFAULT_BASE_URL
    required_secrets = ("api_key", "api_secret")

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self._token: str | None = None

    def _headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json", "X-API-VERSION": "1.0"}
        if self._token:
            headers["Authorization"] = f"Bearer {self._token}"
        return headers

    # ── session ──────────────────────────────────────────────────────────

    async def _session(self) -> str:
        if self._token:
            return self._token
        timestamp = str(int(datetime.now(tz=timezone.utc).timestamp()))
        body = {
            "key_type": "approval",
            "checksum": checksum_for(self._secret("api_secret"), timestamp),
            "timestamp": timestamp,
        }
        reply = await self._request(
            "POST", "/v1/token/api/access", json=body,
            headers={"Authorization": f"Bearer {self._secret('api_key')}"},
        )
        data = _payload(reply, "token")
        token = str(data.get("token") or (reply.get("token") if isinstance(reply, dict) else "") or "")
        if not token:
            raise BrokerError("groww token: the reply carried no access token")
        self._token = token
        return token

    async def _get(self, path: str, action: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        await self._session()
        try:
            return _payload(await self._request("GET", path, params=params), action)
        except BrokerError:
            self._token = None  # a rejected session is exchanged again on the next call
            raise

    async def _post(self, path: str, body: dict[str, Any], action: str) -> dict[str, Any]:
        await self._session()
        try:
            return _payload(await self._request("POST", path, json=body), action)
        except BrokerError:
            self._token = None
            raise

    # ── contract ─────────────────────────────────────────────────────────

    async def account(self) -> dict[str, Any]:
        data = await self._get("/v1/margins/detail/user", "funds")
        equity = data.get("equity_margin_details") or {}
        clear_cash = as_float(equity.get("clear_cash"))
        if clear_cash is None:
            raise BrokerError("groww funds: clear_cash missing from equity_margin_details")
        collateral = as_float(equity.get("collateral_available"), 0.0) or 0.0
        return {
            "name": self.name,
            "cash": clear_cash,
            "equity": clear_cash + collateral,
            "buying_power": clear_cash,
            "currency": "INR",
        }

    async def list_positions(self) -> list[Position]:
        data = await self._get("/v1/positions/user", "positions", {"segment": SEGMENT})
        out: list[Position] = []
        for row in data.get("positions") or []:
            if not isinstance(row, dict):
                continue
            quantity = as_float(row.get("quantity"), 0.0) or 0.0
            if quantity == 0:
                continue
            exchange = str(row.get("exchange") or "")
            out.append(
                position_from(
                    f"{exchange}:{row.get('trading_symbol') or ''}",
                    quantity,
                    entry_price=as_float(row.get("net_price")),
                    realized_pnl=as_float(row.get("realised_pnl"), 0.0) or 0.0,
                    raw=row,
                )
            )
        return out

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        data = await self._get(
            "/v1/order/list", "orders", {"segment": SEGMENT, "page": 0, "page_size": min(max(int(limit), 1), 50)},
        )
        orders = [self._to_order(row) for row in data.get("order_list") or [] if isinstance(row, dict)]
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
        exchange, trading = _split_symbol(symbol)
        if float(quantity) <= 0 or float(quantity) != int(float(quantity)):
            raise BrokerError("groww: quantity must be a positive whole number")
        side_enum = self.coerce_side(side)
        type_enum = self.coerce_type(order_type)
        tif = self.coerce_tif(time_in_force)
        if tif not in (TimeInForce.DAY,):
            raise NotSupported("groww: only DAY validity is mapped by this adapter")
        body: dict[str, Any] = {
            "trading_symbol": trading,
            "quantity": int(quantity),
            "validity": "DAY",
            "exchange": exchange,
            "segment": SEGMENT,
            "product": PRODUCT,
            "order_type": _TYPE_OUT[type_enum],
            "transaction_type": "BUY" if side_enum == OrderSide.BUY else "SELL",
            "order_reference_id": f"showme{uuid.uuid4().hex[:12]}",
        }
        if limit_price:
            body["price"] = float(limit_price)
        if stop_price:
            body["trigger_price"] = float(stop_price)
        data = await self._post("/v1/order/create", body, "place")
        order_id = str(data.get("groww_order_id") or "")
        if not order_id:
            raise BrokerError("groww place: acknowledgement without groww_order_id")
        return Order(
            id=order_id,
            symbol=f"{exchange}:{trading}",
            side=side_enum,
            quantity=float(quantity),
            order_type=type_enum,
            time_in_force=tif,
            limit_price=limit_price,
            stop_price=stop_price,
            status=OrderStatus.NEW,
            notes=notes,
            raw=data,
        )

    async def cancel_order(self, order_id: str) -> bool:
        self._require("trade")
        await self._post("/v1/order/cancel", {"groww_order_id": str(order_id), "segment": SEGMENT}, "cancel")
        return True

    def _to_order(self, row: dict[str, Any]) -> Order:
        exchange = str(row.get("exchange") or "")
        return Order(
            id=str(row.get("groww_order_id") or ""),
            symbol=f"{exchange}:{row.get('trading_symbol') or ''}",
            side=OrderSide.SELL if str(row.get("transaction_type") or "").upper() == "SELL" else OrderSide.BUY,
            quantity=as_float(row.get("quantity"), 0.0) or 0.0,
            order_type=_TYPE_IN.get(str(row.get("order_type") or "").upper(), OrderType.MARKET),
            time_in_force=TimeInForce.DAY,
            limit_price=as_float(row.get("price")) or None,
            stop_price=as_float(row.get("trigger_price")) or None,
            status=_STATUS.get(str(row.get("order_status") or "").upper(), OrderStatus.NEW),
            filled_quantity=as_float(row.get("filled_quantity"), 0.0) or 0.0,
            avg_fill_price=as_float(row.get("average_fill_price")) or None,
            submitted_at=str(row.get("created_at") or ""),
            raw=row,
        )
