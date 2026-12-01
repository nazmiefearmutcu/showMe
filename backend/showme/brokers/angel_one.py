"""Angel One SmartAPI adapter (httpx).

Login with TOTP happens in the user's own SmartAPI flow. This adapter takes the
resulting JWT as the saved credential ``access_token``, together with the
SmartAPI ``api_key``. Optional ``client_ip`` / ``public_ip`` / ``mac`` fields are
sent as the headers SmartAPI asks for; defaults are loopback and empty.

Symbols use the three-part key ``EXCHANGE|SYMBOLTOKEN|TRADINGSYMBOL``, for
example ``NSE|3045|SBIN-EQ``. Placing an order needs the trading symbol as well
as the token, so the key carries both.

SmartAPI wraps every reply as ``{"status": bool, "message", "errorcode", "data"}``.
``status: false`` is a :class:`BrokerError` with the vendor message.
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
from .rest_base import RestBroker, as_float, check_prices, expect_rows, filter_status, position_from, side_of

DEFAULT_BASE_URL = "https://apiconnect.angelone.in"

# Angel One's public SmartAPI scrip master (no login): one JSON array of every
# instrument with its exchange, symbol token, trading symbol and lot size.
SCRIP_MASTER_URL = "https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json"
_SCRIP_MASTER_KEY = "angel_one:scrip"
_REQUIRED_FIELDS = frozenset({"token", "symbol", "exch_seg", "lotsize"})


def _index_scrip_master(body: bytes) -> dict[tuple[str, str, str], dict[str, Any]]:
    rows = decode_json(body, "angel_one")
    if not isinstance(rows, list) or (rows and not (isinstance(rows[0], dict) and _REQUIRED_FIELDS <= set(rows[0]))):
        raise BrokerError("angel_one: instrument master has an unexpected layout")
    index: dict[tuple[str, str, str], dict[str, Any]] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        exch = str(row.get("exch_seg") or "").strip().upper()
        token = str(row.get("token") or "").strip()
        symbol = str(row.get("symbol") or "").strip()
        if not (exch and token and symbol):
            continue
        # Order symbols are upper-cased before they reach the adapter, so the index is too.
        key = (exch, token, symbol.upper())
        if key not in index:
            index[key] = {"lot_size": as_float(row.get("lotsize"))}
    return index

_STATUS: dict[str, OrderStatus] = {
    "complete": OrderStatus.FILLED,
    "open": OrderStatus.ACCEPTED,
    "open pending": OrderStatus.ACCEPTED,
    "trigger pending": OrderStatus.ACCEPTED,
    "modify pending": OrderStatus.ACCEPTED,
    "cancel pending": OrderStatus.ACCEPTED,
    "rejected": OrderStatus.REJECTED,
    "cancelled": OrderStatus.CANCELLED,
    "put order req received": OrderStatus.NEW,
    "validation pending": OrderStatus.NEW,
}

_TYPE: dict[str, OrderType] = {
    "MARKET": OrderType.MARKET,
    "LIMIT": OrderType.LIMIT,
    "STOPLOSS_LIMIT": OrderType.STOP_LIMIT,
    "STOPLOSS_MARKET": OrderType.STOP,
}

_ORDER_PATH = "/rest/secure/angelbroking/order/v1"


def _unwrap(payload: Any, action: str) -> Any:
    """SmartAPI envelope: ``status`` false is an error with the vendor message."""
    if not isinstance(payload, dict):
        raise BrokerError(f"angel_one {action}: unexpected payload")
    if payload.get("status") is False:
        raise BrokerError(f"angel_one {action}: {payload.get('message') or 'rejected'}")
    return payload.get("data")


class AngelOneBroker(RestBroker):
    name = "angel_one"
    base_url = DEFAULT_BASE_URL
    required_secrets = ("api_key", "access_token")

    def _headers(self) -> dict[str, str]:
        return {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Authorization": f"Bearer {self._secret('access_token')}",
            "X-PrivateKey": self._secret("api_key"),
            "X-UserType": "USER",
            "X-SourceID": "WEB",
            "X-ClientLocalIP": self._secrets.get("client_ip") or "127.0.0.1",
            "X-ClientPublicIP": self._secrets.get("public_ip") or "",
            "X-MACAddress": self._secrets.get("mac") or "",
        }

    # ── contract ─────────────────────────────────────────────────────────

    async def account(self) -> dict[str, Any]:
        data = _unwrap(
            await self._request("GET", "/rest/secure/angelbroking/user/v1/getRMS"), "getRMS",
        ) or {}
        cash = as_float(data.get("availablecash"))
        return {
            "name": self.name,
            "cash": cash,
            "equity": as_float(data.get("net")),
            "buying_power": cash,
            "currency": "INR",
        }

    async def instrument_meta(self, symbol: str) -> dict[str, Any]:
        """Lot size for ``EXCHANGE|SYMBOLTOKEN|TRADINGSYMBOL`` from Angel One's public scrip master.

        A key the master does not list, or a row with no lot size, raises ``BrokerError``:
        the order gate then refuses the quantity instead of passing it unchecked.
        """
        parts = str(symbol or "").split("|")
        if len(parts) != 3 or not all(part.strip() for part in parts):
            raise MasterSymbolError("angel_one: symbol must be EXCHANGE|SYMBOLTOKEN|TRADINGSYMBOL, e.g. NSE|3045|SBIN-EQ")
        exchange, token, tradingsymbol = (part.strip() for part in parts)
        index = await load_master(
            _SCRIP_MASTER_KEY, SCRIP_MASTER_URL, _index_scrip_master,
            label="angel_one", transport=self._transport,
        )
        record = index.get((exchange.upper(), token, tradingsymbol.upper()))
        if record is None:
            raise BrokerError(f"angel_one: {symbol} is not in the instrument master")
        lot = record.get("lot_size")
        if lot is None or lot <= 0:
            raise BrokerError(f"angel_one: the instrument master has no lot size for {symbol}")
        return {
            "symbol": "|".join([exchange.upper(), token, tradingsymbol]),
            "tradable": None,
            "fractionable": None,
            "lot_size": lot,
            "min_order_size": None,
            "trading_symbol": tradingsymbol,
            "source": "angel one public scrip master (lotsize)",
        }

    async def list_positions(self) -> list[Position]:
        rows = _unwrap(
            await self._request("GET", "/rest/secure/angelbroking/portfolio/v1/getPosition"),
            "getPosition",
        ) or []
        out: list[Position] = []
        for row in expect_rows(rows, "angel_one positions"):
            size = as_float(row.get("netqty"), 0.0) or 0.0
            if size == 0:
                continue
            key = "|".join([
                str(row.get("exchange") or ""),
                str(row.get("symboltoken") or ""),
                str(row.get("tradingsymbol") or ""),
            ])
            out.append(
                position_from(
                    key,
                    size,
                    entry_price=as_float(row.get("averageprice")),
                    current_price=as_float(row.get("ltp")),
                    unrealized_pnl=as_float(row.get("unrealised") or row.get("pnl")),
                    realized_pnl=as_float(row.get("realised"), 0.0) or 0.0,
                    raw=row,
                )
            )
        return out

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        rows = _unwrap(await self._request("GET", f"{_ORDER_PATH}/getOrderBook"), "getOrderBook") or []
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
        parts = symbol.split("|")
        if len(parts) != 3 or not all(parts):
            raise BrokerError("angel_one: symbol must be EXCHANGE|SYMBOLTOKEN|TRADINGSYMBOL, e.g. NSE|3045|SBIN-EQ")
        exchange, token, tradingsymbol = parts
        if float(quantity) <= 0 or float(quantity) != int(float(quantity)):
            raise BrokerError("angel_one: quantity must be a positive whole number")
        side_enum = self.coerce_side(side)
        type_enum = self.coerce_type(order_type)
        tif = self.coerce_tif(time_in_force)
        angel_type = {
            OrderType.MARKET: "MARKET",
            OrderType.LIMIT: "LIMIT",
            OrderType.STOP: "STOPLOSS_MARKET",
            OrderType.STOP_LIMIT: "STOPLOSS_LIMIT",
        }[type_enum]
        body = {
            "variety": "STOPLOSS" if type_enum in {OrderType.STOP, OrderType.STOP_LIMIT} else "NORMAL",
            "tradingsymbol": tradingsymbol,
            "symboltoken": token,
            "transactiontype": side_enum.value.upper(),
            "exchange": exchange,
            "ordertype": angel_type,
            "producttype": "DELIVERY",
            "duration": "IOC" if tif == TimeInForce.IOC else "DAY",
            "price": str(limit_price or 0),
            "triggerprice": str(stop_price or 0),
            "squareoff": "0",
            "stoploss": "0",
            "quantity": str(int(quantity)),
        }
        data = _unwrap(
            await self._request("POST", f"{_ORDER_PATH}/placeOrder", json=body), "placeOrder",
        ) or {}
        order_id = str(data.get("orderid") or "") if isinstance(data, dict) else str(data)
        if not order_id:
            raise BrokerError("angel_one: placeOrder returned no orderid")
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
            raw=data if isinstance(data, dict) else {"orderid": order_id},
        )

    async def cancel_order(self, order_id: str) -> bool:
        self._require("trade")
        data = _unwrap(
            await self._request(
                "POST", f"{_ORDER_PATH}/cancelOrder",
                json={"variety": "NORMAL", "orderid": order_id},
            ),
            "cancelOrder",
        )
        return bool(data) if data is not None else True

    def _to_order(self, row: dict[str, Any]) -> Order:
        exchange = str(row.get("exchange") or "")
        token = str(row.get("symboltoken") or "")
        tradingsymbol = str(row.get("tradingsymbol") or "")
        status = _STATUS.get(str(row.get("status") or "").lower(), OrderStatus.NEW)
        return Order(
            id=str(row.get("orderid") or ""),
            symbol="|".join([exchange, token, tradingsymbol]),
            side=side_of(row.get("transactiontype")),
            quantity=as_float(row.get("quantity"), 0.0) or 0.0,
            order_type=_TYPE.get(str(row.get("ordertype") or "").upper(), OrderType.MARKET),
            time_in_force=TimeInForce.DAY,
            limit_price=as_float(row.get("price")) or None,
            status=status,
            filled_quantity=as_float(row.get("filledshares"), 0.0) or 0.0,
            avg_fill_price=as_float(row.get("averageprice")) or None,
            submitted_at=str(row.get("updatetime") or ""),
            raw=row,
        )
