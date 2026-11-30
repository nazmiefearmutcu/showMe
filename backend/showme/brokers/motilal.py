"""Motilal Oswal (MOSL Open API) adapter over httpx.

The user runs Motilal's own login and pastes the resulting ``access_token`` (the
AuthToken) into the credential, with their API key, API secret and client code
(``user_id``). The password, date of birth and TOTP never reach this adapter.

Every authenticated call sends the token as both ``Authorization`` and
``accesstoken``, the duplicate Motilal's documentation asks for, plus the ApiKey,
ApiSecretKey and vendorinfo headers. Replies carry ``status`` ("SUCCESS" or not)
and ``message``; a non-success status is a :class:`BrokerError`.

Symbols are ``EXCHANGE:SYMBOLTOKEN``, for example ``NSE:500325``. Quantity is
sent as ``quantityinlot``, so for cash equities it is the share count (lot size 1).

Funds come from the margin report. Its row codes (102 available, 220 collateral,
300 utilised) are the codes the reference implementation reads; they are not
confirmed against Motilal's current documentation, which is why the account
reply names its source row and a missing row is reported, not zeroed.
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

DEFAULT_BASE_URL = "https://openapi.motilaloswal.com/rest"
PRODUCT = "DELIVERY"
AVAILABLE_MARGIN_ROW = 102

_STATUS: dict[str, OrderStatus] = {
    "traded": OrderStatus.FILLED,
    "confirmed": OrderStatus.ACCEPTED,
    "open": OrderStatus.ACCEPTED,
    "pending": OrderStatus.NEW,
    "partially traded": OrderStatus.PARTIALLY_FILLED,
    "cancelled": OrderStatus.CANCELLED,
    "canceled": OrderStatus.CANCELLED,
    "rejected": OrderStatus.REJECTED,
}

_TYPE_IN: dict[str, OrderType] = {"MARKET": OrderType.MARKET, "LIMIT": OrderType.LIMIT}


def _ok(payload: Any, action: str) -> Any:
    if not isinstance(payload, dict):
        raise BrokerError(f"motilal {action}: unexpected payload")
    if str(payload.get("status") or "").upper() != "SUCCESS":
        raise BrokerError(f"motilal {action}: {payload.get('message') or 'request failed'}")
    return payload.get("data")


def _split_symbol(symbol: str) -> tuple[str, str]:
    text = str(symbol or "").strip()
    if ":" not in text:
        raise BrokerError("motilal: symbol must be EXCHANGE:SYMBOLTOKEN, for example NSE:500325")
    exchange, token = (part.strip() for part in text.split(":", 1))
    if not token.isdigit():
        raise NotSupported("motilal: the symbol must carry the numeric scrip token")
    return exchange.upper(), token


class MotilalBroker(RestBroker):
    name = "motilal"
    base_url = DEFAULT_BASE_URL
    required_secrets = ("api_key", "api_secret", "access_token", "user_id")

    def _headers(self) -> dict[str, str]:
        token = self._secrets.get("access_token", "")
        return {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Authorization": token,
            "accesstoken": token,
            "ApiKey": self._secrets.get("api_key", ""),
            "ApiSecretKey": self._secrets.get("api_secret", ""),
            "vendorinfo": self._secrets.get("user_id", ""),
            "User-Agent": "MOSL/V.1.1.0",
            "SourceId": "WEB",
            "ClientLocalIp": "127.0.0.1",
            "ClientPublicIp": "127.0.0.1",
            "MacAddress": "00:00:00:00:00:00",
            "osname": "Windows 10",
            "osversion": "10.0",
        }

    async def account(self) -> dict[str, Any]:
        rows = _ok(await self._request("POST", "/report/v3/getreportmargindetail", json={}), "funds") or []
        amounts = {
            int(row["srno"]): as_float(row.get("amount"))
            for row in rows
            if isinstance(row, dict) and str(row.get("srno") or "").isdigit()
        }
        available = amounts.get(AVAILABLE_MARGIN_ROW)
        if available is None:
            raise BrokerError(
                f"motilal funds: margin row {AVAILABLE_MARGIN_ROW} (available margin) is missing from the reply"
            )
        used = amounts.get(300)
        return {
            "name": self.name,
            "cash": available,
            "equity": available + (used or 0.0),
            "buying_power": available,
            "currency": "INR",
        }

    async def list_positions(self) -> list[Position]:
        rows = _ok(await self._request("POST", "/book/v4/getposition", json={}), "positions") or []
        out: list[Position] = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            buy = as_float(row.get("buyquantity"), 0.0) or 0.0
            sell = as_float(row.get("sellquantity"), 0.0) or 0.0
            net = buy - sell
            if net == 0:
                continue
            entry = as_float(row.get("averageprice"))
            if entry is None:
                entry = as_float(row.get("buyavgprice")) if buy > 0 else as_float(row.get("sellavgprice"))
            out.append(
                position_from(
                    f"{row.get('exchange') or ''}:{row.get('symbol') or ''}",
                    net,
                    entry_price=entry,
                    current_price=as_float(row.get("ltp")),
                    unrealized_pnl=as_float(row.get("marktomarket")),
                    realized_pnl=as_float(row.get("bookedprofitloss"), 0.0) or 0.0,
                    raw=row,
                )
            )
        return out

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        rows = _ok(await self._request("POST", "/book/v5/getorderbook", json={}), "orders") or []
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
        exchange, token = _split_symbol(symbol)
        if float(quantity) <= 0 or float(quantity) != int(float(quantity)):
            raise BrokerError("motilal: quantity must be a positive whole number of shares")
        if stop_price:
            raise NotSupported("motilal: stop orders are not mapped by this adapter yet")
        side_enum = self.coerce_side(side)
        type_enum = self.coerce_type(order_type)
        if type_enum not in (OrderType.MARKET, OrderType.LIMIT):
            raise NotSupported("motilal: only market and limit orders are mapped by this adapter")
        tif = self.coerce_tif(time_in_force)
        body = {
            "exchange": exchange,
            "buyorsell": "BUY" if side_enum == OrderSide.BUY else "SELL",
            "ordertype": type_enum.value.upper(),
            "producttype": PRODUCT,
            "orderduration": "IOC" if tif == TimeInForce.IOC else "DAY",
            "price": float(limit_price or 0),
            "triggerprice": 0,
            "quantityinlot": int(quantity),
            "disclosedquantity": 0,
            "amoorder": "N",
            "algoid": "",
            "goodtilldate": "",
            "tag": (notes or "showme")[:10],
            "participantcode": "",
            "symboltoken": int(token),
            "clientcode": self._secrets["user_id"],
        }
        data = _ok(await self._request("POST", "/trans/v2/placeorder", json=body), "place")
        order_id = str((data or {}).get("uniqueorderid") or "") if isinstance(data, dict) else ""
        if not order_id:
            raise BrokerError("motilal place: acknowledgement without uniqueorderid")
        return Order(
            id=order_id,
            symbol=f"{exchange}:{token}",
            side=side_enum,
            quantity=float(quantity),
            order_type=type_enum,
            time_in_force=tif,
            limit_price=limit_price,
            status=OrderStatus.NEW,
            notes=notes,
            raw=data if isinstance(data, dict) else {},
        )

    async def cancel_order(self, order_id: str) -> bool:
        self._require("trade")
        body = {"uniqueorderid": str(order_id), "clientcode": self._secrets["user_id"]}
        _ok(await self._request("POST", "/trans/v2/cancelorder", json=body), "cancel")
        return True

    def _to_order(self, row: dict[str, Any]) -> Order:
        exchange = str(row.get("exchange") or "")
        quantity = as_float(row.get("orderqty"), 0.0) or 0.0
        return Order(
            id=str(row.get("uniqueorderid") or ""),
            symbol=f"{exchange}:{row.get('symbol') or ''}",
            side=OrderSide.SELL if str(row.get("buyorsell") or "").upper() == "SELL" else OrderSide.BUY,
            quantity=quantity,
            order_type=_TYPE_IN.get(str(row.get("ordertype") or "").upper(), OrderType.MARKET),
            time_in_force=TimeInForce.DAY,
            limit_price=as_float(row.get("price")) or None,
            stop_price=as_float(row.get("triggerprice")) or None,
            status=_STATUS.get(str(row.get("orderstatus") or "").lower(), OrderStatus.NEW),
            filled_quantity=as_float(row.get("qtytradedtoday"), 0.0) or 0.0,
            avg_fill_price=as_float(row.get("averageprice")) or None,
            submitted_at=str(row.get("lastmodifiedtime") or ""),
            raw=row,
        )
