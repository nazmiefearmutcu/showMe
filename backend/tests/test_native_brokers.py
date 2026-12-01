"""Native broker adapters (IBKR Client Portal, Upstox, Angel One, Dhan, Fyers,
Shoonya) driven through httpx.MockTransport. No test reaches the network and no
test needs a live broker account.

Each adapter is checked for: its honest not_configured state, its payload
mapping (positions, balances, orders), its order-body shape, its permission gate
and its vendor-error handling. The factory tests check registration only happens
when a credential record exists, and that Kite Connect stays blocked.
"""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
import json
from collections.abc import Callable
from typing import Any

import httpx
import pytest

from showme.brokers import factory as factory_mod
from showme.brokers.base import (
    BrokerBlocked,
    BrokerError,
    NotConfigured,
    NotSupported,
    OrderSide,
    OrderStatus,
    OrderType,
)
from showme.brokers.credential_store import CredentialRecord
from showme.brokers.dhan import DhanBroker
from showme.brokers.fyers import FyersBroker
from showme.brokers.ibkr import IBKRBroker
from showme.brokers.angel_one import AngelOneBroker
from showme.brokers.shoonya import ShoonyaBroker
from showme.brokers.upstox import UpstoxBroker

Route = Any  # dict payload, or callable(request) -> httpx.Response


def _transport(routes: dict[tuple[str, str], Route], calls: list[httpx.Request]) -> httpx.MockTransport:
    """Route by (method, path suffix). An unrouted call answers 599 so a test fails loudly."""

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        for (method, suffix), body in routes.items():
            if request.method == method and request.url.path.endswith(suffix):
                if callable(body):
                    return body(request)
                return httpx.Response(200, json=body)
        return httpx.Response(599, json={"unrouted": f"{request.method} {request.url.path}"})

    return httpx.MockTransport(handler)


def _unreachable(_request: httpx.Request) -> httpx.Response:
    raise httpx.ConnectError("connection refused")


def _run(coro):
    return asyncio.run(coro)


# ── IBKR Client Portal ───────────────────────────────────────────────────


IBKR_SECRETS = {"account_id": "DU1234567"}


def test_ibkr_without_account_id_is_not_configured_and_sends_nothing():
    calls: list[httpx.Request] = []
    broker = IBKRBroker(secrets={}, transport=_transport({}, calls))
    with pytest.raises(NotConfigured, match="account_id"):
        _run(broker.account())
    assert calls == []


def test_ibkr_unreachable_gateway_is_an_explicit_not_configured_state():
    calls: list[httpx.Request] = []
    broker = IBKRBroker(secrets=IBKR_SECRETS, transport=httpx.MockTransport(_unreachable))
    with pytest.raises(NotConfigured, match="not reachable"):
        _run(broker.list_positions())
    status = _run(broker.connection_status())
    assert status["state"] == "not_configured"
    assert calls == []


def test_ibkr_reachable_but_not_logged_in_is_not_configured_never_empty_positions():
    routes = {("GET", "/iserver/auth/status"): {"authenticated": False, "connected": True}}
    broker = IBKRBroker(secrets=IBKR_SECRETS, transport=_transport(routes, []))
    with pytest.raises(NotConfigured, match="no authenticated session"):
        _run(broker.list_positions())


def test_ibkr_account_and_positions_map_the_portal_payloads():
    routes = {
        ("GET", "/iserver/auth/status"): {"authenticated": True},
        ("GET", "/portfolio/DU1234567/summary"): {
            "totalcashvalue": {"amount": 10000.5, "currency": "USD"},
            "netliquidation": {"amount": 12000},
            "buyingpower": {"amount": 40000},
            "unrealizedpnl": {"amount": 150.25},
        },
        ("GET", "/portfolio/DU1234567/positions/0"): [
            {"conid": 265598, "ticker": "AAPL", "position": 10, "avgCost": 180.0, "mktPrice": 190.0, "unrealizedPnl": 100.0},
            {"conid": 272093, "ticker": "MSFT", "position": 0},
            {"conid": 1, "ticker": "TSLA", "position": -3, "avgCost": 200.0, "mktPrice": 190.0, "unrealizedPnl": 30.0},
        ],
    }
    broker = IBKRBroker(secrets=IBKR_SECRETS, transport=_transport(routes, []))
    account = _run(broker.account())
    assert account["cash"] == 10000.5
    assert account["equity"] == 12000
    assert account["buying_power"] == 40000
    assert account["currency"] == "USD"
    positions = _run(broker.list_positions())
    assert [p.symbol for p in positions] == ["265598", "1"]  # zero row dropped
    assert positions[1].side == OrderSide.SELL and positions[1].quantity == 3


def test_ibkr_open_and_closed_order_filters():
    routes = {
        ("GET", "/iserver/auth/status"): {"authenticated": True},
        ("GET", "/iserver/account/orders"): {"orders": [
            {"orderId": "1", "conid": 265598, "side": "BUY", "totalSize": 5, "orderType": "Limit", "price": 100, "status": "Submitted"},
            {"orderId": "2", "conid": 265598, "side": "SELL", "totalSize": 2, "orderType": "Market", "status": "Filled", "avgPrice": 99.5, "filledQuantity": 2},
            {"orderId": "3", "conid": 265598, "side": "BUY", "totalSize": 1, "orderType": "Market", "status": "Cancelled"},
        ]},
    }
    broker = IBKRBroker(secrets=IBKR_SECRETS, transport=_transport(routes, []))
    open_orders = _run(broker.list_orders(status="open"))
    assert [o.id for o in open_orders] == ["1"]
    assert open_orders[0].order_type == OrderType.LIMIT and open_orders[0].status == OrderStatus.ACCEPTED
    closed = _run(broker.list_orders(status="closed"))
    assert {o.id for o in closed} == {"2", "3"}
    filled = next(o for o in closed if o.id == "2")
    assert filled.status == OrderStatus.FILLED and filled.avg_fill_price == 99.5


def test_ibkr_submit_resolves_the_conid_answers_the_confirmation_and_acks():
    bodies: list[dict[str, Any]] = []
    reply_count = {"n": 0}

    def submit(request: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json=[{"id": "reply-1", "message": ["Order will exceed margin"]}])

    def reply(_request: httpx.Request) -> httpx.Response:
        reply_count["n"] += 1
        return httpx.Response(200, json=[{"order_id": "9001", "order_status": "PreSubmitted"}])

    routes = {
        ("GET", "/iserver/auth/status"): {"authenticated": True},
        ("POST", "/iserver/secdef/search"): [{"conid": "265598", "symbol": "AAPL"}],
        ("POST", "/iserver/account/DU1234567/orders"): submit,
        ("POST", "/iserver/reply/reply-1"): reply,
    }
    broker = IBKRBroker(secrets=IBKR_SECRETS, permissions=("read", "trade"), transport=_transport(routes, []))
    order = _run(broker.submit_order(symbol="AAPL", side="buy", quantity=5, order_type="limit", limit_price=190))
    assert order.id == "9001"
    assert reply_count["n"] == 1
    sent = bodies[0]["orders"][0]
    assert sent["conid"] == 265598 and sent["side"] == "BUY" and sent["orderType"] == "LMT"
    assert sent["price"] == 190.0


def test_ibkr_submit_requires_the_trade_permission():
    broker = IBKRBroker(secrets=IBKR_SECRETS, permissions=("read",), transport=_transport({}, []))
    with pytest.raises(NotSupported, match="trade"):
        _run(broker.submit_order(symbol="265598", side="buy", quantity=1))


def test_ibkr_cancel_reports_true_on_ack_and_false_on_vendor_error():
    routes = {
        ("GET", "/iserver/auth/status"): {"authenticated": True},
        ("DELETE", "/iserver/account/DU1234567/order/42"): {"msg": "Request was submitted", "order_id": 42},
        ("DELETE", "/iserver/account/DU1234567/order/77"): {"error": "order not found"},
    }
    broker = IBKRBroker(secrets=IBKR_SECRETS, permissions=("read", "trade"), transport=_transport(routes, []))
    assert _run(broker.cancel_order("42")) is True
    assert _run(broker.cancel_order("77")) is False


def test_ibkr_close_position_sends_the_opposite_side():
    bodies: list[dict[str, Any]] = []

    def submit(request: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json=[{"order_id": "5", "order_status": "Submitted"}])

    routes = {
        ("GET", "/iserver/auth/status"): {"authenticated": True},
        ("GET", "/portfolio/DU1234567/positions/0"): [{"conid": 265598, "position": 4, "avgCost": 100, "mktPrice": 101}],
        ("POST", "/iserver/account/DU1234567/orders"): submit,
    }
    broker = IBKRBroker(secrets=IBKR_SECRETS, permissions=("read", "trade"), transport=_transport(routes, []))
    order = _run(broker.close_position("265598"))
    assert order.side == OrderSide.SELL
    assert bodies[0]["orders"][0]["side"] == "SELL"
    assert bodies[0]["orders"][0]["quantity"] == 4.0


def test_ibkr_transport_is_loopback_tolerant_only_for_localhost():
    local = IBKRBroker(secrets=IBKR_SECRETS)
    remote = IBKRBroker(secrets=IBKR_SECRETS, base_url="https://gateway.example.com/v1/api")
    assert local._client_kwargs().get("verify") is False
    assert "verify" not in remote._client_kwargs()


# ── Upstox ───────────────────────────────────────────────────────────────


UPSTOX_SECRETS = {"access_token": "tok-upstox"}


def test_upstox_without_token_is_not_configured_and_sends_nothing():
    calls: list[httpx.Request] = []
    broker = UpstoxBroker(secrets={}, transport=_transport({}, calls))
    with pytest.raises(NotConfigured, match="access_token"):
        _run(broker.account())
    assert calls == []


def test_upstox_sends_the_bearer_token_and_maps_funds():
    seen: list[httpx.Request] = []
    routes = {("GET", "/user/get-funds-and-margin"): {
        "status": "success",
        "data": {"equity": {"available_margin": 5000.0, "used_margin": 1200.0}},
    }}
    broker = UpstoxBroker(secrets=UPSTOX_SECRETS, transport=_transport(routes, seen))
    account = _run(broker.account())
    assert seen[0].headers["authorization"] == "Bearer tok-upstox"
    assert account["cash"] == 5000.0
    assert account["equity"] == 6200.0
    assert account["buying_power"] == 5000.0


def test_upstox_positions_use_the_instrument_key_and_skip_flat_rows():
    routes = {("GET", "/portfolio/short-term-positions"): {"status": "success", "data": [
        {"instrument_token": "NSE_EQ|INE002A01018", "trading_symbol": "RELIANCE", "quantity": 4,
         "average_price": 2400.0, "last_price": 2450.0, "pnl": 200.0},
        {"instrument_token": "NSE_EQ|INE040A01034", "trading_symbol": "HDFCBANK", "quantity": 0},
    ]}}
    broker = UpstoxBroker(secrets=UPSTOX_SECRETS, transport=_transport(routes, []))
    positions = _run(broker.list_positions())
    assert [(p.symbol, p.quantity) for p in positions] == [("NSE_EQ|INE002A01018", 4.0)]
    assert positions[0].unrealized_pnl == 200.0


def test_upstox_orders_open_filter_and_status_mapping():
    routes = {("GET", "/order/retrieve-all"): {"status": "success", "data": [
        {"order_id": "A1", "instrument_token": "NSE_EQ|X", "transaction_type": "BUY", "quantity": 1,
         "order_type": "LIMIT", "price": 10, "status": "open"},
        {"order_id": "A2", "instrument_token": "NSE_EQ|X", "transaction_type": "SELL", "quantity": 2,
         "order_type": "MARKET", "filled_quantity": 2, "average_price": 11, "status": "complete"},
    ]}}
    broker = UpstoxBroker(secrets=UPSTOX_SECRETS, transport=_transport(routes, []))
    assert [o.id for o in _run(broker.list_orders(status="open"))] == ["A1"]
    done = _run(broker.list_orders(status="closed"))
    assert done[0].status == OrderStatus.FILLED and done[0].avg_fill_price == 11.0


def test_upstox_submit_builds_the_order_body_and_rejects_non_keys():
    bodies: list[dict[str, Any]] = []

    def place(request: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json={"status": "success", "data": {"order_id": "240101000001"}})

    routes = {("POST", "/order/place"): place}
    broker = UpstoxBroker(secrets=UPSTOX_SECRETS, permissions=("read", "trade"), transport=_transport(routes, []))
    order = _run(broker.submit_order(symbol="NSE_EQ|INE002A01018", side="buy", quantity=3))
    assert order.id == "240101000001"
    body = bodies[0]
    assert body["instrument_token"] == "NSE_EQ|INE002A01018"
    assert body["transaction_type"] == "BUY" and body["order_type"] == "MARKET"
    assert body["quantity"] == 3 and body["product"] == "D"
    with pytest.raises(BrokerError, match="instrument key"):
        _run(broker.submit_order(symbol="RELIANCE", side="buy", quantity=1))
    with pytest.raises(BrokerError, match="whole number"):
        _run(broker.submit_order(symbol="NSE_EQ|X", side="buy", quantity=1.5))


def test_upstox_vendor_401_is_an_error_not_an_empty_book():
    routes = {("GET", "/portfolio/short-term-positions"): lambda r: httpx.Response(401, json={"errors": ["token expired"]})}
    broker = UpstoxBroker(secrets=UPSTOX_SECRETS, transport=_transport(routes, []))
    with pytest.raises(BrokerError, match="HTTP 401"):
        _run(broker.list_positions())


def test_upstox_cancel_returns_success_flag():
    routes = {("DELETE", "/order/cancel"): {"status": "success", "data": {"order_id": "A1"}}}
    broker = UpstoxBroker(secrets=UPSTOX_SECRETS, permissions=("read", "trade"), transport=_transport(routes, []))
    assert _run(broker.cancel_order("A1")) is True


# ── Angel One SmartAPI ───────────────────────────────────────────────────


ANGEL_SECRETS = {"api_key": "key-angel", "access_token": "jwt-angel"}


def test_angel_one_missing_jwt_is_not_configured():
    broker = AngelOneBroker(secrets={"api_key": "k"}, transport=_transport({}, []))
    with pytest.raises(NotConfigured, match="access_token"):
        _run(broker.account())


def test_angel_one_envelope_false_is_an_error_with_the_vendor_message():
    routes = {("GET", "/getRMS"): {"status": False, "message": "Invalid Token", "errorcode": "AG8001", "data": None}}
    broker = AngelOneBroker(secrets=ANGEL_SECRETS, transport=_transport(routes, []))
    with pytest.raises(BrokerError, match="Invalid Token"):
        _run(broker.account())


def test_angel_one_sends_the_smartapi_headers_and_maps_funds():
    seen: list[httpx.Request] = []
    routes = {("GET", "/getRMS"): {"status": True, "data": {"availablecash": "2500.50", "net": "8000"}}}
    broker = AngelOneBroker(secrets=ANGEL_SECRETS, transport=_transport(routes, seen))
    account = _run(broker.account())
    assert seen[0].headers["x-privatekey"] == "key-angel"
    assert seen[0].headers["authorization"] == "Bearer jwt-angel"
    assert seen[0].headers["x-usertype"] == "USER"
    assert account["cash"] == 2500.5 and account["equity"] == 8000.0


def test_angel_one_positions_key_carries_exchange_token_and_symbol():
    routes = {("GET", "/getPosition"): {"status": True, "data": [
        {"exchange": "NSE", "symboltoken": "3045", "tradingsymbol": "SBIN-EQ", "netqty": "10",
         "averageprice": "600", "ltp": "620", "unrealised": "200", "realised": "0"},
    ]}}
    broker = AngelOneBroker(secrets=ANGEL_SECRETS, transport=_transport(routes, []))
    positions = _run(broker.list_positions())
    assert positions[0].symbol == "NSE|3045|SBIN-EQ"
    assert positions[0].quantity == 10.0 and positions[0].unrealized_pnl == 200.0


def test_angel_one_orders_and_submit_validate_the_three_part_key():
    bodies: list[dict[str, Any]] = []

    def place(request: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json={"status": True, "data": {"orderid": "2401010000001"}})

    routes = {
        ("GET", "/getOrderBook"): {"status": True, "data": [
            {"orderid": "O1", "exchange": "NSE", "symboltoken": "3045", "tradingsymbol": "SBIN-EQ",
             "transactiontype": "BUY", "quantity": "1", "ordertype": "LIMIT", "price": "600", "status": "open"},
            {"orderid": "O2", "exchange": "NSE", "symboltoken": "3045", "tradingsymbol": "SBIN-EQ",
             "transactiontype": "BUY", "quantity": "1", "ordertype": "MARKET", "status": "rejected"},
        ]},
        ("POST", "/placeOrder"): place,
    }
    broker = AngelOneBroker(secrets=ANGEL_SECRETS, permissions=("read", "trade"), transport=_transport(routes, []))
    assert [o.id for o in _run(broker.list_orders(status="open"))] == ["O1"]
    order = _run(broker.submit_order(symbol="NSE|3045|SBIN-EQ", side="buy", quantity=2))
    assert order.id == "2401010000001"
    assert bodies[0]["tradingsymbol"] == "SBIN-EQ" and bodies[0]["symboltoken"] == "3045"
    assert bodies[0]["quantity"] == "2" and bodies[0]["variety"] == "NORMAL"
    with pytest.raises(BrokerError, match="EXCHANGE\\|SYMBOLTOKEN"):
        _run(broker.submit_order(symbol="SBIN-EQ", side="buy", quantity=1))


# ── Dhan ─────────────────────────────────────────────────────────────────


DHAN_SECRETS = {"client_id": "1100000001", "access_token": "tok-dhan"}


def test_dhan_funds_positions_and_closed_rows():
    routes = {
        ("GET", "/fundlimit"): {"availabelBalance": 15000.0, "withdrawableBalance": 14000.0},
        ("GET", "/positions"): [
            {"exchangeSegment": "NSE_EQ", "securityId": "1333", "positionType": "LONG", "netQty": 5,
             "costPrice": 800, "ltp": 820, "unrealizedProfit": 100, "realizedProfit": 0},
            {"exchangeSegment": "NSE_EQ", "securityId": "2885", "positionType": "CLOSED", "netQty": 0},
        ],
    }
    broker = DhanBroker(secrets=DHAN_SECRETS, transport=_transport(routes, []))
    account = _run(broker.account())
    assert account["cash"] == 15000.0 and account["equity"] is None
    positions = _run(broker.list_positions())
    assert [p.symbol for p in positions] == ["NSE_EQ:1333"]


def test_dhan_submit_body_and_cancel():
    bodies: list[dict[str, Any]] = []

    def place(request: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json={"orderId": "112111182198", "orderStatus": "TRANSIT"})

    routes = {
        ("POST", "/orders"): place,
        ("DELETE", "/orders/112111182198"): {"orderId": "112111182198", "orderStatus": "CANCELLED"},
    }
    broker = DhanBroker(secrets=DHAN_SECRETS, permissions=("read", "trade"), transport=_transport(routes, []))
    order = _run(broker.submit_order(symbol="NSE_EQ:1333", side="sell", quantity=5, order_type="limit", limit_price=820))
    assert order.id == "112111182198" and order.status == OrderStatus.NEW
    assert bodies[0]["securityId"] == "1333" and bodies[0]["exchangeSegment"] == "NSE_EQ"
    assert bodies[0]["transactionType"] == "SELL" and bodies[0]["orderType"] == "LIMIT"
    assert _run(broker.cancel_order("112111182198")) is True


def test_dhan_orders_status_mapping():
    routes = {("GET", "/orders"): [
        {"orderId": "1", "orderStatus": "PENDING", "transactionType": "BUY", "quantity": 1, "orderType": "MARKET"},
        {"orderId": "2", "orderStatus": "TRADED", "transactionType": "BUY", "quantity": 1, "orderType": "MARKET", "averageTradedPrice": 5},
    ]}
    broker = DhanBroker(secrets=DHAN_SECRETS, transport=_transport(routes, []))
    assert [o.id for o in _run(broker.list_orders(status="open"))] == ["1"]
    assert _run(broker.list_orders(status="closed"))[0].avg_fill_price == 5.0


# ── Fyers ────────────────────────────────────────────────────────────────


FYERS_SECRETS = {"app_id": "ABCD1234-100", "access_token": "tok-fyers"}


def test_fyers_auth_header_and_funds_by_title():
    seen: list[httpx.Request] = []
    routes = {("GET", "/funds"): {"s": "ok", "fund_limit": [
        {"id": 1, "title": "Total Balance", "equityAmount": 20000},
        {"id": 10, "title": "Available Balance", "equityAmount": 9000},
    ]}}
    broker = FyersBroker(secrets=FYERS_SECRETS, transport=_transport(routes, seen))
    account = _run(broker.account())
    assert seen[0].headers["authorization"] == "ABCD1234-100:tok-fyers"
    assert account["cash"] == 9000 and account["equity"] == 20000


def test_fyers_not_ok_payload_is_an_error_not_empty_positions():
    routes = {("GET", "/positions"): {"s": "error", "code": -16, "message": "Invalid token"}}
    broker = FyersBroker(secrets=FYERS_SECRETS, transport=_transport(routes, []))
    with pytest.raises(BrokerError, match="Invalid token"):
        _run(broker.list_positions())


def test_fyers_positions_orders_and_submit():
    bodies: list[dict[str, Any]] = []

    def place(request: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json={"s": "ok", "id": "24010100000001", "message": "Order submitted"})

    routes = {
        ("GET", "/positions"): {"s": "ok", "netPositions": [
            {"symbol": "NSE:SBIN-EQ", "netQty": -3, "avgPrice": 600, "ltp": 590, "pl": 30},
        ]},
        ("GET", "/orders"): {"s": "ok", "orderBook": [
            {"id": "o1", "symbol": "NSE:SBIN-EQ", "qty": 1, "side": 1, "type": 1, "status": 6, "limitPrice": 500},
            {"id": "o2", "symbol": "NSE:SBIN-EQ", "qty": 1, "side": -1, "type": 2, "status": 2, "filledQty": 1, "tradedPrice": 599},
            {"id": "o3", "symbol": "NSE:SBIN-EQ", "qty": 1, "side": 1, "type": 2, "status": 1},
        ]},
        ("POST", "/orders/sync"): place,
    }
    broker = FyersBroker(secrets=FYERS_SECRETS, permissions=("read", "trade"), transport=_transport(routes, []))
    positions = _run(broker.list_positions())
    assert positions[0].side == OrderSide.SELL and positions[0].quantity == 3.0
    assert [o.id for o in _run(broker.list_orders(status="open"))] == ["o1"]
    closed = {o.id: o for o in _run(broker.list_orders(status="closed"))}
    assert closed["o2"].status == OrderStatus.FILLED and closed["o3"].status == OrderStatus.CANCELLED
    order = _run(broker.submit_order(symbol="NSE:SBIN-EQ", side="sell", quantity=1))
    assert order.id == "24010100000001"
    assert bodies[0]["side"] == -1 and bodies[0]["type"] == 2 and bodies[0]["qty"] == 1


# ── Shoonya (Finvasia) ───────────────────────────────────────────────────


SHOONYA_SECRETS = {"user_id": "FA12345", "susertoken": "sess-shoonya"}


def _form(request: httpx.Request) -> dict[str, Any]:
    from urllib.parse import parse_qs

    fields = parse_qs(request.content.decode())
    return {"jKey": fields["jKey"][0], "jData": json.loads(fields["jData"][0])}


def test_shoonya_form_payload_carries_the_session_and_limits_map_to_cash():
    seen: list[httpx.Request] = []

    def limits(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"stat": "Ok", "cash": "4321.10", "payin": "0"})

    broker = ShoonyaBroker(secrets=SHOONYA_SECRETS, transport=_transport({("POST", "/Limits"): limits}, []))
    account = _run(broker.account())
    sent = _form(seen[0])
    assert sent["jKey"] == "sess-shoonya" and sent["jData"]["uid"] == "FA12345"
    assert account["cash"] == 4321.1


def test_shoonya_not_ok_is_an_error_not_an_empty_position_book():
    routes = {("POST", "/PositionBook"): {"stat": "Not_Ok", "emsg": "Session Expired"}}
    broker = ShoonyaBroker(secrets=SHOONYA_SECRETS, transport=_transport(routes, []))
    with pytest.raises(BrokerError, match="Session Expired"):
        _run(broker.list_positions())


def test_shoonya_orders_positions_submit_and_cancel():
    bodies: list[dict[str, Any]] = []

    def place(request: httpx.Request) -> httpx.Response:
        bodies.append(_form(request)["jData"])
        return httpx.Response(200, json={"stat": "Ok", "norenordno": "24010100000099"})

    routes = {
        ("POST", "/OrderBook"): [
            {"norenordno": "11", "exch": "NSE", "tsym": "SBIN-EQ", "trantype": "B", "qty": "2", "prctyp": "LMT", "prc": "600", "status": "OPEN"},
            {"norenordno": "12", "exch": "NSE", "tsym": "SBIN-EQ", "trantype": "S", "qty": "2", "prctyp": "MKT", "fillshares": "2", "avgprc": "601", "status": "COMPLETE"},
        ],
        ("POST", "/PositionBook"): [{"exch": "NSE", "tsym": "SBIN-EQ", "netqty": "5", "netavgprc": "600", "lp": "605", "urmtom": "25"}],
        ("POST", "/PlaceOrder"): place,
        ("POST", "/CancelOrder"): {"stat": "Ok", "result": "11"},
    }
    broker = ShoonyaBroker(secrets=SHOONYA_SECRETS, permissions=("read", "trade"), transport=_transport(routes, []))
    assert [o.id for o in _run(broker.list_orders(status="open"))] == ["11"]
    assert _run(broker.list_orders(status="closed"))[0].avg_fill_price == 601.0
    assert _run(broker.list_positions())[0].symbol == "NSE:SBIN-EQ"
    order = _run(broker.submit_order(symbol="NSE:SBIN-EQ", side="buy", quantity=1, order_type="limit", limit_price=600))
    assert order.id == "24010100000099"
    assert bodies[0]["tsym"] == "SBIN-EQ" and bodies[0]["trantype"] == "B" and bodies[0]["prctyp"] == "LMT"
    assert _run(broker.cancel_order("11")) is True


# ── factory registration, states and probes ──────────────────────────────


@pytest.fixture(autouse=True)
def _isolate_factory_registry():
    snap_reg = dict(factory_mod._REGISTRY)
    snap_dyn = dict(factory_mod._DYNAMIC)
    snap_live = dict(factory_mod._LIVE)
    yield
    factory_mod._REGISTRY.clear()
    factory_mod._REGISTRY.update(snap_reg)
    factory_mod._DYNAMIC.clear()
    factory_mod._DYNAMIC.update(snap_dyn)
    factory_mod._LIVE.clear()
    factory_mod._LIVE.update(snap_live)


@pytest.fixture
def native_transport(monkeypatch: pytest.MonkeyPatch) -> Callable[[dict[tuple[str, str], Route]], list[httpx.Request]]:
    """Install a route table as the factory's native transport for one test."""
    calls: list[httpx.Request] = []

    def install(routes: dict[tuple[str, str], Route]) -> list[httpx.Request]:
        monkeypatch.setattr(factory_mod, "_native_transport", _transport(routes, calls))
        return calls

    return install


def _record(credential_id: str, exchange_id: str, permissions: tuple[str, ...] = ("read",)) -> CredentialRecord:
    return CredentialRecord(
        id=credential_id,
        exchange_id=exchange_id,
        account_label="test",
        permissions=permissions,
        created_at="2026-01-01T00:00:00+00:00",
    )


def test_registration_happens_only_when_a_credential_exists():
    assert "upstox:c-none" not in factory_mod.list_brokers()
    assert all(not name.startswith("upstox:") for name in factory_mod.list_brokers())
    name = factory_mod.register_credential(_record("c-up1", "upstox"), {"access_token": "t"})
    assert name == "upstox:c-up1"
    assert isinstance(factory_mod.get_broker(name), UpstoxBroker)
    assert name in factory_mod.list_brokers()
    factory_mod.unregister_credential("c-up1")
    assert name not in factory_mod.list_brokers()


def test_each_native_adapter_is_built_from_its_credential_record():
    cases = {
        "ibkr": (IBKRBroker, {"account_id": "DU1"}),
        "upstox": (UpstoxBroker, {"access_token": "t"}),
        "angel-one": (AngelOneBroker, {"api_key": "k", "access_token": "j"}),
        "dhan": (DhanBroker, {"client_id": "1", "access_token": "t"}),
        "fyers": (FyersBroker, {"app_id": "A-100", "access_token": "t"}),
        "shoonya": (ShoonyaBroker, {"user_id": "u", "susertoken": "s"}),
    }
    for exchange_id, (cls, secrets) in cases.items():
        name = factory_mod.register_credential(_record(f"c-{exchange_id}", exchange_id, ("read", "trade")), secrets)
        broker = factory_mod.get_broker(name)
        assert isinstance(broker, cls), exchange_id
        assert broker._permissions == ("read", "trade")


def test_kite_connect_stays_blocked_and_is_never_registered():
    with pytest.raises(BrokerBlocked, match="paid developer subscription"):
        factory_mod.register_credential(_record("c-kite", "kite"), {"api_key": "k", "access_token": "t"})
    assert not any(name.startswith("kite") for name in factory_mod.list_brokers())


def test_adapter_states_show_not_configured_and_blocked_without_network():
    states = {row["exchange_id"]: row for row in factory_mod.adapter_states()}
    assert states["upstox"]["state"] == "not_configured"
    assert states["kite"]["state"] == "blocked"
    assert "paid developer subscription" in states["kite"]["detail"]
    factory_mod.register_credential(_record("c-up2", "upstox"), {"access_token": "t"})
    states = {row["exchange_id"]: row for row in factory_mod.adapter_states()}
    assert states["upstox"]["state"] == "configured"


def test_probe_reports_connected_and_error_rows(native_transport):
    native_transport({("GET", "/user/get-funds-and-margin"): {"status": "success", "data": {"equity": {"available_margin": 1, "used_margin": 0}}}})
    factory_mod.register_credential(_record("c-up3", "upstox"), {"access_token": "t"})
    rows = _run(factory_mod.probe_native_adapters())
    assert rows == [{"name": "upstox:c-up3", "exchange_id": "upstox", "state": "connected", "detail": "live account call answered"}]

    native_transport({("GET", "/user/get-funds-and-margin"): lambda r: httpx.Response(401, json={"errors": []})})
    factory_mod.unregister_credential("c-up3")
    factory_mod.register_credential(_record("c-up4", "upstox"), {"access_token": "t"})
    rows = _run(factory_mod.probe_native_adapters())
    assert rows[0]["state"] == "error" and "HTTP 401" in rows[0]["detail"]


def test_probe_reports_not_configured_when_the_gateway_is_down(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(factory_mod, "_native_transport", httpx.MockTransport(_unreachable))
    factory_mod.register_credential(_record("c-ib1", "ibkr"), {"account_id": "DU9"})
    rows = _run(factory_mod.probe_native_adapters())
    assert rows[0]["state"] == "not_configured"
    assert "not reachable" in rows[0]["detail"]


# ── AIM: native adapters appear as states and live open orders ───────────


def test_aim_reports_native_adapter_states_and_their_live_open_orders(monkeypatch: pytest.MonkeyPatch):
    import showme.engine.services.order_history as order_history
    from showme.engine.functions.trade._funcs import AIMFunction

    monkeypatch.setattr(order_history, "list_orders", lambda **_kw: [])
    monkeypatch.setattr(factory_mod, "_native_transport", _transport({
        ("GET", "/user/get-funds-and-margin"): {"status": "success", "data": {"equity": {"available_margin": 1, "used_margin": 0}}},
        ("GET", "/order/retrieve-all"): {"status": "success", "data": [
            {"order_id": "UP-1", "instrument_token": "NSE_EQ|INE002A01018", "transaction_type": "BUY",
             "quantity": 2, "order_type": "LIMIT", "price": 2400, "status": "open"},
        ]},
    }, []))
    name = factory_mod.register_credential(_record("c-aim-up", "upstox"), {"access_token": "t"})

    fn = AIMFunction()
    fn.deps = SimpleNamespace()
    res = _run(fn.execute())

    assert name in res.data["brokers_online"]
    states = {row["exchange_id"]: row for row in res.data["adapter_states"]}
    assert states["upstox"]["state"] == "connected"
    assert states["ibkr"]["state"] == "not_configured"
    assert states["kite"]["state"] == "blocked"
    open_rows = [r for r in res.data["rows"] if r.get("order_id") == "UP-1"]
    assert open_rows and open_rows[0]["confirmed_open"] is True
