"""Tradier and Samco adapters driven through httpx.MockTransport.

No test reaches the network and none needs a live brokerage account. Each
adapter is checked for its honest not_configured state, its payload mapping,
its order-body shape, its permission gate and its vendor-error handling, and
the factory checks that both are registered only when a credential exists.
"""
from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest

from showme.brokers import factory as factory_mod
from showme.brokers.base import BrokerError, NotConfigured, NotSupported, OrderSide, OrderStatus, OrderType
from showme.brokers.credential_store import CredentialRecord
from showme.brokers.samco import SamcoBroker
from showme.brokers.tradier import TradierBroker


def _transport(routes: dict[tuple[str, str], Any], calls: list[httpx.Request]) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        for (method, suffix), body in routes.items():
            if request.method == method and request.url.path.endswith(suffix):
                if callable(body):
                    return body(request)
                return httpx.Response(200, json=body)
        return httpx.Response(599, json={"unrouted": f"{request.method} {request.url.path}"})

    return httpx.MockTransport(handler)


def _run(coro):
    return asyncio.run(coro)


TRADIER_SECRETS = {"access_token": "tradier-token", "account_id": "6YB12345"}
SAMCO_SECRETS = {"session_token": "samco-session"}


# ── Tradier ───────────────────────────────────────────────────────────────


def test_tradier_without_token_or_account_is_not_configured_and_sends_nothing():
    calls: list[httpx.Request] = []
    with pytest.raises(NotConfigured, match="access_token"):
        _run(TradierBroker(secrets={"account_id": "1"}, transport=_transport({}, calls)).account())
    with pytest.raises(NotConfigured, match="account_id"):
        _run(TradierBroker(secrets={"access_token": "t"}, transport=_transport({}, calls)).account())
    assert calls == []


def test_tradier_sends_the_bearer_token_and_maps_balances():
    calls: list[httpx.Request] = []
    routes = {
        ("GET", "/balances"): {
            "balances": {
                "total_equity": 25000.5,
                "total_cash": 10000,
                "cash": {"cash_available": 9000},
                "margin": {"stock_buying_power": 40000},
            }
        }
    }
    info = _run(TradierBroker(secrets=TRADIER_SECRETS, transport=_transport(routes, calls)).account())
    assert calls[0].headers["Authorization"] == "Bearer tradier-token"
    assert calls[0].url.path == "/v1/accounts/6YB12345/balances"
    assert info["equity"] == 25000.5
    assert info["cash"] == 10000
    assert info["buying_power"] == 40000
    assert info["currency"] == "USD"


def test_tradier_cash_account_buying_power_falls_back_to_cash_available():
    routes = {("GET", "/balances"): {"balances": {"total_equity": 5, "total_cash": 5, "cash": {"cash_available": 4}}}}
    info = _run(TradierBroker(secrets=TRADIER_SECRETS, transport=_transport(routes, [])).account())
    assert info["buying_power"] == 4


def test_tradier_empty_positions_string_is_an_empty_book_and_flat_rows_are_skipped():
    routes = {("GET", "/positions"): {"positions": "null"}}
    assert _run(TradierBroker(secrets=TRADIER_SECRETS, transport=_transport(routes, [])).list_positions()) == []

    routes = {
        ("GET", "/positions"): {
            "positions": {
                "position": [
                    {"symbol": "AAPL", "quantity": 10, "cost_basis": 1500.0, "id": 1},
                    {"symbol": "MSFT", "quantity": 0, "cost_basis": 0, "id": 2},
                    {"symbol": "TSLA", "quantity": -2, "cost_basis": -400.0, "id": 3},
                ]
            }
        }
    }
    rows = _run(TradierBroker(secrets=TRADIER_SECRETS, transport=_transport(routes, [])).list_positions())
    assert [p.symbol for p in rows] == ["AAPL", "TSLA"]
    assert rows[0].side == OrderSide.BUY and rows[0].quantity == 10
    assert rows[0].entry_price == 150.0
    assert rows[0].current_price is None and rows[0].unrealized_pnl is None
    assert rows[1].side == OrderSide.SELL and rows[1].quantity == 2


def test_tradier_single_position_object_and_orders_status_mapping():
    routes = {("GET", "/positions"): {"positions": {"position": {"symbol": "SPY", "quantity": 3, "cost_basis": 1200}}}}
    rows = _run(TradierBroker(secrets=TRADIER_SECRETS, transport=_transport(routes, [])).list_positions())
    assert len(rows) == 1 and rows[0].symbol == "SPY"

    routes = {
        ("GET", "/orders"): {
            "orders": {
                "order": [
                    {"id": 1, "symbol": "AAPL", "side": "buy", "quantity": 5, "type": "limit", "price": 100,
                     "status": "open", "duration": "day", "exec_quantity": 0, "create_date": "2026-11-30T14:00:00Z"},
                    {"id": 2, "symbol": "AAPL", "side": "sell_short", "quantity": 1, "type": "market",
                     "status": "filled", "exec_quantity": 1, "avg_fill_price": 99.5},
                    {"id": 3, "symbol": "MSFT", "side": "buy_to_cover", "quantity": 2, "type": "stop",
                     "stop": 300, "status": "canceled"},
                ]
            }
        }
    }
    broker = TradierBroker(secrets=TRADIER_SECRETS, transport=_transport(routes, []))
    open_orders = _run(broker.list_orders())
    assert [o.id for o in open_orders] == ["1"]
    assert open_orders[0].side == OrderSide.BUY and open_orders[0].order_type == OrderType.LIMIT
    closed = _run(broker.list_orders(status="closed"))
    assert {o.id for o in closed} == {"2", "3"}
    filled = next(o for o in closed if o.id == "2")
    assert filled.side == OrderSide.SELL and filled.status == OrderStatus.FILLED
    assert filled.avg_fill_price == 99.5
    cancelled = next(o for o in closed if o.id == "3")
    assert cancelled.side == OrderSide.BUY and cancelled.status == OrderStatus.CANCELLED


def test_tradier_no_orders_is_an_empty_list_not_an_error():
    routes = {("GET", "/orders"): {"orders": "null"}}
    assert _run(TradierBroker(secrets=TRADIER_SECRETS, transport=_transport(routes, [])).list_orders()) == []


def test_tradier_submit_builds_the_form_body_and_returns_the_order_id():
    calls: list[httpx.Request] = []
    routes = {("POST", "/orders"): {"order": {"id": 9001, "status": "ok"}}}
    broker = TradierBroker(secrets=TRADIER_SECRETS, permissions=("read", "trade"), transport=_transport(routes, calls))
    order = _run(broker.submit_order(symbol="aapl", side="buy", quantity=3, order_type="limit", limit_price=150.25))
    body = dict(httpx.QueryParams(calls[0].content.decode()))
    assert body["class"] == "equity"
    assert body["symbol"] == "AAPL"
    assert body["side"] == "buy"
    assert body["quantity"] == "3"
    assert body["type"] == "limit"
    assert body["duration"] == "day"
    assert body["price"] == "150.25"
    assert "stop" not in body
    assert order.id == "9001" and order.side == OrderSide.BUY


def test_tradier_submit_requires_trade_permission_and_prices_for_the_type():
    calls: list[httpx.Request] = []
    routes = {("POST", "/orders"): {"order": {"id": 1, "status": "ok"}}}
    read_only = TradierBroker(secrets=TRADIER_SECRETS, permissions=("read",), transport=_transport(routes, calls))
    with pytest.raises(NotSupported, match="trade"):
        _run(read_only.submit_order(symbol="AAPL", side="sell", quantity=1))
    assert calls == []

    trading = TradierBroker(secrets=TRADIER_SECRETS, permissions=("read", "trade"), transport=_transport(routes, calls))
    with pytest.raises(BrokerError, match="limit price"):
        _run(trading.submit_order(symbol="AAPL", side="sell", quantity=1, order_type="limit"))
    with pytest.raises(BrokerError, match="whole number"):
        _run(trading.submit_order(symbol="AAPL", side="sell", quantity=1.5))


def test_tradier_rejected_order_and_cancel_flags_are_reported_honestly():
    routes = {("POST", "/orders"): {"order": {"id": 5, "status": "rejected"}}}
    broker = TradierBroker(secrets=TRADIER_SECRETS, permissions=("trade",), transport=_transport(routes, []))
    with pytest.raises(BrokerError, match="not accepted"):
        _run(broker.submit_order(symbol="AAPL", side="buy", quantity=1))

    routes = {("DELETE", "/orders/77"): {"order": {"id": 77, "status": "ok"}}}
    broker = TradierBroker(secrets=TRADIER_SECRETS, permissions=("trade",), transport=_transport(routes, []))
    assert _run(broker.cancel_order("77")) is True
    routes = {("DELETE", "/orders/78"): {"order": {"id": 78, "status": "error"}}}
    broker = TradierBroker(secrets=TRADIER_SECRETS, permissions=("trade",), transport=_transport(routes, []))
    assert _run(broker.cancel_order("78")) is False


def test_tradier_vendor_401_is_an_error_not_an_empty_book():
    def unauthorised(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"fault": {"faultstring": "Invalid Access Token"}})

    routes = {("GET", "/balances"): unauthorised, ("GET", "/positions"): unauthorised}
    broker = TradierBroker(secrets=TRADIER_SECRETS, transport=_transport(routes, []))
    with pytest.raises(BrokerError, match="HTTP 401"):
        _run(broker.list_positions())
    status = _run(broker.connection_status())
    assert status["state"] == "error"


# ── Samco ─────────────────────────────────────────────────────────────────


def test_samco_without_session_token_is_not_configured_and_sends_nothing():
    calls: list[httpx.Request] = []
    with pytest.raises(NotConfigured, match="session_token"):
        _run(SamcoBroker(secrets={}, transport=_transport({}, calls)).account())
    assert calls == []


def test_samco_sends_the_session_header_and_maps_limits_to_available_margin():
    calls: list[httpx.Request] = []
    routes = {
        ("GET", "/limit/getLimits"): {
            "status": "Success",
            "equityLimit": {"netAvailableMargin": 12500.75, "marginUsed": 2000, "collateralMarginAgainstShares": 500},
        }
    }
    info = _run(SamcoBroker(secrets=SAMCO_SECRETS, transport=_transport(routes, calls)).account())
    assert calls[0].headers["x-session-token"] == "samco-session"
    assert info["cash"] == 12500.75
    assert info["buying_power"] == 12500.75
    assert info["used_margin"] == 2000
    assert info["equity"] is None
    assert info["currency"] == "INR"


def test_samco_not_success_is_an_error_but_no_data_is_an_empty_book():
    routes = {("GET", "/holding/getHoldings"): {"status": "Failure", "statusMessage": "Session expired"}}
    with pytest.raises(BrokerError, match="Session expired"):
        _run(SamcoBroker(secrets=SAMCO_SECRETS, transport=_transport(routes, [])).list_positions())

    routes = {("GET", "/holding/getHoldings"): {"status": "Failure", "statusMessage": "No data found"}}
    assert _run(SamcoBroker(secrets=SAMCO_SECRETS, transport=_transport(routes, [])).list_positions()) == []


def test_samco_holdings_map_to_positions_without_inventing_pnl():
    routes = {
        ("GET", "/holding/getHoldings"): {
            "status": "Success",
            "holdingDetails": [
                {"tradingSymbol": "SBIN-EQ", "exchange": "NSE", "holdingsQuantity": 20, "averagePrice": 600.0,
                 "lastTradedPrice": 650.0},
                {"tradingSymbol": "ITC-EQ", "exchange": "NSE", "holdingsQuantity": 0, "averagePrice": 400.0},
            ],
        }
    }
    rows = _run(SamcoBroker(secrets=SAMCO_SECRETS, transport=_transport(routes, [])).list_positions())
    assert [p.symbol for p in rows] == ["NSE:SBIN-EQ"]
    assert rows[0].quantity == 20 and rows[0].entry_price == 600.0 and rows[0].current_price == 650.0
    assert rows[0].unrealized_pnl is None


def test_samco_order_book_maps_status_and_side():
    routes = {
        ("GET", "/order/orderBook"): {
            "status": "Success",
            "orderBookDetails": [
                {"orderNumber": "A1", "tradingSymbol": "SBIN-EQ", "exchange": "NSE", "transactionType": "BUY",
                 "totalQuantity": 5, "orderType": "L", "orderPrice": 620.5, "orderStatus": "OPEN",
                 "filledQuantity": 0},
                {"orderNumber": "A2", "tradingSymbol": "SBIN-EQ", "exchange": "NSE", "transactionType": "SELL",
                 "totalQuantity": 5, "orderType": "MKT", "orderStatus": "COMPLETE", "filledQuantity": 5,
                 "averagePrice": 630.0},
            ],
        }
    }
    broker = SamcoBroker(secrets=SAMCO_SECRETS, transport=_transport(routes, []))
    open_orders = _run(broker.list_orders())
    assert [o.id for o in open_orders] == ["A1"]
    assert open_orders[0].side == OrderSide.BUY and open_orders[0].limit_price == 620.5
    filled = _run(broker.list_orders(status="closed"))
    assert filled[0].status == OrderStatus.FILLED and filled[0].avg_fill_price == 630.0


def test_samco_submit_body_and_cancel_query():
    calls: list[httpx.Request] = []
    routes = {
        ("POST", "/order/placeOrder"): {"status": "Success", "orderNumber": "O-42"},
        ("DELETE", "/order/cancelOrder"): {"status": "Success"},
    }
    broker = SamcoBroker(secrets=SAMCO_SECRETS, permissions=("trade",), transport=_transport(routes, calls))
    order = _run(broker.submit_order(symbol="NSE:SBIN-EQ", side="sell", quantity=4, order_type="stop_limit",
                                     limit_price=600, stop_price=601.5))
    body = json.loads(calls[0].content.decode())
    assert body["symbolName"] == "SBIN-EQ"
    assert body["exchange"] == "NSE"
    assert body["transactionType"] == "SELL"
    assert body["orderType"] == "SL"
    assert body["quantity"] == "4"
    assert body["price"] == "600.00"
    assert body["triggerPrice"] == "601.50"
    assert body["productType"] == "MIS"
    assert order.id == "O-42"
    assert _run(broker.cancel_order("O-42")) is True
    assert calls[-1].url.params["orderNumber"] == "O-42"


def test_samco_submit_needs_exchange_prefix_and_trade_permission():
    broker = SamcoBroker(secrets=SAMCO_SECRETS, permissions=("read",), transport=_transport({}, []))
    with pytest.raises(NotSupported):
        _run(broker.submit_order(symbol="NSE:SBIN-EQ", side="buy", quantity=1))
    trading = SamcoBroker(secrets=SAMCO_SECRETS, permissions=("trade",), transport=_transport({}, []))
    with pytest.raises(BrokerError, match="EXCHANGE:TRADINGSYMBOL"):
        _run(trading.submit_order(symbol="SBIN", side="buy", quantity=1))


def test_samco_rejected_placement_is_an_error_with_the_vendor_message():
    routes = {("POST", "/order/placeOrder"): {"status": "Failure", "statusMessage": "Insufficient funds"}}
    broker = SamcoBroker(secrets=SAMCO_SECRETS, permissions=("trade",), transport=_transport(routes, []))
    with pytest.raises(BrokerError, match="Insufficient funds"):
        _run(broker.submit_order(symbol="NSE:SBIN-EQ", side="buy", quantity=1))


# ── Registration ──────────────────────────────────────────────────────────


def test_tradier_and_samco_are_native_adapters_and_listed_in_the_catalog():
    assert factory_mod.NATIVE_ADAPTERS["tradier"] is TradierBroker
    assert factory_mod.NATIVE_ADAPTERS["samco"] is SamcoBroker
    factory_mod._ensure_catalog()
    ids = {entry.id: entry for entry in factory_mod._CATALOG.entries}
    assert ids["tradier"].adapter == "tradier"
    assert ids["samco"].adapter == "samco"


def test_tradier_and_samco_register_only_with_a_credential_record():
    assert all(not name.startswith(("tradier:", "samco:")) for name in factory_mod.list_brokers())
    for exchange_id, cls, secrets in (
        ("tradier", TradierBroker, TRADIER_SECRETS),
        ("samco", SamcoBroker, SAMCO_SECRETS),
    ):
        record = CredentialRecord(
            id=f"c-{exchange_id}-reg",
            exchange_id=exchange_id,
            account_label="test",
            permissions=("read",),
            created_at="2026-11-30T00:00:00Z",
        )
        name = factory_mod.register_credential(record, secrets)
        assert name == f"{exchange_id}:c-{exchange_id}-reg"
        assert isinstance(factory_mod.get_broker(name), cls)
        factory_mod.unregister_credential(record.id)
        assert name not in factory_mod.list_brokers()
