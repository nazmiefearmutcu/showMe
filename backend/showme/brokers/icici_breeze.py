"""ICICI Direct (Breeze Connect API) adapter over httpx.

The user runs ICICI's own login (the login URL carries their API key). That
login returns a session token, which the user pastes into the credential with
their app key (``api_key``) and secret key (``api_secret``). This adapter never
sees the customer's password or OTP.

Every call is signed: ``X-Checksum`` is ``token`` followed by the SHA-256 hex
digest of ``timestamp + body + secret_key``, where the body is the exact bytes
sent. ``_request`` sends ``content`` byte-for-byte so the signed body and the
transmitted body are the same. Breeze answers HTTP 200 with an envelope
``{"Success": ..., "Status": 200, "Error": null}``; a non-null ``Error`` is a
:class:`BrokerError`, never an empty book.

Symbols are ``EXCHANGE:STOCKCODE``, for example ``NSE:ITC``. Orders use the cash
product. Derivative contracts need expiry and strike details, which this adapter
does not take, so they are not placed from here.
"""
from __future__ import annotations

import hashlib
import json
from datetime import datetime, timedelta, timezone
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

DEFAULT_BASE_URL = "https://api.icicidirect.com/breezeapi/api/v1"
LOGIN_URL = "https://api.icicidirect.com/apiuser/login?api_key={api_key}"
ORDER_EXCHANGES = ("NSE", "NFO", "BSE")

_STATUS: dict[str, OrderStatus] = {
    "executed": OrderStatus.FILLED,
    "complete": OrderStatus.FILLED,
    "completed": OrderStatus.FILLED,
    "partially executed": OrderStatus.PARTIALLY_FILLED,
    "partially_executed": OrderStatus.PARTIALLY_FILLED,
    "requested": OrderStatus.NEW,
    "pending": OrderStatus.NEW,
    "ordered": OrderStatus.ACCEPTED,
    "open": OrderStatus.ACCEPTED,
    "rejected": OrderStatus.REJECTED,
    "cancelled": OrderStatus.CANCELLED,
    "canceled": OrderStatus.CANCELLED,
    "expired": OrderStatus.EXPIRED,
}

_TYPE_OUT: dict[OrderType, str] = {
    OrderType.MARKET: "market",
    OrderType.LIMIT: "limit",
    OrderType.STOP: "stoploss",
    OrderType.STOP_LIMIT: "stoploss",
}
_TYPE_IN: dict[str, OrderType] = {
    "market": OrderType.MARKET,
    "limit": OrderType.LIMIT,
    "stoploss": OrderType.STOP,
}


def breeze_timestamp(now: datetime | None = None) -> str:
    """UTC ISO-8601 with the fixed ``.000Z`` millisecond part Breeze expects."""
    moment = (now or datetime.now(tz=timezone.utc)).astimezone(timezone.utc)
    return moment.strftime("%Y-%m-%dT%H:%M:%S") + ".000Z"


def breeze_checksum(timestamp: str, body: bytes, secret_key: str) -> str:
    """SHA-256 hex digest over timestamp + body + secret key."""
    return hashlib.sha256(timestamp.encode("utf-8") + body + secret_key.encode("utf-8")).hexdigest()


def _envelope(payload: Any, action: str) -> Any:
    if not isinstance(payload, dict):
        raise BrokerError(f"icici_breeze {action}: unexpected payload")
    error = payload.get("Error")
    if error:
        raise BrokerError(f"icici_breeze {action}: {error}")
    status = payload.get("Status")
    if status not in (None, 200):
        raise BrokerError(f"icici_breeze {action}: status {status}")
    return payload.get("Success")


def _split_symbol(symbol: str) -> tuple[str, str]:
    text = str(symbol or "").strip()
    if ":" not in text:
        raise BrokerError("icici_breeze: symbol must be EXCHANGE:STOCKCODE, for example NSE:ITC")
    exchange, code = (part.strip() for part in text.split(":", 1))
    if not exchange or not code:
        raise BrokerError("icici_breeze: symbol must be EXCHANGE:STOCKCODE, for example NSE:ITC")
    return exchange.upper(), code.upper()


class ICICIBreezeBroker(RestBroker):
    name = "icici-breeze"
    base_url = DEFAULT_BASE_URL
    required_secrets = ("api_key", "api_secret", "session_token")

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self._exchange_of: dict[str, str] = {}  # order id -> exchange, learnt from this session

    def _headers(self) -> dict[str, str]:
        return {"Accept": "application/json", "Content-Type": "application/json"}

    async def _signed(self, method: str, path: str, payload: dict[str, Any] | None = None) -> Any:
        self._check_required()
        body = json.dumps(payload or {}, separators=(",", ":")).encode("utf-8")
        timestamp = breeze_timestamp()
        headers = {
            "X-Checksum": "token " + breeze_checksum(timestamp, body, self._secret("api_secret")),
            "X-Timestamp": timestamp,
            "X-AppKey": self._secret("api_key"),
            "X-SessionToken": self._secret("session_token"),
        }
        return await self._request(method, path, content=body, headers=headers)

    # ── contract ─────────────────────────────────────────────────────────

    async def account(self) -> dict[str, Any]:
        funds = _envelope(await self._signed("GET", "/funds"), "funds") or {}
        if not isinstance(funds, dict):
            raise BrokerError("icici_breeze funds: unexpected reply")
        total = as_float(funds.get("total_bank_balance"))
        free = as_float(funds.get("unallocated_balance"))
        if total is None and free is None:
            raise BrokerError("icici_breeze funds: no balance fields in the reply")
        return {
            "name": self.name,
            "cash": free,
            "equity": total,
            "buying_power": free,
            "currency": "INR",
        }

    async def list_positions(self) -> list[Position]:
        rows = _envelope(await self._signed("GET", "/portfoliopositions"), "positions") or []
        out: list[Position] = []
        for row in rows:
            quantity = as_float(row.get("quantity"), 0.0) or 0.0
            if quantity == 0:
                continue
            action = str(row.get("action") or "").lower()
            signed = -quantity if action == "sell" else quantity
            exchange = str(row.get("exchange_code") or "").upper()
            code = str(row.get("stock_code") or "").upper()
            out.append(
                position_from(
                    f"{exchange}:{code}",
                    signed,
                    entry_price=as_float(row.get("average_price")),
                    current_price=as_float(row.get("ltp")),
                    unrealized_pnl=as_float(row.get("pnl")),
                    raw=row,
                )
            )
        return out

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        today = datetime.now(tz=timezone.utc).date()
        window = {
            "from_date": f"{(today - timedelta(days=1)).isoformat()}T09:15:00.000Z",
            "to_date": f"{today.isoformat()}T15:30:00.000Z",
        }
        rows: list[dict[str, Any]] = []
        errors: list[BrokerError] = []
        for exchange in ORDER_EXCHANGES:
            try:
                reply = _envelope(
                    await self._signed("GET", "/order", {"exchange_code": exchange, **window}),
                    "orders",
                )
            except BrokerError as exc:
                errors.append(exc)
                continue
            for row in reply or []:
                if isinstance(row, dict):
                    rows.append(row)
                    if row.get("order_id"):
                        self._exchange_of[str(row["order_id"])] = exchange
        if errors and len(errors) == len(ORDER_EXCHANGES):
            raise errors[-1]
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
        check_prices(order_type, limit_price, stop_price)
        exchange, code = _split_symbol(symbol)
        if exchange not in ORDER_EXCHANGES:
            raise NotSupported(f"icici_breeze: exchange {exchange} is not placed by this adapter (cash only)")
        if float(quantity) <= 0 or float(quantity) != int(float(quantity)):
            raise BrokerError("icici_breeze: quantity must be a positive whole number")
        side_enum = self.coerce_side(side)
        type_enum = self.coerce_type(order_type)
        tif = self.coerce_tif(time_in_force)
        payload = {
            "stock_code": code,
            "exchange_code": exchange,
            "product": "cash",
            "action": "buy" if side_enum == OrderSide.BUY else "sell",
            "order_type": _TYPE_OUT[type_enum],
            "quantity": str(int(quantity)),
            "validity": "ioc" if tif == TimeInForce.IOC else "day",
            "disclosed_quantity": "0",
            "price": f"{float(limit_price):.2f}" if limit_price else "",
            "stoploss": f"{float(stop_price):.2f}" if stop_price else "",
            "expiry_date": "",
            "right": "others",
            "strike_price": "0",
            "user_remark": (notes or "showme")[:40],
        }
        reply = _envelope(await self._signed("POST", "/order", payload), "place") or {}
        order_id = str(reply.get("order_id") or "") if isinstance(reply, dict) else ""
        if not order_id:
            raise BrokerError("icici_breeze place: acknowledgement without order_id")
        self._exchange_of[order_id] = exchange
        return Order(
            id=order_id,
            symbol=f"{exchange}:{code}",
            side=side_enum,
            quantity=float(quantity),
            order_type=type_enum,
            time_in_force=tif,
            limit_price=limit_price,
            stop_price=stop_price,
            status=OrderStatus.NEW,
            notes=notes,
            raw=reply if isinstance(reply, dict) else {},
        )

    async def cancel_order(self, order_id: str) -> bool:
        self._require("trade")
        exchange = self._exchange_of.get(str(order_id))
        if exchange is None:
            # Breeze scopes cancels by exchange. Guessing one could cancel nothing
            # or the wrong book, so the order must be seen in this session first.
            raise BrokerError(
                "icici_breeze cancel: the order's exchange is unknown in this session; list orders first"
            )
        reply = await self._signed("DELETE", "/order", {"order_id": str(order_id), "exchange_code": exchange})
        _envelope(reply, "cancel")
        return True

    def _to_order(self, row: dict[str, Any]) -> Order:
        quantity = as_float(row.get("quantity"), 0.0) or 0.0
        pending = as_float(row.get("pending_quantity"), 0.0) or 0.0
        exchange = str(row.get("exchange_code") or "").upper()
        code = str(row.get("stock_code") or "").upper()
        return Order(
            id=str(row.get("order_id") or ""),
            symbol=f"{exchange}:{code}",
            side=OrderSide.SELL if str(row.get("action") or "").lower() == "sell" else OrderSide.BUY,
            quantity=quantity,
            order_type=_TYPE_IN.get(str(row.get("order_type") or "").lower(), OrderType.MARKET),
            time_in_force=TimeInForce.DAY,
            limit_price=as_float(row.get("price")) or None,
            stop_price=as_float(row.get("stoploss")) or None,
            status=_STATUS.get(str(row.get("status") or "").lower(), OrderStatus.NEW),
            filled_quantity=max(0.0, quantity - pending),
            avg_fill_price=as_float(row.get("average_price")) or None,
            submitted_at=str(row.get("order_datetime") or ""),
            raw=row,
        )
