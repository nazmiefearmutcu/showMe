"""Samco adapter over the Samco Trade API (httpx).

The user supplies the session token (``session_token``) produced by their own
Samco login. The user id, password and secret API key never reach this adapter.
Every call sends the token in the ``x-session-token`` header.

Samco answers HTTP 200 with ``status: "Success"`` on success. Any other status is
a :class:`BrokerError` carrying ``statusMessage``, except the explicit "no data"
replies, which are an empty book by the vendor's own definition.

Positions are the delivery holdings from ``/holding/getHoldings``. Intraday
positions are not read by this adapter, and the pane says so.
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
from .public_master import MasterSymbolError, load_master
from .rest_base import RestBroker, as_float, filter_status, position_from

DEFAULT_BASE_URL = "https://tradeapi.samco.in"

# Samco's public scrip master (no login), published by Samco under its developer docs. One CSV
# row per instrument: ``exchange``, ``tradingSymbol`` (what an order names, e.g. SBIN-EQ) and
# ``lotSize``. Orders are keyed by EXCHANGE:TRADINGSYMBOL, the same pair this index uses.
SCRIP_MASTER_URL = "https://developers.stocknote.com/doc/ScripMaster.csv"
_SCRIP_MASTER_KEY = "samco:scrip"
_REQUIRED_COLUMNS = frozenset({"exchange", "tradingSymbol", "lotSize"})


def _index_scrip_master(body: bytes) -> dict[tuple[str, str], dict[str, Any]]:
    import csv
    import io

    try:
        text = body.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise BrokerError("samco: instrument master is not readable text") from exc
    reader = csv.DictReader(io.StringIO(text))
    if not _REQUIRED_COLUMNS <= set(reader.fieldnames or []):
        raise BrokerError("samco: instrument master has an unexpected layout")
    index: dict[tuple[str, str], dict[str, Any]] = {}
    for row in reader:
        exchange = str(row.get("exchange") or "").strip().upper()
        tsym = str(row.get("tradingSymbol") or "").strip().upper()
        if not exchange or not tsym or (exchange, tsym) in index:
            continue
        index[(exchange, tsym)] = {
            "lot_size": as_float(row.get("lotSize")),
            "trading_symbol": tsym,
        }
    return index

_STATUS: dict[str, OrderStatus] = {
    "COMPLETE": OrderStatus.FILLED,
    "OPEN": OrderStatus.ACCEPTED,
    "PENDING": OrderStatus.NEW,
    "TRIGGER PENDING": OrderStatus.ACCEPTED,
    "REJECTED": OrderStatus.REJECTED,
    "CANCELLED": OrderStatus.CANCELLED,
    "CANCELED": OrderStatus.CANCELLED,
}

_TYPE_OUT: dict[OrderType, str] = {
    OrderType.MARKET: "MKT",
    OrderType.LIMIT: "L",
    OrderType.STOP: "SL-M",
    OrderType.STOP_LIMIT: "SL",
}

_TYPE_IN: dict[str, OrderType] = {
    "MKT": OrderType.MARKET,
    "L": OrderType.LIMIT,
    "SL-M": OrderType.STOP,
    "SL": OrderType.STOP_LIMIT,
}


def _no_data(message: str) -> bool:
    text = message.lower()
    return "no data" in text or "no holding" in text or "no order" in text


def _ok(payload: Any, action: str) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise BrokerError(f"samco {action}: unexpected payload")
    if payload.get("status") != "Success":
        message = str(payload.get("statusMessage") or "request failed")
        if _no_data(message):
            return {}
        raise BrokerError(f"samco {action}: {message}")
    return payload


class SamcoBroker(RestBroker):
    name = "samco"
    # The request builder always sends productType MIS (intraday); a delivery order is refused
    # by the route instead of being sent as intraday under a delivery label.
    PRODUCT_TYPES = ("intraday",)
    base_url = DEFAULT_BASE_URL
    required_secrets = ("session_token",)

    def _headers(self) -> dict[str, str]:
        token = self._secrets.get("session_token", "")
        headers = {"Accept": "application/json"}
        if token:
            headers["x-session-token"] = token
        return headers

    # ── contract ─────────────────────────────────────────────────────────

    async def account(self) -> dict[str, Any]:
        payload = _ok(await self._request("GET", "/limit/getLimits"), "getLimits")
        equity = payload.get("equityLimit") if isinstance(payload.get("equityLimit"), dict) else None
        if equity is None:
            raise BrokerError("samco getLimits: equityLimit missing from the reply")
        available = as_float(equity.get("netAvailableMargin"))
        return {
            "name": self.name,
            "cash": available,
            "equity": None,  # Samco reports available margin, not total equity
            "buying_power": available,
            "used_margin": as_float(equity.get("marginUsed")),
            "collateral": as_float(equity.get("collateralMarginAgainstShares")),
            "currency": "INR",
        }

    async def instrument_meta(self, symbol: str) -> dict[str, Any]:
        """Lot size for ``EXCHANGE:TRADINGSYMBOL`` from Samco's public scrip master.

        A symbol the master does not list, or a row with no lot size, raises ``BrokerError``:
        the order gate then refuses the quantity instead of passing it unchecked.
        """
        text = str(symbol or "").strip()
        if ":" not in text:
            raise MasterSymbolError("samco: symbol must be EXCHANGE:TRADINGSYMBOL, e.g. NSE:SBIN-EQ")
        exchange, tsym = (part.strip().upper() for part in text.split(":", 1))
        if not exchange or not tsym:
            raise MasterSymbolError("samco: symbol must be EXCHANGE:TRADINGSYMBOL, e.g. NSE:SBIN-EQ")
        index = await load_master(
            _SCRIP_MASTER_KEY, SCRIP_MASTER_URL, _index_scrip_master,
            label="samco", transport=self._transport,
        )
        record = index.get((exchange, tsym))
        if record is None:
            raise BrokerError(f"samco: {exchange}:{tsym} is not in the instrument master")
        lot = record.get("lot_size")
        if lot is None or lot <= 0:
            raise BrokerError(f"samco: the instrument master has no lot size for {exchange}:{tsym}")
        return {
            "symbol": f"{exchange}:{tsym}",
            "tradable": None,
            "fractionable": None,
            "lot_size": lot,
            "min_order_size": None,
            "trading_symbol": tsym,
            "source": "samco public scrip master (lotSize)",
        }

    async def list_positions(self) -> list[Position]:
        payload = _ok(await self._request("GET", "/holding/getHoldings"), "getHoldings")
        rows = payload.get("holdingDetails") if isinstance(payload.get("holdingDetails"), list) else []
        out: list[Position] = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            size = as_float(row.get("holdingsQuantity"), None)
            if size is None:
                size = as_float(row.get("quantity"), 0.0) or 0.0
            if size == 0:
                continue
            symbol = str(row.get("tradingSymbol") or row.get("symbol") or "")
            exchange = str(row.get("exchange") or "")
            out.append(
                position_from(
                    f"{exchange}:{symbol}" if exchange else symbol,
                    size,
                    entry_price=as_float(row.get("averagePrice")),
                    current_price=as_float(row.get("lastTradedPrice")),
                    unrealized_pnl=None,
                    raw=row,
                )
            )
        return out

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        payload = _ok(await self._request("GET", "/order/orderBook"), "orderBook")
        rows = payload.get("orderBookDetails") if isinstance(payload.get("orderBookDetails"), list) else []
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
        if not symbol or ":" not in symbol:
            raise BrokerError("samco: symbol must be EXCHANGE:TRADINGSYMBOL, e.g. NSE:SBIN-EQ")
        exchange, tsym = symbol.split(":", 1)
        if float(quantity) <= 0 or float(quantity) != int(float(quantity)):
            raise BrokerError("samco: quantity must be a positive whole number")
        side_enum = self.coerce_side(side)
        type_enum = self.coerce_type(order_type)
        tif = self.coerce_tif(time_in_force)
        body: dict[str, Any] = {
            "symbolName": tsym,
            "exchange": exchange,
            "transactionType": "BUY" if side_enum == OrderSide.BUY else "SELL",
            "orderType": _TYPE_OUT[type_enum],
            "quantity": str(int(quantity)),
            "disclosedQuantity": "0",
            "orderValidity": "DAY" if tif != TimeInForce.GTC else "GTC",
            # Intraday (MIS) is sent explicitly so a delivery order is never placed by accident.
            "productType": "MIS",
            "afterMarketOrderFlag": "NO",
        }
        if type_enum in (OrderType.LIMIT, OrderType.STOP_LIMIT):
            if limit_price is None:
                raise BrokerError("samco: a limit price is required for this order type")
            body["price"] = f"{float(limit_price):.2f}"
        if type_enum in (OrderType.STOP, OrderType.STOP_LIMIT):
            if stop_price is None:
                raise BrokerError("samco: a stop price is required for this order type")
            body["triggerPrice"] = f"{float(stop_price):.2f}"
        payload = _ok(await self._request("POST", "/order/placeOrder", json=body), "placeOrder")
        order_id = str(payload.get("orderNumber") or "")
        if not order_id:
            raise BrokerError("samco: placeOrder returned no orderNumber")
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
        payload = await self._request("DELETE", "/order/cancelOrder", params={"orderNumber": order_id})
        return isinstance(payload, dict) and payload.get("status") == "Success"

    def _to_order(self, row: dict[str, Any]) -> Order:
        symbol = str(row.get("tradingSymbol") or row.get("symbol") or "")
        exchange = str(row.get("exchange") or "")
        side_text = str(row.get("transactionType") or "").upper()
        return Order(
            id=str(row.get("orderNumber") or ""),
            symbol=f"{exchange}:{symbol}" if exchange else symbol,
            side=OrderSide.BUY if side_text == "BUY" else OrderSide.SELL,
            quantity=as_float(row.get("totalQuantity"), None) or as_float(row.get("quantity"), 0.0) or 0.0,
            order_type=_TYPE_IN.get(str(row.get("orderType") or "").upper(), OrderType.MARKET),
            time_in_force=TimeInForce.GTC if str(row.get("orderValidity") or "").upper() == "GTC" else TimeInForce.DAY,
            limit_price=as_float(row.get("orderPrice")) or as_float(row.get("price")) or None,
            stop_price=as_float(row.get("triggerPrice")) or None,
            status=_STATUS.get(str(row.get("orderStatus") or "").upper(), OrderStatus.NEW),
            filled_quantity=as_float(row.get("filledQuantity"), 0.0) or 0.0,
            avg_fill_price=as_float(row.get("averagePrice")) or None,
            submitted_at=str(row.get("orderTime") or ""),
            raw=row,
        )
