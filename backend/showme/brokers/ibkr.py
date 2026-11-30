"""Interactive Brokers adapter over the Client Portal Gateway (REST).

The gateway is the user's own local process (``clientportal.gw``): IBKR keeps
the login on the gateway, so this adapter never sees a password. It needs the
user's account id (``DU...`` for paper, ``U...`` for live) as the saved
credential field ``account_id``.

Honest states:

* gateway not running or unreachable  -> :class:`NotConfigured`
* gateway running but not logged in   -> :class:`NotConfigured`
* never an empty position list or zero balance for a session that did not answer.

Order placement needs a contract id (``conid``). A symbol that is all digits is
used as the conid directly; any other symbol is looked up through
``/iserver/secdef/search`` and the first STK match is used.
"""
from __future__ import annotations

from typing import Any
from urllib.parse import urlparse

from .base import (
    BrokerError,
    NotConfigured,
    Order,
    OrderSide,
    OrderStatus,
    OrderType,
    Position,
    TimeInForce,
)
from .rest_base import RestBroker, as_float, check_prices, expect_rows, filter_status, position_from, side_of

DEFAULT_GATEWAY = "https://localhost:5000/v1/api"

_STATUS: dict[str, OrderStatus] = {
    "submitted": OrderStatus.ACCEPTED,
    "presubmitted": OrderStatus.NEW,
    "pendingsubmit": OrderStatus.NEW,
    "pendingcancel": OrderStatus.ACCEPTED,
    "filled": OrderStatus.FILLED,
    "partiallyfilled": OrderStatus.PARTIALLY_FILLED,
    "cancelled": OrderStatus.CANCELLED,
    "inactive": OrderStatus.REJECTED,
}

_TYPE: dict[str, OrderType] = {
    "mkt": OrderType.MARKET,
    "market": OrderType.MARKET,
    "lmt": OrderType.LIMIT,
    "limit": OrderType.LIMIT,
    "stp": OrderType.STOP,
    "stop": OrderType.STOP,
    "stp lmt": OrderType.STOP_LIMIT,
    "stop limit": OrderType.STOP_LIMIT,
}

_IBKR_TYPE: dict[OrderType, str] = {
    OrderType.MARKET: "MKT",
    OrderType.LIMIT: "LMT",
    OrderType.STOP: "STP",
    OrderType.STOP_LIMIT: "STP LMT",
}


def _is_loopback(url: str) -> bool:
    host = (urlparse(url).hostname or "").lower()
    return host in {"localhost", "127.0.0.1", "::1"}


class IBKRBroker(RestBroker):
    name = "ibkr"
    base_url = DEFAULT_GATEWAY
    required_secrets = ("account_id",)

    def _client_kwargs(self) -> dict[str, Any]:
        kwargs = super()._client_kwargs()
        # The gateway serves a self-signed certificate on loopback only.
        # Certificate checks stay on for any remote gateway URL.
        if _is_loopback(self.base_url):
            kwargs["verify"] = False
        return kwargs

    def _unreachable(self, exc: Exception) -> BrokerError:
        return NotConfigured(
            f"IBKR Client Portal gateway is not reachable at {self.base_url}. "
            "Start the Client Portal Gateway on this machine and log in, then retry."
        )

    async def _session(self) -> str:
        """Return the account id once the gateway reports an authenticated session."""
        account_id = self._secret("account_id")
        status = await self._request("GET", "/iserver/auth/status")
        if not isinstance(status, dict) or status.get("authenticated") is not True:
            raise NotConfigured(
                "IBKR gateway is reachable but has no authenticated session. "
                "Log in at the Client Portal Gateway page, then retry."
            )
        return account_id

    # ── contract ─────────────────────────────────────────────────────────

    async def account(self) -> dict[str, Any]:
        acct = await self._session()
        data = await self._request("GET", f"/portfolio/{acct}/summary")
        if not isinstance(data, dict):
            raise BrokerError("ibkr: unexpected account summary payload")

        def amount(key: str) -> float | None:
            row = data.get(key)
            return as_float(row.get("amount")) if isinstance(row, dict) else None

        currency = (data.get("totalcashvalue") or {}).get("currency") if isinstance(data.get("totalcashvalue"), dict) else None
        return {
            "name": self.name,
            "account_id": acct,
            "cash": amount("totalcashvalue"),
            "equity": amount("netliquidation"),
            "buying_power": amount("buyingpower"),
            "unrealized_pnl": amount("unrealizedpnl"),
            "currency": currency,
        }

    async def list_positions(self) -> list[Position]:
        acct = await self._session()
        rows = await self._request("GET", f"/portfolio/{acct}/positions/0")
        out: list[Position] = []
        for row in expect_rows(rows, "ibkr positions"):
            size = as_float(row.get("position"), 0.0) or 0.0
            if size == 0:
                continue
            out.append(
                position_from(
                    str(row.get("conid") or ""),
                    size,
                    entry_price=as_float(row.get("avgCost")),
                    current_price=as_float(row.get("mktPrice")),
                    unrealized_pnl=as_float(row.get("unrealizedPnl")),
                    raw=row,
                )
            )
        return out

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        await self._session()
        data = await self._request("GET", "/iserver/account/orders")
        if isinstance(data, dict) and data and "orders" not in data:
            raise BrokerError("ibkr orders: unexpected payload")
        rows = expect_rows(data.get("orders", []) if isinstance(data, dict) else data, "ibkr orders")
        orders = [self._to_order(row) for row in rows]
        return filter_status(orders, status)[: max(0, int(limit))]

    async def get_order(self, order_id: str) -> Order | None:
        """One order by its IBKR id, read from the account's order list (today's orders,
        including filled ones). ``None`` when the gateway does not list that id."""
        wanted = str(order_id or "").strip()
        if not wanted:
            raise BrokerError("ibkr order lookup needs an order id")
        await self._session()
        data = await self._request("GET", "/iserver/account/orders")
        rows = expect_rows(data.get("orders", []) if isinstance(data, dict) else data, "ibkr orders")
        for row in rows:
            if str(row.get("orderId") or "") == wanted:
                return self._to_order(row)
        return None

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
        acct = await self._session()
        if float(quantity) <= 0:
            raise BrokerError("ibkr: quantity must be positive")
        side_enum = self.coerce_side(side)
        type_enum = self.coerce_type(order_type)
        tif = self.coerce_tif(time_in_force)
        conid = symbol.strip() if symbol.strip().isdigit() else await self._resolve_conid(symbol)
        order: dict[str, Any] = {
            "acctId": acct,
            "conid": int(conid),
            "secType": f"{conid}:STK",
            "orderType": _IBKR_TYPE.get(type_enum, "MKT"),
            "side": side_enum.value.upper(),
            "quantity": float(quantity),
            "tif": "GTC" if tif == TimeInForce.GTC else "DAY",
            "cOID": notes or None,
        }
        if limit_price is not None:
            order["price"] = float(limit_price)
        if stop_price is not None:
            order["auxPrice"] = float(stop_price)
        order = {k: v for k, v in order.items() if v is not None}
        ack = await self._place(acct, order)
        order_id = str(ack.get("order_id") or ack.get("orderId") or "")
        if not order_id:
            raise BrokerError(f"ibkr: order acknowledgement without an id: {ack}")
        return Order(
            id=order_id,
            symbol=str(conid),
            side=side_enum,
            quantity=float(quantity),
            order_type=type_enum,
            time_in_force=tif,
            limit_price=limit_price,
            stop_price=stop_price,
            status=_STATUS.get(str(ack.get("order_status") or "").lower(), OrderStatus.ACCEPTED),
            notes=notes,
            raw=ack,
        )

    async def _place(self, acct: str, order: dict[str, Any]) -> dict[str, Any]:
        """Submit and answer the gateway's confirmation prompts (at most five)."""
        reply: Any = await self._request(
            "POST", f"/iserver/account/{acct}/orders", json={"orders": [order]},
        )
        for _ in range(5):
            if isinstance(reply, list) and reply and isinstance(reply[0], dict) and "message" in reply[0] and "order_id" not in reply[0] and reply[0].get("id"):
                reply = await self._request(
                    "POST", f"/iserver/reply/{reply[0]['id']}", json={"confirmed": True},
                )
                continue
            break
        if isinstance(reply, list) and reply and isinstance(reply[0], dict):
            if "error" in reply[0]:
                raise BrokerError(f"ibkr: order rejected: {reply[0]['error']}")
            return reply[0]
        if isinstance(reply, dict) and "error" in reply:
            raise BrokerError(f"ibkr: order rejected: {reply['error']}")
        raise BrokerError("ibkr: order response carried no acknowledgement")

    async def _resolve_conid(self, symbol: str) -> str:
        rows = await self._request(
            "POST", "/iserver/secdef/search", json={"symbol": symbol.strip().upper(), "name": False},
        )
        for row in rows if isinstance(rows, list) else []:
            if isinstance(row, dict) and row.get("conid"):
                return str(row["conid"])
        raise BrokerError(f"ibkr: no contract found for {symbol}")

    async def cancel_order(self, order_id: str) -> bool:
        self._require("trade")
        acct = await self._session()
        result = await self._request("DELETE", f"/iserver/account/{acct}/order/{order_id}")
        if not isinstance(result, dict) or "error" in result:
            return False
        return True

    def _to_order(self, row: dict[str, Any]) -> Order:
        raw_type = str(row.get("orderType") or "MKT").strip().lower()
        status = _STATUS.get(str(row.get("status") or "").replace(" ", "").lower(), OrderStatus.NEW)
        return Order(
            id=str(row.get("orderId") or ""),
            symbol=str(row.get("conid") or row.get("ticker") or ""),
            side=side_of(row.get("side")),
            quantity=as_float(row.get("totalSize"), 0.0) or 0.0,
            order_type=_TYPE.get(raw_type, OrderType.MARKET),
            time_in_force=TimeInForce.DAY,
            limit_price=as_float(row.get("price")),
            stop_price=as_float(row.get("auxPrice")),
            status=status,
            filled_quantity=as_float(row.get("filledQuantity"), 0.0) or 0.0,
            avg_fill_price=as_float(row.get("avgPrice")),
            submitted_at=str(row.get("lastExecutionTime") or ""),
            raw=row,
        )
