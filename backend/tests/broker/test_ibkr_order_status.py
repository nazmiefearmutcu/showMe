"""Order status by id: IBKR reads the gateway order list; other adapters search their own listings.

The gateway is an httpx MockTransport, so nothing reaches the network. An id the
gateway does not list is None, never a guessed status.
"""
from __future__ import annotations

import asyncio
from typing import Any

import httpx
import pytest

from showme.brokers.base import BrokerError, OrderStatus
from showme.brokers.ibkr import IBKRBroker
from showme.brokers.paper import PaperBroker

SECRETS = {"account_id": "DU1234567"}


def _transport(orders: list[dict[str, Any]], calls: list[httpx.Request]) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if request.url.path.endswith("/iserver/auth/status"):
            return httpx.Response(200, json={"authenticated": True})
        if request.url.path.endswith("/iserver/account/orders"):
            return httpx.Response(200, json={"orders": orders})
        return httpx.Response(599, json={"unrouted": request.url.path})

    return httpx.MockTransport(handler)


_ORDERS = [
    {"orderId": 1001, "conid": 265598, "side": "BUY", "totalSize": 10, "orderType": "Limit",
     "price": 180.0, "status": "Filled", "filledQuantity": 10},
    {"orderId": 1002, "conid": 272093, "side": "SELL", "totalSize": 3, "orderType": "Market",
     "status": "Submitted"},
]


def _run(coro):
    return asyncio.run(coro)


def test_ibkr_returns_the_status_of_a_listed_order():
    calls: list[httpx.Request] = []
    broker = IBKRBroker(secrets=SECRETS, transport=_transport(_ORDERS, calls))
    order = _run(broker.get_order("1001"))
    assert order is not None
    assert order.id == "1001"
    assert order.status == OrderStatus.FILLED
    assert order.limit_price == 180.0


def test_ibkr_unlisted_order_id_is_none_not_a_guessed_status():
    calls: list[httpx.Request] = []
    broker = IBKRBroker(secrets=SECRETS, transport=_transport(_ORDERS, calls))
    assert _run(broker.get_order("999999")) is None


def test_ibkr_blank_order_id_is_refused_before_any_call():
    calls: list[httpx.Request] = []
    broker = IBKRBroker(secrets=SECRETS, transport=_transport(_ORDERS, calls))
    with pytest.raises(BrokerError, match="needs an order id"):
        _run(broker.get_order("  "))
    assert calls == []


def test_paper_broker_looks_an_id_up_in_its_own_listings_and_never_guesses():
    # The base default now searches the venue's own open and closed listings, so the
    # PAPER book answers from its records. An id it does not list is None, not a guess.
    broker = PaperBroker()
    assert _run(broker.get_order("anything")) is None
