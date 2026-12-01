"""Kotak Neo, ICICI Breeze, IIFL XTS, Motilal Oswal, Groww and Saxo adapters.

Every adapter is driven through httpx.MockTransport, so no test reaches the network
and none needs a live brokerage account. Each one is checked for its not_configured
state, its request shape (headers, signed body, form payload), its payload mapping,
its refusal of symbols it cannot resolve, and its vendor-error handling. The factory
tests check that each adapter is registered only when a credential record exists.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
from typing import Any
from urllib.parse import parse_qs

import httpx
import pytest

from showme.brokers import factory as factory_mod
from showme.brokers.base import (
    BrokerError,
    NotConfigured,
    NotSupported,
    OrderSide,
    OrderStatus,
    TimeInForce,
)
from showme.brokers.credential_store import CredentialRecord
from showme.brokers.groww import GrowwBroker, checksum_for
from showme.brokers.icici_breeze import ICICIBreezeBroker, breeze_checksum
from showme.brokers.iifl_xts import IIFLXTSBroker
from showme.brokers.kotak import KotakBroker
from showme.brokers.motilal import MotilalBroker
from showme.brokers.saxo import SaxoBroker


def _transport(routes: dict[tuple[str, str], Any], calls: list[httpx.Request]) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        for key, body in routes.items():
            # A bare path key matches any method; a (method, path) tuple matches one.
            method, suffix = key if isinstance(key, tuple) else ("*", key)
            if method in ("*", request.method) and request.url.path.endswith(suffix):
                if callable(body):
                    return body(request)
                if body is None:
                    return httpx.Response(200)
                return httpx.Response(200, json=body)
        return httpx.Response(599, json={"unrouted": f"{request.method} {request.url.path}"})

    return httpx.MockTransport(handler)


def _run(coro):
    return asyncio.run(coro)


def _form(request: httpx.Request) -> dict[str, Any]:
    fields = parse_qs(request.content.decode("utf-8"))
    return json.loads(fields["jData"][0])


def _json(request: httpx.Request) -> dict[str, Any]:
    return json.loads(request.content.decode("utf-8"))


KOTAK_SECRETS = {
    "auth_token": "kt-auth",
    "sid": "kt-sid",
    "base_url": "https://cis.kotaksecurities.com",
}
BREEZE_SECRETS = {"api_key": "app-key", "api_secret": "app-secret", "session_token": "sess"}
IIFL_SECRETS = {"api_key": "xts-app", "api_secret": "xts-secret"}
MOTILAL_SECRETS = {
    "api_key": "AK",
    "api_secret": "SEC",
    "access_token": "ATOK",
    "user_id": "UID",
}
GROWW_SECRETS = {"api_key": "groww-key", "api_secret": "groww-secret"}
SAXO_SECRETS = {"access_token": "saxo-token"}


# ── Kotak Neo ─────────────────────────────────────────────────────────────


def test_kotak_missing_session_is_not_configured_and_sends_nothing():
    calls: list[httpx.Request] = []
    with pytest.raises(NotConfigured, match="auth_token"):
        _run(KotakBroker(secrets={"sid": "s", "base_url": "https://x.example"}, transport=_transport({}, calls)).account())
    assert calls == []


def test_kotak_refuses_a_plain_http_base_url_before_sending_anything():
    calls: list[httpx.Request] = []
    broker = KotakBroker(
        secrets={**KOTAK_SECRETS, "base_url": "http://insecure.example"}, transport=_transport({}, calls),
    )
    with pytest.raises(NotConfigured, match="base_url"):
        _run(broker.account())
    assert calls == []


def test_kotak_limits_post_the_jdata_form_and_map_available_margin():
    calls: list[httpx.Request] = []
    routes = {
        ("POST", "/quick/user/limits"): {
            "stat": "Ok",
            "data": {"CollateralValue": "1000", "RmsPayInAmt": "200", "RmsPayOutAmt": "50",
                     "Collateral": "0", "MarginUsed": "300"},
        }
    }
    info = _run(KotakBroker(secrets=KOTAK_SECRETS, transport=_transport(routes, calls)).account())
    assert calls[0].headers["Auth"] == "kt-auth"
    assert calls[0].headers["Sid"] == "kt-sid"
    assert _form(calls[0]) == {"seg": "ALL", "exch": "ALL", "prod": "ALL"}
    assert info["buying_power"] == 1150
    assert info["equity"] == 1450
    assert info["currency"] == "INR"


def test_kotak_positions_net_the_legs_and_skip_flat_rows():
    routes = {
        ("GET", "/quick/user/positions"): {
            "stat": "Ok",
            "data": [
                {"trdSym": "RELIANCE-EQ", "exSeg": "nse_cm", "flBuyQty": "10", "cfBuyQty": "0",
                 "flSellQty": "4", "cfSellQty": "0", "buyAmt": "25000", "sellAmt": "10800", "ltp": "2600"},
                {"trdSym": "FLAT-EQ", "exSeg": "nse_cm", "flBuyQty": "1", "flSellQty": "1",
                 "buyAmt": "100", "sellAmt": "100", "ltp": "100"},
            ],
        }
    }
    rows = _run(KotakBroker(secrets=KOTAK_SECRETS, transport=_transport(routes, [])).list_positions())
    assert len(rows) == 1
    pos = rows[0]
    assert pos.symbol == "NSE:RELIANCE-EQ"
    assert pos.side == OrderSide.BUY
    assert pos.quantity == 6
    assert pos.entry_price == 2500
    assert pos.unrealized_pnl == 1400


def test_kotak_no_data_reply_is_an_empty_book_but_other_not_ok_is_an_error():
    empty = {"stat": "Not_Ok", "emsg": "Error: No data"}
    rows = _run(KotakBroker(
        secrets=KOTAK_SECRETS, transport=_transport({("GET", "/quick/user/positions"): empty}, []),
    ).list_positions())
    assert rows == []
    broken = {"stat": "Not_Ok", "emsg": "Session expired"}
    with pytest.raises(BrokerError, match="Session expired"):
        _run(KotakBroker(
            secrets=KOTAK_SECRETS, transport=_transport({("GET", "/quick/user/orders"): broken}, []),
        ).list_orders())


def test_kotak_submit_uses_the_psymbol_and_refuses_trading_symbols():
    calls: list[httpx.Request] = []
    routes = {("POST", "/quick/order/rule/ms/place"): {"stat": "Ok", "nOrdNo": "K77"}}
    broker = KotakBroker(secrets=KOTAK_SECRETS, permissions=("read", "trade"), transport=_transport(routes, calls))
    order = _run(broker.submit_order(
        symbol="NSE:11536", side="buy", quantity=3, order_type="limit", limit_price=2500.5,
    ))
    body = _form(calls[0])
    assert body["ts"] == "11536"
    assert body["es"] == "nse_cm"
    assert body["tt"] == "B"
    assert body["pt"] == "L"
    assert body["pr"] == "2500.50"
    assert body["qt"] == "3"
    assert body["os"] == "NEOTRADEAPI"
    assert order.id == "K77"
    with pytest.raises(NotSupported, match="pSymbol"):
        _run(broker.submit_order(symbol="NSE:RELIANCE-EQ", side="buy", quantity=1))


def test_kotak_submit_needs_the_trade_permission():
    broker = KotakBroker(secrets=KOTAK_SECRETS, permissions=("read",), transport=_transport({}, []))
    with pytest.raises(NotSupported, match="trade"):
        _run(broker.submit_order(symbol="NSE:11536", side="buy", quantity=1))


def test_kotak_orders_map_status_and_filter_open():
    routes = {
        ("GET", "/quick/user/orders"): {
            "stat": "Ok",
            "data": [
                {"nOrdNo": "K1", "trdSym": "TCS-EQ", "exSeg": "nse_cm", "tt": "B", "pt": "L", "qt": "2",
                 "pr": "3500", "ordSt": "open", "fldQty": "0"},
                {"nOrdNo": "K2", "trdSym": "TCS-EQ", "exSeg": "nse_cm", "tt": "S", "pt": "MKT", "qt": "2",
                 "ordSt": "complete", "fldQty": "2", "avgPr": "3510"},
            ],
        }
    }
    broker = KotakBroker(secrets=KOTAK_SECRETS, transport=_transport(routes, []))
    open_orders = _run(broker.list_orders())
    assert [o.id for o in open_orders] == ["K1"]
    assert open_orders[0].status == OrderStatus.ACCEPTED
    closed = _run(broker.list_orders(status="closed"))
    assert [o.id for o in closed] == ["K2"]
    assert closed[0].status == OrderStatus.FILLED
    assert closed[0].avg_fill_price == 3510


# ── ICICI Direct (Breeze) ─────────────────────────────────────────────────


def test_breeze_checksum_is_sha256_of_timestamp_body_and_secret():
    ts = "2026-11-30T05:00:00.000Z"
    body = b'{"a":1}'
    assert breeze_checksum(ts, body, "sec") == hashlib.sha256(ts.encode() + body + b"sec").hexdigest()


def test_breeze_signs_the_exact_body_it_sends():
    calls: list[httpx.Request] = []
    routes = {"/funds": {"Success": {"total_bank_balance": "5000", "unallocated_balance": "1200"}, "Status": 200, "Error": None}}
    info = _run(ICICIBreezeBroker(secrets=BREEZE_SECRETS, transport=_transport(routes, calls)).account())
    req = calls[0]
    ts = req.headers["X-Timestamp"]
    assert req.headers["X-AppKey"] == "app-key"
    assert req.headers["X-SessionToken"] == "sess"
    assert req.headers["X-Checksum"] == "token " + hashlib.sha256(
        ts.encode() + req.content + b"app-secret",
    ).hexdigest()
    assert ts.endswith(".000Z")
    assert info["cash"] == 1200
    assert info["equity"] == 5000


def test_breeze_envelope_error_is_an_error_not_an_empty_book():
    routes = {"/portfoliopositions": {"Success": None, "Status": 500, "Error": "Session expired"}}
    with pytest.raises(BrokerError, match="Session expired"):
        _run(ICICIBreezeBroker(secrets=BREEZE_SECRETS, transport=_transport(routes, [])).list_positions())


def test_breeze_positions_sign_by_action_and_skip_flat_rows():
    routes = {
        "/portfoliopositions": {
            "Success": [
                {"stock_code": "ITC", "exchange_code": "NSE", "quantity": "100", "action": "sell",
                 "average_price": "400", "ltp": "410", "pnl": "-1000"},
                {"stock_code": "FLAT", "exchange_code": "NSE", "quantity": "0", "action": "buy"},
            ],
            "Status": 200,
            "Error": None,
        }
    }
    rows = _run(ICICIBreezeBroker(secrets=BREEZE_SECRETS, transport=_transport(routes, [])).list_positions())
    assert len(rows) == 1
    assert rows[0].symbol == "NSE:ITC"
    assert rows[0].side == OrderSide.SELL
    assert rows[0].quantity == 100


def test_breeze_submit_then_cancel_uses_the_exchange_seen_in_session():
    calls: list[httpx.Request] = []
    routes = {
        ("POST", "/order"): {"Success": {"order_id": "BZ1"}, "Status": 200, "Error": None},
        ("DELETE", "/order"): {"Success": {"order_id": "BZ1"}, "Status": 200, "Error": None},
    }
    broker = ICICIBreezeBroker(secrets=BREEZE_SECRETS, permissions=("read", "trade"), transport=_transport(routes, calls))
    order = _run(broker.submit_order(symbol="NSE:ITC", side="buy", quantity=10, order_type="market"))
    assert order.id == "BZ1"
    post = next(c for c in calls if c.method == "POST")
    body = _json(post)
    assert body["product"] == "cash"
    assert body["action"] == "buy"
    assert body["order_type"] == "market"
    assert body["quantity"] == "10"
    assert _run(broker.cancel_order("BZ1")) is True
    delete = next(c for c in calls if c.method == "DELETE")
    assert _json(delete)["exchange_code"] == "NSE"


def test_breeze_cancel_refuses_to_guess_the_exchange():
    broker = ICICIBreezeBroker(secrets=BREEZE_SECRETS, permissions=("read", "trade"), transport=_transport({}, []))
    with pytest.raises(BrokerError, match="list orders first"):
        _run(broker.cancel_order("UNSEEN"))


# ── IIFL (XTS) ────────────────────────────────────────────────────────────


def test_iifl_logs_in_once_and_reuses_the_session_token():
    calls: list[httpx.Request] = []
    routes = {
        ("POST", "/user/session"): {"type": "success", "result": {"token": "TKN"}},
        ("GET", "/user/balance"): {
            "type": "success",
            "result": {"BalanceList": [{"limitObject": {"RMSSubLimits": {
                "netMarginAvailable": 900, "marginUtilized": 100, "collateral": 0}}}]},
        },
    }
    broker = IIFLXTSBroker(secrets=IIFL_SECRETS, transport=_transport(routes, calls))
    info = _run(broker.account())
    _run(broker.account())
    sessions = [c for c in calls if c.url.path.endswith("/user/session")]
    assert len(sessions) == 1
    assert _json(sessions[0]) == {"appKey": "xts-app", "secretKey": "xts-secret", "source": "WEBAPI"}
    balances = [c for c in calls if c.url.path.endswith("/user/balance")]
    assert balances[0].headers["authorization"] == "TKN"
    assert info["cash"] == 900
    assert info["equity"] == 1000


def test_iifl_failed_login_is_an_error_not_an_empty_account():
    routes = {("POST", "/user/session"): {"type": "error", "description": "Invalid appKey"}}
    with pytest.raises(BrokerError, match="Invalid appKey"):
        _run(IIFLXTSBroker(secrets=IIFL_SECRETS, transport=_transport(routes, [])).account())


def test_iifl_dead_session_drops_the_token_so_the_next_call_logs_in_again():
    calls: list[httpx.Request] = []
    routes = {
        ("POST", "/user/session"): {"type": "success", "result": {"token": "TKN"}},
        ("GET", "/orders"): {"type": "error", "code": "e-session-0001", "description": "Invalid token"},
    }
    broker = IIFLXTSBroker(secrets=IIFL_SECRETS, transport=_transport(routes, calls))
    with pytest.raises(BrokerError, match="Invalid token"):
        _run(broker.list_orders())
    assert broker._token is None


def test_iifl_positions_use_the_net_view_and_signed_quantity():
    calls: list[httpx.Request] = []
    routes = {
        ("POST", "/user/session"): {"type": "success", "result": {"token": "TKN"}},
        ("GET", "/portfolio/positions"): {
            "type": "success",
            "result": {"positionList": [
                {"TradingSymbol": "SBIN-EQ", "ExchangeSegment": "NSECM", "Quantity": -50,
                 "AveragePrice": 700, "LastPrice": 690, "UnrealizedMTM": 500},
            ]},
        },
    }
    rows = _run(IIFLXTSBroker(secrets=IIFL_SECRETS, transport=_transport(routes, calls)).list_positions())
    position_call = next(c for c in calls if c.url.path.endswith("/portfolio/positions"))
    assert position_call.url.params["dayOrNet"] == "NET"
    assert rows[0].symbol == "NSECM:SBIN-EQ"
    assert rows[0].side == OrderSide.SELL
    assert rows[0].quantity == 50
    assert rows[0].unrealized_pnl == 500


def test_iifl_submit_resolves_the_instrument_id_and_refuses_names():
    calls: list[httpx.Request] = []
    routes = {
        ("POST", "/user/session"): {"type": "success", "result": {"token": "TKN"}},
        ("POST", "/orders"): {"type": "success", "result": {"AppOrderID": "A9"}},
    }
    broker = IIFLXTSBroker(secrets=IIFL_SECRETS, permissions=("read", "trade"), transport=_transport(routes, calls))
    order = _run(broker.submit_order(symbol="NSE:2885", side="sell", quantity=4, order_type="limit", limit_price=100.0))
    body = _json(next(c for c in calls if c.method == "POST" and c.url.path.endswith("/orders")))
    assert body["exchangeSegment"] == "NSECM"
    assert body["exchangeInstrumentID"] == 2885
    assert body["orderSide"] == "SELL"
    assert body["orderType"] == "LIMIT"
    assert body["limitPrice"] == 100.0
    assert order.id == "A9"
    with pytest.raises(NotSupported, match="instrument id"):
        _run(broker.submit_order(symbol="NSE:SBIN", side="buy", quantity=1))


# ── Motilal Oswal ─────────────────────────────────────────────────────────


def test_motilal_sends_the_documented_auth_headers():
    calls: list[httpx.Request] = []
    routes = {
        ("POST", "/report/v3/getreportmargindetail"): {
            "status": "SUCCESS",
            "data": [{"srno": "102", "amount": "1500.5"}, {"srno": "300", "amount": "200"}],
        }
    }
    info = _run(MotilalBroker(secrets=MOTILAL_SECRETS, transport=_transport(routes, calls)).account())
    headers = calls[0].headers
    assert headers["Authorization"] == "ATOK"
    assert headers["accesstoken"] == "ATOK"
    assert headers["ApiKey"] == "AK"
    assert headers["ApiSecretKey"] == "SEC"
    assert headers["vendorinfo"] == "UID"
    assert info["cash"] == 1500.5
    assert info["equity"] == 1700.5


def test_motilal_missing_available_margin_row_is_an_error_not_zero():
    routes = {
        ("POST", "/report/v3/getreportmargindetail"): {"status": "SUCCESS", "data": [{"srno": "220", "amount": "5"}]},
    }
    with pytest.raises(BrokerError, match="102"):
        _run(MotilalBroker(secrets=MOTILAL_SECRETS, transport=_transport(routes, [])).account())


def test_motilal_failure_status_is_an_error_with_the_vendor_message():
    routes = {("POST", "/book/v4/getposition"): {"status": "FAILURE", "message": "Invalid session"}}
    with pytest.raises(BrokerError, match="Invalid session"):
        _run(MotilalBroker(secrets=MOTILAL_SECRETS, transport=_transport(routes, [])).list_positions())


def test_motilal_positions_and_orders_map_their_fields():
    routes = {
        ("POST", "/book/v4/getposition"): {
            "status": "SUCCESS",
            "data": [{"symbol": "TCS", "exchange": "NSE", "buyquantity": "10", "sellquantity": "0",
                      "averageprice": "3500", "ltp": "3600", "marktomarket": "1000", "bookedprofitloss": "0"}],
        },
        ("POST", "/book/v5/getorderbook"): {
            "status": "SUCCESS",
            "data": [
                {"uniqueorderid": "M1", "symbol": "TCS", "exchange": "NSE", "buyorsell": "BUY",
                 "ordertype": "LIMIT", "orderqty": "2", "price": "3500", "orderstatus": "Confirmed",
                 "qtytradedtoday": "0"},
                {"uniqueorderid": "M2", "symbol": "TCS", "exchange": "NSE", "buyorsell": "SELL",
                 "ordertype": "MARKET", "orderqty": "2", "orderstatus": "Traded", "qtytradedtoday": "2",
                 "averageprice": "3610"},
            ],
        },
    }
    broker = MotilalBroker(secrets=MOTILAL_SECRETS, transport=_transport(routes, []))
    pos = _run(broker.list_positions())[0]
    assert pos.symbol == "NSE:TCS"
    assert pos.side == OrderSide.BUY
    assert pos.entry_price == 3500
    assert pos.unrealized_pnl == 1000
    assert [o.id for o in _run(broker.list_orders())] == ["M1"]
    assert _run(broker.list_orders(status="closed"))[0].status == OrderStatus.FILLED


def test_motilal_submit_sends_the_scrip_token_and_refuses_stops():
    calls: list[httpx.Request] = []
    routes = {
        ("POST", "/trans/v2/placeorder"): {"status": "SUCCESS", "data": {"uniqueorderid": "M9"}},
    }
    broker = MotilalBroker(secrets=MOTILAL_SECRETS, permissions=("read", "trade"), transport=_transport(routes, calls))
    order = _run(broker.submit_order(symbol="NSE:500325", side="buy", quantity=2))
    body = _json(calls[0])
    assert body["symboltoken"] == 500325
    assert body["quantityinlot"] == 2
    assert body["buyorsell"] == "BUY"
    assert body["ordertype"] == "MARKET"
    assert body["clientcode"] == "UID"
    assert order.id == "M9"
    with pytest.raises(NotSupported, match="stop"):
        _run(broker.submit_order(symbol="NSE:500325", side="buy", quantity=2, stop_price=10.0))


# ── Groww ─────────────────────────────────────────────────────────────────


def test_groww_checksum_is_sha256_of_secret_and_timestamp():
    assert checksum_for("s", "123") == hashlib.sha256(b"s123").hexdigest()


def test_groww_exchanges_the_key_once_and_sends_the_bearer_token():
    calls: list[httpx.Request] = []
    routes = {
        ("POST", "/v1/token/api/access"): {"status": "SUCCESS", "payload": {"token": "GTOK"}},
        ("GET", "/v1/margins/detail/user"): {
            "status": "SUCCESS",
            "payload": {"equity_margin_details": {"clear_cash": "2000", "collateral_available": "500"}},
        },
    }
    broker = GrowwBroker(secrets=GROWW_SECRETS, transport=_transport(routes, calls))
    info = _run(broker.account())
    _run(broker.account())
    exchanges = [c for c in calls if c.url.path.endswith("/v1/token/api/access")]
    assert len(exchanges) == 1
    body = _json(exchanges[0])
    assert body["key_type"] == "approval"
    assert body["checksum"] == checksum_for("groww-secret", body["timestamp"])
    assert exchanges[0].headers["Authorization"] == "Bearer groww-key"
    margin_calls = [c for c in calls if c.url.path.endswith("/v1/margins/detail/user")]
    assert margin_calls[0].headers["Authorization"] == "Bearer GTOK"
    assert info["cash"] == 2000
    assert info["equity"] == 2500


def test_groww_rejected_session_is_dropped_and_exchanged_again():
    calls: list[httpx.Request] = []
    state = {"margin_calls": 0}

    def margin(_request: httpx.Request) -> httpx.Response:
        state["margin_calls"] += 1
        if state["margin_calls"] == 1:
            return httpx.Response(401, json={"status": "FAILURE", "message": "Token expired"})
        return httpx.Response(200, json={
            "status": "SUCCESS",
            "payload": {"equity_margin_details": {"clear_cash": "10"}},
        })

    routes = {
        ("POST", "/v1/token/api/access"): {"status": "SUCCESS", "payload": {"token": "GTOK"}},
        ("GET", "/v1/margins/detail/user"): margin,
    }
    broker = GrowwBroker(secrets=GROWW_SECRETS, transport=_transport(routes, calls))
    with pytest.raises(BrokerError):
        _run(broker.account())
    assert broker._token is None
    assert _run(broker.account())["cash"] == 10
    assert sum(1 for c in calls if c.url.path.endswith("/v1/token/api/access")) == 2


def test_groww_positions_and_orders_split_open_from_closed():
    calls: list[httpx.Request] = []
    routes = {
        ("POST", "/v1/token/api/access"): {"status": "SUCCESS", "payload": {"token": "GTOK"}},
        ("GET", "/v1/positions/user"): {
            "status": "SUCCESS",
            "payload": {"positions": [
                {"trading_symbol": "RELIANCE", "exchange": "NSE", "quantity": 5, "net_price": 2400,
                 "realised_pnl": 0},
            ]},
        },
        ("GET", "/v1/order/list"): {
            "status": "SUCCESS",
            "payload": {"order_list": [
                {"groww_order_id": "G1", "trading_symbol": "INFY", "exchange": "NSE", "transaction_type": "BUY",
                 "order_type": "LIMIT", "quantity": 3, "filled_quantity": 0, "price": 1500, "order_status": "OPEN"},
                {"groww_order_id": "G2", "trading_symbol": "INFY", "exchange": "NSE", "transaction_type": "BUY",
                 "order_type": "MARKET", "quantity": 1, "filled_quantity": 1, "order_status": "COMPLETED",
                 "average_fill_price": 1490},
            ]},
        },
    }
    broker = GrowwBroker(secrets=GROWW_SECRETS, transport=_transport(routes, calls))
    pos = _run(broker.list_positions())[0]
    assert pos.symbol == "NSE:RELIANCE"
    assert pos.quantity == 5
    position_call = next(c for c in calls if c.url.path.endswith("/v1/positions/user"))
    assert position_call.url.params["segment"] == "CASH"
    assert [o.id for o in _run(broker.list_orders())] == ["G1"]
    closed = _run(broker.list_orders(status="closed"))
    assert closed[0].status == OrderStatus.FILLED
    assert closed[0].avg_fill_price == 1490


def test_groww_submit_and_cancel_use_the_trading_symbol():
    calls: list[httpx.Request] = []
    routes = {
        ("POST", "/v1/token/api/access"): {"status": "SUCCESS", "payload": {"token": "GTOK"}},
        ("POST", "/v1/order/create"): {"status": "SUCCESS", "payload": {"groww_order_id": "G9"}},
        ("POST", "/v1/order/cancel"): {"status": "SUCCESS", "payload": {}},
    }
    broker = GrowwBroker(secrets=GROWW_SECRETS, permissions=("read", "trade"), transport=_transport(routes, calls))
    order = _run(broker.submit_order(
        symbol="NSE:RELIANCE", side="sell", quantity=2, order_type="limit", limit_price=2500.0,
    ))
    body = _json(next(c for c in calls if c.url.path.endswith("/v1/order/create")))
    assert body["trading_symbol"] == "RELIANCE"
    assert body["exchange"] == "NSE"
    assert body["segment"] == "CASH"
    assert body["transaction_type"] == "SELL"
    assert body["order_type"] == "LIMIT"
    assert body["price"] == 2500.0
    assert order.id == "G9"
    assert _run(broker.cancel_order("G9")) is True
    assert _json(next(c for c in calls if c.url.path.endswith("/v1/order/cancel")))["groww_order_id"] == "G9"
    with pytest.raises(NotSupported, match="DAY"):
        _run(broker.submit_order(symbol="NSE:RELIANCE", side="buy", quantity=1, time_in_force=TimeInForce.IOC))


# ── Saxo Bank ─────────────────────────────────────────────────────────────


def test_saxo_reads_the_account_key_and_balances_with_the_bearer_token():
    calls: list[httpx.Request] = []
    routes = {
        ("GET", "/port/v1/clients/me"): {"AccountKey": "AK-1", "ClientKey": "CK"},
        ("GET", "/port/v1/balances/me"): {
            "TotalValue": 10000, "MarginAvailableForTrading": 4000,
            "CollateralCreditValue": 3500, "Currency": "USD",
        },
    }
    info = _run(SaxoBroker(secrets=SAXO_SECRETS, transport=_transport(routes, calls)).account())
    assert calls[0].headers["Authorization"] == "Bearer saxo-token"
    balances = next(c for c in calls if c.url.path.endswith("/port/v1/balances/me"))
    assert balances.url.params["AccountKey"] == "AK-1"
    assert info["cash"] == 3500
    assert info["equity"] == 10000
    assert info["buying_power"] == 4000
    assert info["currency"] == "USD"


def test_saxo_sim_environment_uses_the_simulation_gateway():
    calls: list[httpx.Request] = []
    routes = {("GET", "/port/v1/clients/me"): {"AccountKey": "AK-S"}, ("GET", "/port/v1/balances/me"): {"TotalValue": 1}}
    _run(SaxoBroker(secrets={**SAXO_SECRETS, "environment": "sim"}, transport=_transport(routes, calls)).account())
    assert all("/sim/openapi/" in str(c.url) for c in calls)


def test_saxo_rejects_an_unknown_environment():
    with pytest.raises(BrokerError, match="environment"):
        SaxoBroker(secrets={**SAXO_SECRETS, "environment": "demo"})


def test_saxo_positions_carry_the_uic_so_close_position_can_submit():
    routes = {
        ("GET", "/port/v1/clients/me"): {"AccountKey": "AK-1"},
        ("GET", "/port/v1/positions/me"): {"Data": [{
            "PositionBase": {"Amount": 10, "OpenPrice": 100, "Uic": 211, "AssetType": "Stock"},
            "PositionView": {"CurrentPrice": 110, "ProfitLossOnTrade": 100},
            "DisplayAndFormat": {"Symbol": "ITC:xnse"},
        }]},
    }
    rows = _run(SaxoBroker(secrets=SAXO_SECRETS, transport=_transport(routes, [])).list_positions())
    assert rows[0].symbol == "ITC:xnse:211:Stock"
    assert rows[0].side == OrderSide.BUY
    assert rows[0].unrealized_pnl == 100


def test_saxo_closed_order_history_is_refused_not_faked_empty():
    broker = SaxoBroker(secrets=SAXO_SECRETS, transport=_transport({}, []))
    with pytest.raises(NotSupported, match="working orders"):
        _run(broker.list_orders(status="closed"))


def test_saxo_submit_builds_the_order_body_from_the_symbol_uic():
    calls: list[httpx.Request] = []
    routes = {
        ("GET", "/port/v1/clients/me"): {"AccountKey": "AK-1"},
        ("POST", "/trade/v2/orders"): {"OrderId": "O7"},
        ("DELETE", "/trade/v2/orders/O7"): None,
    }
    broker = SaxoBroker(secrets=SAXO_SECRETS, permissions=("read", "trade"), transport=_transport(routes, calls))
    order = _run(broker.submit_order(symbol="ITC:xnse:211:Stock", side="buy", quantity=5, order_type="limit", limit_price=99))
    body = _json(next(c for c in calls if c.method == "POST"))
    assert body["AccountKey"] == "AK-1"
    assert body["Uic"] == 211
    assert body["AssetType"] == "Stock"
    assert body["BuySell"] == "Buy"
    assert body["OrderType"] == "Limit"
    assert body["OrderPrice"] == 99.0
    assert body["OrderDuration"] == {"DurationType": "DayOrder"}
    assert order.id == "O7"
    assert _run(broker.cancel_order("O7")) is True


def test_saxo_symbol_without_a_numeric_uic_is_refused():
    broker = SaxoBroker(secrets=SAXO_SECRETS, permissions=("read", "trade"), transport=_transport({}, []))
    with pytest.raises(BrokerError, match="UIC"):
        _run(broker.submit_order(symbol="NSE:ITC", side="buy", quantity=1))


# ── factory wiring ───────────────────────────────────────────────────────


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


def _record(credential_id: str, exchange_id: str) -> CredentialRecord:
    return CredentialRecord(
        id=credential_id,
        exchange_id=exchange_id,
        account_label="test",
        permissions=("read", "trade"),
        created_at="2026-01-01T00:00:00+00:00",
    )


@pytest.fixture
def no_network(monkeypatch: pytest.MonkeyPatch) -> list[httpx.Request]:
    calls: list[httpx.Request] = []
    monkeypatch.setattr(factory_mod, "_native_transport", _transport({}, calls))
    return calls


def test_each_india_adapter_is_built_from_its_credential_record(no_network):
    cases = {
        "kotak": (KotakBroker, KOTAK_SECRETS),
        "icici-direct": (ICICIBreezeBroker, BREEZE_SECRETS),
        "iifl": (IIFLXTSBroker, IIFL_SECRETS),
        "motilal-oswal": (MotilalBroker, MOTILAL_SECRETS),
        "groww": (GrowwBroker, GROWW_SECRETS),
        "saxo": (SaxoBroker, SAXO_SECRETS),
    }
    for exchange_id, (cls, secrets) in cases.items():
        name = factory_mod.register_credential(_record(f"c-{exchange_id}", exchange_id), secrets)
        assert isinstance(factory_mod.get_broker(name), cls), exchange_id
        assert name in factory_mod.list_brokers()


def test_india_adapters_are_never_registered_without_a_credential(no_network):
    for prefix in ("kotak:", "icici-direct:", "iifl:", "motilal-oswal:", "groww:", "saxo:"):
        assert not any(name.startswith(prefix) for name in factory_mod.list_brokers())


def test_adapter_states_report_the_india_adapters_as_not_configured():
    states = {row["exchange_id"]: row for row in factory_mod.adapter_states()}
    for exchange_id in ("kotak", "icici-direct", "iifl", "motilal-oswal", "groww", "saxo"):
        assert states[exchange_id]["state"] == "not_configured", exchange_id
