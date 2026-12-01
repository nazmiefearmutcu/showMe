"""Saxo Bank (OpenAPI) adapter over httpx.

The user runs Saxo's own OAuth authorisation-code login in their developer app and
pastes the resulting access token into the credential as ``access_token``. Saxo
access tokens live about twenty minutes, so the pane shows an expired token as an
error with Saxo's message, never as an empty account. ``environment`` selects the
gateway: ``live`` (default) or ``sim``. A SIM token is refused by the live gateway
and the reverse, so the two are never mixed.

The account key is read once from ``/port/v1/clients/me`` unless the user saved
``account_key``. Saxo's order endpoint lists working orders only, so the adapter
serves the ``open`` view and refuses ``closed`` rather than returning an empty
history.

Symbols carry the instrument id: ``DISPLAY:UIC:ASSETTYPE``, for example
``ITC:xnse:211:Stock``. The last two parts are the UIC and asset type, and the
display part is free text. A two-part ``UIC:ASSETTYPE`` is accepted too.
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

GATEWAYS: dict[str, str] = {
    "live": "https://gateway.saxobank.com/openapi",
    "sim": "https://gateway.saxobank.com/sim/openapi",
}

_STATUS: dict[str, OrderStatus] = {
    "working": OrderStatus.ACCEPTED,
    "placed": OrderStatus.ACCEPTED,
    "filled": OrderStatus.FILLED,
    "partiallyfilled": OrderStatus.PARTIALLY_FILLED,
    "cancelled": OrderStatus.CANCELLED,
    "rejected": OrderStatus.REJECTED,
    "expired": OrderStatus.EXPIRED,
}

_TYPE_IN: dict[str, OrderType] = {
    "market": OrderType.MARKET,
    "limit": OrderType.LIMIT,
    "stop": OrderType.STOP,
    "stoplimit": OrderType.STOP_LIMIT,
}
_TYPE_OUT: dict[OrderType, str] = {
    OrderType.MARKET: "Market",
    OrderType.LIMIT: "Limit",
    OrderType.STOP: "Stop",
    OrderType.STOP_LIMIT: "StopLimit",
}


def _split_instrument(symbol: str) -> tuple[int, str]:
    parts = str(symbol or "").strip().rsplit(":", 2)
    if len(parts) == 3:
        uic_text, asset = parts[1], parts[2]
    elif len(parts) == 2:
        uic_text, asset = parts[0], parts[1]
    else:
        raise BrokerError("saxo: symbol must be DISPLAY:UIC:ASSETTYPE, for example ITC:xnse:211:Stock")
    if not uic_text.strip().isdigit() or not asset.strip():
        raise BrokerError("saxo: symbol must end in a numeric UIC and an asset type, for example :211:Stock")
    return int(uic_text.strip()), asset.strip()


class SaxoBroker(RestBroker):
    name = "saxo"
    base_url = GATEWAYS["live"]
    required_secrets = ("access_token",)

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        environment = str(self._secrets.get("environment") or "live").lower()
        if environment not in GATEWAYS:
            raise BrokerError("saxo: environment must be 'live' or 'sim'")
        self.environment = environment
        if not kwargs.get("base_url"):
            self.base_url = GATEWAYS[environment]
        self._account_key: str | None = self._secrets.get("account_key") or None

    def _headers(self) -> dict[str, str]:
        return {
            "Accept": "application/json",
            "Authorization": f"Bearer {self._secrets.get('access_token', '')}",
        }

    async def _account(self) -> str:
        if self._account_key:
            return self._account_key
        client = await self._request("GET", "/port/v1/clients/me")
        key = str((client or {}).get("AccountKey") or (client or {}).get("DefaultAccountKey") or "")
        if not key:
            raise BrokerError("saxo: clients/me returned no AccountKey")
        self._account_key = key
        return key

    # ── contract ─────────────────────────────────────────────────────────

    async def account(self) -> dict[str, Any]:
        key = await self._account()
        data = await self._request("GET", "/port/v1/balances/me", params={"AccountKey": key})
        if not isinstance(data, dict):
            raise BrokerError("saxo balances: unexpected payload")
        equity = as_float(data.get("TotalValue"))
        buying_power = as_float(data.get("MarginAvailableForTrading"))
        if equity is None and buying_power is None:
            raise BrokerError("saxo balances: no value fields in the reply")
        return {
            "name": self.name,
            "cash": as_float(data.get("CollateralCreditValue")),
            "equity": equity,
            "buying_power": buying_power,
            "currency": data.get("Currency") or None,
        }

    async def list_positions(self) -> list[Position]:
        key = await self._account()
        data = await self._request(
            "GET",
            "/port/v1/positions/me",
            params={
                "AccountKey": key,
                "FieldGroups": "DisplayAndFormat,PositionBase,PositionView",
            },
        )
        out: list[Position] = []
        for row in (data or {}).get("Data") or []:
            base = row.get("PositionBase") or {}
            view = row.get("PositionView") or {}
            display = (row.get("DisplayAndFormat") or {}).get("Symbol") or ""
            amount = as_float(base.get("Amount"), 0.0) or 0.0
            if amount == 0:
                continue
            uic = base.get("Uic")
            asset = base.get("AssetType") or "Stock"
            out.append(
                position_from(
                    f"{display}:{uic}:{asset}",
                    amount,
                    entry_price=as_float(base.get("OpenPrice")),
                    current_price=as_float(view.get("CurrentPrice")),
                    unrealized_pnl=as_float(view.get("ProfitLossOnTrade")),
                    raw=row,
                )
            )
        return out

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        if (status or "open").lower() == "closed":
            raise NotSupported("saxo: the orders endpoint lists working orders; closed history is not read here")
        key = await self._account()
        data = await self._request(
            "GET", "/port/v1/orders/me", params={"AccountKey": key, "FieldGroups": "DisplayAndFormat"},
        )
        orders = [self._to_order(row) for row in (data or {}).get("Data") or [] if isinstance(row, dict)]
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
        uic, asset = _split_instrument(symbol)
        if float(quantity) <= 0:
            raise BrokerError("saxo: quantity must be positive")
        side_enum = self.coerce_side(side)
        type_enum = self.coerce_type(order_type)
        tif = self.coerce_tif(time_in_force)
        if tif not in (TimeInForce.DAY, TimeInForce.GTC):
            raise NotSupported("saxo: only DAY and GTC validity are mapped by this adapter")
        key = await self._account()
        body: dict[str, Any] = {
            "AccountKey": key,
            "Uic": uic,
            "AssetType": asset,
            "BuySell": "Buy" if side_enum == OrderSide.BUY else "Sell",
            "Amount": float(quantity),
            "OrderType": _TYPE_OUT[type_enum],
            "OrderDuration": {
                "DurationType": "GoodTillCancel" if tif == TimeInForce.GTC else "DayOrder",
            },
            "ManualOrder": True,
        }
        if type_enum in (OrderType.LIMIT, OrderType.STOP_LIMIT) and limit_price:
            body["OrderPrice"] = float(limit_price)
        if type_enum == OrderType.STOP and stop_price:
            body["OrderPrice"] = float(stop_price)
        if type_enum == OrderType.STOP_LIMIT and stop_price:
            body["StopLimitPrice"] = float(stop_price)
        reply = await self._request("POST", "/trade/v2/orders", json=body)
        order_id = str((reply or {}).get("OrderId") or "") if isinstance(reply, dict) else ""
        if not order_id:
            raise BrokerError("saxo place: acknowledgement without OrderId")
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
            raw=reply if isinstance(reply, dict) else {},
        )

    async def cancel_order(self, order_id: str) -> bool:
        self._require("trade")
        key = await self._account()
        await self._request("DELETE", f"/trade/v2/orders/{order_id}", params={"AccountKey": key})
        return True

    def _to_order(self, row: dict[str, Any]) -> Order:
        display = (row.get("DisplayAndFormat") or {}).get("Symbol") or ""
        duration = (row.get("OrderDuration") or {}).get("DurationType") or ""
        return Order(
            id=str(row.get("OrderId") or ""),
            symbol=f"{display}:{row.get('Uic')}:{row.get('AssetType') or 'Stock'}",
            side=OrderSide.SELL if str(row.get("BuySell") or "").lower() == "sell" else OrderSide.BUY,
            quantity=as_float(row.get("Amount"), 0.0) or 0.0,
            order_type=_TYPE_IN.get(str(row.get("OrderType") or "").lower(), OrderType.MARKET),
            time_in_force=TimeInForce.GTC if duration == "GoodTillCancel" else TimeInForce.DAY,
            limit_price=as_float(row.get("OrderPrice")) or None,
            status=_STATUS.get(str(row.get("Status") or "").lower(), OrderStatus.NEW),
            filled_quantity=as_float(row.get("FilledAmount"), 0.0) or 0.0,
            submitted_at=str(row.get("OrderTime") or ""),
            raw=row,
        )
