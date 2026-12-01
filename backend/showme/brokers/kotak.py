"""Kotak Securities (Kotak Neo trade API) adapter over httpx.

The user completes Kotak's own two-step login (TOTP, then MPIN) and pastes the
resulting session values into the credential: ``auth_token`` (the trading token),
``sid`` (the trading session id), ``base_url`` (the ``baseUrl`` from that login)
and optionally ``server_id`` (``hsServerId``). This adapter never sees the mobile
number, the MPIN or the TOTP secret. Kotak sessions reset daily, so an expired
session shows up as an HTTP or ``stat: Not_Ok`` error and is reported as one.

Kotak wants form posts with a JSON ``jData`` field. An empty order, position,
holding or trade list answers ``stat: Not_Ok`` with a "no data" message; that is
treated as an empty book, while any other Not_Ok is a :class:`BrokerError`.

Symbols are Kotak pSymbol scrip tokens written as ``EXCHANGE:PSYMBOL``, for
example ``NSE:11536``. Trading-symbol lookup needs the scrip master file, which is
not loaded here, so a non-numeric symbol is refused rather than guessed.
"""
from __future__ import annotations

import json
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
from .rest_base import RestBroker, as_float, check_prices, filter_status, position_from, side_of

PRODUCT = "CNC"  # delivery; intraday (MIS) is not exposed by this adapter yet

_SEGMENT_OUT: dict[str, str] = {"NSE": "nse_cm", "BSE": "bse_cm", "NFO": "nse_fo", "BFO": "bse_fo"}
_SEGMENT_IN: dict[str, str] = {value: key for key, value in _SEGMENT_OUT.items()}

_STATUS: dict[str, OrderStatus] = {
    "complete": OrderStatus.FILLED,
    "traded": OrderStatus.FILLED,
    "open": OrderStatus.ACCEPTED,
    "open pending": OrderStatus.ACCEPTED,
    "trigger pending": OrderStatus.ACCEPTED,
    "modify pending": OrderStatus.ACCEPTED,
    "cancel pending": OrderStatus.ACCEPTED,
    "rejected": OrderStatus.REJECTED,
    "cancelled": OrderStatus.CANCELLED,
    "canceled": OrderStatus.CANCELLED,
    "validation pending": OrderStatus.NEW,
    "put order req received": OrderStatus.NEW,
    "pending": OrderStatus.NEW,
}

_TYPE_IN: dict[str, OrderType] = {
    "MKT": OrderType.MARKET,
    "L": OrderType.LIMIT,
    "SL": OrderType.STOP_LIMIT,
    "SL-M": OrderType.STOP,
}
_TYPE_OUT: dict[OrderType, str] = {
    OrderType.MARKET: "MKT",
    OrderType.LIMIT: "L",
    OrderType.STOP: "SL-M",
    OrderType.STOP_LIMIT: "SL",
}

_NO_DATA_WORDS = ("no data", "no record", "no order", "no trade", "no position", "no holding")


def _check(payload: Any, action: str, *, allow_no_data: bool = False) -> dict[str, Any]:
    """Return the payload, or raise for a Not_Ok reply. A "no data" reply is an
    empty book (returned as ``{}``) only when the caller allows it."""
    if not isinstance(payload, dict):
        raise BrokerError(f"kotak {action}: unexpected payload")
    if payload.get("stat") == "Not_Ok":
        message = str(payload.get("emsg") or payload.get("errMsg") or payload.get("message") or "Not_Ok")
        if allow_no_data and any(word in message.lower() for word in _NO_DATA_WORDS):
            return {}
        raise BrokerError(f"kotak {action}: {message}")
    return payload


def _jdata(payload: dict[str, Any]) -> dict[str, str]:
    return {"jData": json.dumps(payload, separators=(",", ":"))}


def _split_symbol(symbol: str) -> tuple[str, str]:
    text = str(symbol or "").strip()
    if ":" not in text:
        raise BrokerError("kotak: symbol must be EXCHANGE:PSYMBOL, for example NSE:11536")
    exchange, token = text.split(":", 1)
    exchange = exchange.strip().upper()
    token = token.strip()
    if exchange not in _SEGMENT_OUT:
        raise BrokerError(f"kotak: unsupported exchange '{exchange}'")
    if not token.isdigit():
        raise NotSupported(
            "kotak: the symbol must be the numeric Kotak pSymbol; trading-symbol lookup needs the scrip master"
        )
    return exchange, token


class KotakBroker(RestBroker):
    name = "kotak"
    base_url = ""  # the session's own baseUrl is read from the credential
    required_secrets = ("auth_token", "sid", "base_url")

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        url = self._secrets.get("base_url", "")
        if url and not url.lower().startswith("https://"):
            # Refuse a plain or non-URL base: clearing it makes the missing-field
            # check report the problem before any request is sent.
            self._secrets["base_url"] = ""
        elif url:
            self.base_url = url.rstrip("/")

    def _headers(self) -> dict[str, str]:
        return {
            "Accept": "application/json",
            "Auth": self._secrets.get("auth_token", ""),
            "Sid": self._secrets.get("sid", ""),
            "neo-fin-key": "neotradeapi",
        }

    async def _call(
        self,
        method: str,
        path: str,
        *,
        form: dict[str, str] | None = None,
        action: str,
        allow_no_data: bool = False,
    ) -> dict[str, Any]:
        params = {"sId": self._secrets["server_id"]} if self._secrets.get("server_id") else None
        payload = await self._request(method, path, params=params, data=form)
        return _check(payload, action, allow_no_data=allow_no_data)

    # ── contract ─────────────────────────────────────────────────────────

    async def account(self) -> dict[str, Any]:
        data = (
            await self._call(
                "POST", "/quick/user/limits",
                form=_jdata({"seg": "ALL", "exch": "ALL", "prod": "ALL"}),
                action="limits",
            )
        ).get("data") or {}
        collateral_value = as_float(data.get("CollateralValue"))
        if collateral_value is None:
            raise BrokerError("kotak limits: CollateralValue missing from the reply")
        pay_in = as_float(data.get("RmsPayInAmt"), 0.0) or 0.0
        pay_out = as_float(data.get("RmsPayOutAmt"), 0.0) or 0.0
        collateral = as_float(data.get("Collateral"), 0.0) or 0.0
        used = as_float(data.get("MarginUsed"), 0.0) or 0.0
        available = collateral_value + pay_in - pay_out + collateral
        return {
            "name": self.name,
            "cash": available,
            "equity": available + used,
            "buying_power": available,
            "currency": "INR",
        }

    async def instrument_meta(self, symbol: str) -> dict[str, Any]:
        """Kotak publishes no lot size this adapter can read.

        Kotak's scrip master is served inside the signed Kotak Neo session, and this adapter
        does not load it (its symbols are numeric pSymbols with no trading-symbol lookup).
        Raising ``NotSupported`` keeps the order gate honest: the submit reports
        ``lot_size_check: not_published`` with this reason, and the quantity is not passed off
        as checked.
        """
        raise NotSupported(
            f"kotak publishes no lot size for {str(symbol or '').strip().upper()} to this adapter: "
            "the scrip master is served only inside the signed Kotak Neo session and is not loaded here"
        )

    async def list_positions(self) -> list[Position]:
        rows = (
            await self._call("GET", "/quick/user/positions", action="positions", allow_no_data=True)
        ).get("data") or []
        out: list[Position] = []
        for row in rows:
            buy_qty = (as_float(row.get("flBuyQty"), 0.0) or 0.0) + (as_float(row.get("cfBuyQty"), 0.0) or 0.0)
            sell_qty = (as_float(row.get("flSellQty"), 0.0) or 0.0) + (as_float(row.get("cfSellQty"), 0.0) or 0.0)
            net = buy_qty - sell_qty
            if net == 0:
                continue
            buy_amt = as_float(row.get("buyAmt"), 0.0) or 0.0
            sell_amt = as_float(row.get("sellAmt"), 0.0) or 0.0
            if buy_qty > 0:
                entry: float | None = buy_amt / buy_qty
            elif sell_qty > 0:
                entry = sell_amt / sell_qty
            else:
                entry = None
            ltp = as_float(row.get("ltp"))
            pnl = (ltp * net - (buy_amt - sell_amt)) if ltp is not None else None
            segment = str(row.get("exSeg") or "")
            exchange = _SEGMENT_IN.get(segment, segment)
            out.append(
                position_from(
                    f"{exchange}:{row.get('trdSym') or ''}",
                    net,
                    entry_price=entry,
                    current_price=ltp,
                    unrealized_pnl=pnl,
                    raw=row,
                )
            )
        return out

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        rows = (
            await self._call("GET", "/quick/user/orders", action="orders", allow_no_data=True)
        ).get("data") or []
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
            raise BrokerError("kotak: quantity must be a positive whole number")
        side_enum = self.coerce_side(side)
        type_enum = self.coerce_type(order_type)
        tif = self.coerce_tif(time_in_force)
        body = {
            "am": "NO",
            "dq": "0",
            "bc": "1",
            "es": _SEGMENT_OUT[exchange],
            "mp": "0",
            "pc": PRODUCT,
            "pf": "N",
            "pr": f"{float(limit_price or 0):.2f}",
            "pt": _TYPE_OUT[type_enum],
            "qt": str(int(quantity)),
            "rt": "IOC" if tif == TimeInForce.IOC else "DAY",
            "tp": f"{float(stop_price or 0):.2f}",
            "ts": token,
            "tt": "B" if side_enum == OrderSide.BUY else "S",
            "os": "NEOTRADEAPI",
        }
        payload = await self._call("POST", "/quick/order/rule/ms/place", form=_jdata(body), action="place")
        order_id = str(payload.get("nOrdNo") or "")
        if not order_id:
            raise BrokerError("kotak place: acknowledgement without nOrdNo")
        return Order(
            id=order_id,
            symbol=f"{exchange}:{token}",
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
        payload = await self._request(
            "POST", "/quick/order/cancel", params=None, data=_jdata({"on": str(order_id), "am": "NO"}),
        )
        if isinstance(payload, dict) and payload.get("stat") == "Not_Ok":
            return False
        _check(payload, "cancel")
        return True

    def _to_order(self, row: dict[str, Any]) -> Order:
        segment = str(row.get("exSeg") or "")
        exchange = _SEGMENT_IN.get(segment, segment)
        return Order(
            id=str(row.get("nOrdNo") or ""),
            symbol=f"{exchange}:{row.get('trdSym') or ''}",
            side=side_of(row.get("tt")),
            quantity=as_float(row.get("qt"), 0.0) or 0.0,
            order_type=_TYPE_IN.get(str(row.get("pt") or "").upper(), OrderType.MARKET),
            time_in_force=TimeInForce.DAY,
            limit_price=as_float(row.get("pr")) or None,
            stop_price=as_float(row.get("tp")) or None,
            status=_STATUS.get(str(row.get("ordSt") or "").lower(), OrderStatus.NEW),
            filled_quantity=as_float(row.get("fldQty"), 0.0) or 0.0,
            avg_fill_price=as_float(row.get("avgPr")) or None,
            submitted_at=str(row.get("ordDt") or ""),
            notes=str(row.get("rejRsn") or ""),
            raw=row,
        )
