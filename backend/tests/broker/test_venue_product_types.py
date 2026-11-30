"""Venue product-type gate, order status by id, and the product-types route.

Network-free: every venue is a fake ``BaseBroker`` registered in the factory under
a test-only name, and the order listings are fixtures.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from showme.brokers import factory as factory_mod
from showme.brokers.base import BaseBroker, BrokerError, Order, OrderSide, OrderStatus, OrderType, TimeInForce
from showme.brokers.samco import SamcoBroker
from showme.server import build_app
from showme.server_routes.broker import _equity_order_gate, _venue_product_types


def _order(order_id: str, status: OrderStatus) -> Order:
    return Order(
        id=order_id, symbol="RELIANCE", side=OrderSide.BUY, quantity=1, order_type=OrderType.MARKET,
        time_in_force=TimeInForce.DAY, status=status,
    )


class FakeVenue(BaseBroker):
    """A live venue whose open and closed listings are fixtures."""

    name = "fakevenue:test"
    PRODUCT_TYPES = ("delivery",)

    def __init__(self, open_rows=(), closed_rows=()):
        self._open = list(open_rows)
        self._closed = list(closed_rows)
        self.calls: list[tuple[str, int]] = []

    async def account(self) -> dict[str, Any]:
        return {}

    async def list_positions(self):
        return []

    async def list_orders(self, *, status: str = "open", limit: int = 100):
        self.calls.append((status, limit))
        rows = self._open if status == "open" else self._closed
        return list(rows)[:limit]

    async def submit_order(self, **kwargs):  # pragma: no cover - not used here
        raise BrokerError("not used")

    async def cancel_order(self, order_id: str) -> bool:  # pragma: no cover
        return False

    async def close_position(self, symbol: str, *, quantity=None):  # pragma: no cover
        raise BrokerError("not used")


def _run(coro):
    return asyncio.run(coro)


# ── order status by id (base default, searched in the venue's own listings) ──


def test_get_order_finds_an_id_in_the_open_listing_first():
    venue = FakeVenue(open_rows=[_order("o-1", OrderStatus.ACCEPTED)])
    found = _run(venue.get_order("o-1"))
    assert found is not None and found.status == OrderStatus.ACCEPTED
    assert venue.calls == [("open", 500)]  # closed listing is not needed when open has it


def test_get_order_searches_the_closed_listing_when_the_open_one_lacks_the_id():
    venue = FakeVenue(open_rows=[_order("o-1", OrderStatus.ACCEPTED)], closed_rows=[_order("o-2", OrderStatus.FILLED)])
    found = _run(venue.get_order("o-2"))
    assert found is not None and found.status == OrderStatus.FILLED
    assert [status for status, _ in venue.calls] == ["open", "closed"]


def test_get_order_returns_none_for_an_id_the_venue_does_not_list():
    venue = FakeVenue(open_rows=[_order("o-1", OrderStatus.ACCEPTED)], closed_rows=[])
    assert _run(venue.get_order("missing")) is None


def test_get_order_needs_an_id():
    with pytest.raises(BrokerError):
        _run(FakeVenue().get_order("   "))


# ── declared product types per venue ─────────────────────────────────────────


def test_samco_places_intraday_only_because_its_request_builder_always_sends_mis():
    assert SamcoBroker.PRODUCT_TYPES == ("intraday",)
    assert _venue_product_types(FakeVenue()) == ("delivery",)


def test_gate_refuses_a_product_type_the_venue_does_not_place():
    samco_like = FakeVenue()
    samco_like.PRODUCT_TYPES = ("intraday",)
    with pytest.raises(HTTPException) as refused:
        _run(_equity_order_gate(samco_like, "RELIANCE", 1, "delivery"))
    assert refused.value.status_code == 400
    assert "places: intraday" in refused.value.detail
    assert _run(_equity_order_gate(samco_like, "RELIANCE", 1, "intraday")) == "intraday"


def test_gate_passes_the_default_delivery_for_a_delivery_venue():
    assert _run(_equity_order_gate(FakeVenue(), "RELIANCE", 1, None)) == "delivery"


def test_gate_still_rejects_an_unknown_product_type_everywhere():
    with pytest.raises(HTTPException) as bad:
        _run(_equity_order_gate(FakeVenue(), "RELIANCE", 1, "options"))
    assert bad.value.status_code == 400


def test_paper_books_take_every_product_type():
    from showme.brokers.paper import PaperBroker

    assert _venue_product_types(PaperBroker()) == ("delivery", "intraday", "margin")
    assert _run(_equity_order_gate(PaperBroker(), "RELIANCE", 1, "margin")) == "margin"


# ── HTTP routes ────────────────────────────────────────────────────────────────


@pytest.fixture
def client(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", "test-token")
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    app = build_app(engine_root=None)
    return TestClient(app, headers={"X-ShowMe-Token": "test-token"})


def _register_venue(venue: FakeVenue) -> str:
    name = venue.name
    factory_mod.register_broker(name, lambda v=venue: v)
    factory_mod._LIVE.pop(name, None)
    return name


def test_order_status_route_returns_the_venue_record(client: TestClient):
    name = _register_venue(FakeVenue(closed_rows=[_order("o-9", OrderStatus.FILLED)]))
    r = client.get(f"/api/broker/orders/o-9?name={name}")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["order"]["id"] == "o-9" and body["order"]["status"] == "filled"
    assert body["broker"] == name


def test_order_status_route_says_when_the_venue_no_longer_lists_the_id(client: TestClient):
    name = _register_venue(FakeVenue())
    r = client.get(f"/api/broker/orders/ghost?name={name}")
    assert r.status_code == 404
    assert "no longer lists order ghost" in r.json()["detail"]


def test_product_types_route_reports_the_declared_set(client: TestClient):
    class SamcoLike(FakeVenue):
        name = "samcolike:test"
        PRODUCT_TYPES = ("intraday",)

    name = _register_venue(SamcoLike())
    r = client.get(f"/api/broker/product-types?name={name}")
    assert r.status_code == 200, r.text
    assert r.json()["product_types"] == ["intraday"]
    assert "adapter" in r.json()["source"]
