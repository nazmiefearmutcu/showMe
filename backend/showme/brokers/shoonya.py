"""Shoonya (Finvasia) adapter over the NorenWClientTP REST API (httpx).

The user supplies their user id (``user_id``) and the session token
(``susertoken``) issued by their own Shoonya login. The password and TOTP never
reach this adapter.

Shoonya takes form posts with a JSON ``jData`` field and the session token in
``jKey``. It answers HTTP 200 with ``stat: "Ok"`` or ``stat: "Not_Ok"`` and an
``emsg``; a Not_Ok reply is a :class:`BrokerError`, never an empty book.

Symbols use the form ``EXCHANGE:TRADINGSYMBOL``, for example ``NSE:SBIN-EQ``.
"""
from __future__ import annotations

import json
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

DEFAULT_BASE_URL = "https://api.shoonya.com/NorenWClientTP"

_STATUS: dict[str, OrderStatus] = {
    "COMPLETE": OrderStatus.FILLED,
    "OPEN": OrderStatus.ACCEPTED,
    "TRIGGER_PENDING": OrderStatus.ACCEPTED,
    "PENDING": OrderStatus.NEW,
    "REJECTED": OrderStatus.REJECTED,
    "CANCELED": OrderStatus.CANCELLED,
    "CANCELLED": OrderStatus.CANCELLED,
}

_TYPE: dict[str, OrderType] = {
    "MKT": OrderType.MARKET,
    "LMT": OrderType.LIMIT,
    "SL-MKT": OrderType.STOP,
    "SL-LMT": OrderType.STOP_LIMIT,
}


def _ok(payload: Any, action: str) -> Any:
    if isinstance(payload, dict) and payload.get("stat") == "Not_Ok":
        raise BrokerError(f"shoonya {action}: {payload.get('emsg') or 'Not_Ok'}")
    return payload


class ShoonyaBroker(RestBroker):
    name = "shoonya"
    base_url = DEFAULT_BASE_URL
    required_secrets = ("user_id", "susertoken")

    def _headers(self) -> dict[str, str]:
        return {"Accept": "application/json"}

    def _form(self, fields: dict[str, Any]) -> dict[str, str]:
        """Shoonya payload: ``jData`` (JSON with the user id) and ``jKey`` (session token)."""
        uid = self._secret("user_id")
        body = {"uid": uid, "actid": uid, **fields}
        return {"jData": json.dumps(body), "jKey": self._secret("susertoken")}

    async def _post(self, path: str, action: str, fields: dict[str, Any]) -> Any:
        return _ok(await self._request("POST", path, data=self._form(fields)), action)

    # ── contract ─────────────────────────────────────────────────────────

    async def account(self) -> dict[str, Any]:
        data = await self._post("/Limits", "Limits", {})
        if not isinstance(data, dict):
            raise BrokerError("shoonya Limits: unexpected payload")
        cash = as_float(data.get("cash"))
        return {
            "name": self.name,
            "cash": cash,
            "equity": None,  # Limits reports cash and margin, not total equity
            "buying_power": cash,
            "currency": "INR",
        }

    async def list_positions(self) -> list[Position]:
        rows = await self._post("/PositionBook", "PositionBook", {})
        out: list[Position] = []
        for row in expect_rows(rows, "shoonya positions"):
            size = as_float(row.get("netqty"), 0.0) or 0.0
            if size == 0:
                continue
            key = f"{row.get('exch') or ''}:{row.get('tsym') or ''}"
            out.append(
                position_from(
                    key,
                    size,
                    entry_price=as_float(row.get("netavgprc")),
                    current_price=as_float(row.get("lp")),
                    unrealized_pnl=as_float(row.get("urmtom")),
                    realized_pnl=as_float(row.get("rpnl"), 0.0) or 0.0,
                    raw=row,
                )
            )
        return out

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        rows = await self._post("/OrderBook", "OrderBook", {})
        orders = [self._to_order(row) for row in expect_rows(rows, "shoonya orders")]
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
            raise BrokerError("shoonya: symbol must be EXCHANGE:TRADINGSYMBOL, e.g. NSE:SBIN-EQ")
        exch, tsym = symbol.split(":", 1)
        if float(quantity) <= 0 or float(quantity) != int(float(quantity)):
            raise BrokerError("shoonya: quantity must be a positive whole number")
        side_enum = self.coerce_side(side)
        type_enum = self.coerce_type(order_type)
        tif = self.coerce_tif(time_in_force)
        prctyp = {
            OrderType.MARKET: "MKT",
            OrderType.LIMIT: "LMT",
            OrderType.STOP: "SL-MKT",
            OrderType.STOP_LIMIT: "SL-LMT",
        }[type_enum]
        data = await self._post("/PlaceOrder", "PlaceOrder", {
            "exch": exch,
            "tsym": tsym,
            "qty": str(int(quantity)),
            "prc": str(limit_price or 0),
            "trgprc": str(stop_price or 0),
            "prd": "C",
            "trantype": "B" if side_enum == OrderSide.BUY else "S",
            "prctyp": prctyp,
            "ret": "IOC" if tif == TimeInForce.IOC else "DAY",
            "ordersource": "API",
        })
        order_id = str((data or {}).get("norenordno") or "") if isinstance(data, dict) else ""
        if not order_id:
            raise BrokerError("shoonya: PlaceOrder returned no norenordno")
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
            raw=data,
        )

    async def cancel_order(self, order_id: str) -> bool:
        self._require("trade")
        data = await self._post("/CancelOrder", "CancelOrder", {"norenordno": order_id})
        return isinstance(data, dict) and data.get("stat") == "Ok"

    def _to_order(self, row: dict[str, Any]) -> Order:
        status = _STATUS.get(str(row.get("status") or "").upper(), OrderStatus.NEW)
        return Order(
            id=str(row.get("norenordno") or ""),
            symbol=f"{row.get('exch') or ''}:{row.get('tsym') or ''}",
            side=side_of(row.get("trantype")),
            quantity=as_float(row.get("qty"), 0.0) or 0.0,
            order_type=_TYPE.get(str(row.get("prctyp") or "").upper(), OrderType.MARKET),
            time_in_force=TimeInForce.DAY,
            limit_price=as_float(row.get("prc")) or None,
            stop_price=as_float(row.get("trgprc")) or None,
            status=status,
            filled_quantity=as_float(row.get("fillshares"), 0.0) or 0.0,
            avg_fill_price=as_float(row.get("avgprc")) or None,
            submitted_at=str(row.get("norentm") or ""),
            raw=row,
        )
