"""Lot-size rule on every venue that publishes an instrument record, and the product
selector's options from asset-class metadata. Network-free: fake venues only."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from showme.brokers import factory as factory_mod
from showme.brokers.base import BaseBroker, BrokerError, NotSupported
from showme.brokers.equity_order import PRODUCT_TYPES
from showme.server import build_app
from showme.server_routes import broker as broker_routes
from showme.server_routes.broker import _equity_order_gate


class LotVenue(BaseBroker):
    name = "lotvenue:test"
    PRODUCT_TYPES = ("delivery",)

    def __init__(self, meta=None, error: Exception | None = None):
        self._meta = meta
        self._error = error

    async def account(self) -> dict[str, Any]:
        return {}

    async def list_positions(self):
        return []

    async def list_orders(self, *, status: str = "open", limit: int = 100):
        return []

    async def submit_order(self, **kwargs):  # pragma: no cover
        raise BrokerError("not used")

    async def cancel_order(self, order_id: str) -> bool:  # pragma: no cover
        return False

    async def close_position(self, symbol: str, *, quantity=None):  # pragma: no cover
        raise BrokerError("not used")

    async def instrument_meta(self, symbol: str) -> dict[str, Any]:
        if self._error is not None:
            raise self._error
        if self._meta is None:
            raise NotSupported("no instrument record")
        return self._meta


def _gate(venue, quantity, product="delivery"):
    return asyncio.run(_equity_order_gate(venue, "TEST", quantity, product))


def test_non_alpaca_venue_refuses_a_quantity_off_its_lot_size():
    with pytest.raises(HTTPException) as refused:
        _gate(LotVenue(meta={"lot_size": 10.0, "min_order_size": 1.0}), 15)
    assert refused.value.status_code == 400
    assert "lot size" in refused.value.detail


def test_non_alpaca_venue_refuses_a_quantity_below_its_minimum():
    with pytest.raises(HTTPException) as refused:
        _gate(LotVenue(meta={"lot_size": None, "min_order_size": 5.0}), 2)
    assert refused.value.status_code == 400
    assert "minimum order size" in refused.value.detail


def test_non_alpaca_venue_passes_a_lot_multiple():
    assert _gate(LotVenue(meta={"lot_size": 10.0, "min_order_size": 1.0}), 20) == "delivery"


def test_non_alpaca_venue_fails_closed_when_the_instrument_record_is_unreadable():
    with pytest.raises(HTTPException) as refused:
        _gate(LotVenue(error=RuntimeError("instrument feed down")), 5)
    assert refused.value.status_code == 503
    assert "lot size cannot be verified" in refused.value.detail


def test_venue_without_an_instrument_record_is_not_refused_for_lot_size():
    # NotSupported from the base default: the venue publishes no increment, so nothing is refused.
    assert _gate(LotVenue(meta=None), 2.5) == "delivery"
    assert asyncio.run(broker_routes._enforce_venue_lot_size(LotVenue(meta=None), "TEST", 2.5)) is False


def test_lot_rule_is_checked_and_reported_when_the_venue_publishes_increments():
    venue = LotVenue(meta={"lot_size": 1.0, "min_order_size": None})
    assert asyncio.run(broker_routes._enforce_venue_lot_size(venue, "TEST", 3)) is True


def test_base_broker_default_instrument_meta_is_not_supported():
    with pytest.raises(NotSupported):
        asyncio.run(BaseBroker.instrument_meta(LotVenue(), "TEST"))


# ── product selector options from asset-class metadata ──────────────────────


@pytest.fixture
def client(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", "test-token")
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    app = build_app(engine_root=None)
    return TestClient(app, headers={"X-ShowMe-Token": "test-token"})


def _register(venue: BaseBroker) -> str:
    factory_mod.register_broker(venue.name, lambda v=venue: v)
    factory_mod._LIVE.pop(venue.name, None)
    return venue.name


def test_product_types_route_lists_every_type_with_placed_flags(client: TestClient):
    class SamcoLike(LotVenue):
        name = "samcolike:test"
        PRODUCT_TYPES = ("intraday",)

    name = _register(SamcoLike())
    body = client.get(f"/api/broker/product-types?name={name}").json()
    assert [o["value"] for o in body["options"]] == list(PRODUCT_TYPES)
    placed = {o["value"]: o["placed"] for o in body["options"]}
    assert placed == {"delivery": False, "intraday": True, "margin": False}
    assert all(o["reason"] for o in body["options"] if not o["placed"])
    assert body["selector"] is False  # not an equity catalog venue, one type only


def test_equity_asset_class_shows_the_selector_even_with_one_placed_type(client: TestClient, monkeypatch):
    class EquityLike(LotVenue):
        name = "equitylike:test"
        PRODUCT_TYPES = ("intraday",)

    monkeypatch.setattr(broker_routes, "_catalog_asset_classes", lambda: {"equitylike:test": ("equity", "options")})
    name = _register(EquityLike())
    body = client.get(f"/api/broker/product-types?name={name}").json()
    assert body["asset_classes"] == ["equity", "options"]
    assert body["selector"] is True


def test_paper_book_always_shows_the_selector(client: TestClient):
    body = client.get("/api/broker/product-types?name=paper").json()
    assert body["selector"] is True
    assert all(o["placed"] for o in body["options"])


def test_catalog_asset_classes_read_the_bundled_catalog():
    classes = broker_routes._catalog_asset_classes()
    assert "equity" in classes.get("samco", ())


def test_gate_reports_not_published_when_the_venue_has_no_increment():
    # The submit response must say the quantity was not checked, never imply a pass.
    lot_check: dict[str, str] = {}
    asyncio.run(_equity_order_gate(LotVenue(meta=None), "TEST", 2.5, "delivery", lot_check))
    # The reason the venue gave rides along; the status is what the submit response reports.
    assert lot_check["lot_size_check"] == "not_published"
    assert set(lot_check) <= {"lot_size_check", "lot_size_reason"}


def test_gate_reports_verified_when_the_increment_was_checked():
    lot_check: dict[str, str] = {}
    asyncio.run(
        _equity_order_gate(LotVenue(meta={"lot_size": 1.0}), "TEST", 3, "delivery", lot_check)
    )
    assert lot_check == {"lot_size_check": "verified"}


def test_gate_reports_not_applicable_for_paper_books():
    from showme.brokers.paper import PaperBroker

    lot_check: dict[str, str] = {}
    asyncio.run(_equity_order_gate(PaperBroker(), "TEST", 3, "delivery", lot_check))
    assert lot_check == {"lot_size_check": "not_applicable"}


def test_submit_response_carries_the_lot_check_state(client: TestClient, monkeypatch):
    class _Filled:
        def to_dict(self):
            return {"id": "o-1", "symbol": "TEST", "side": "buy", "quantity": 2.5, "status": "open"}

    class NoLotSubmit(LotVenue):
        name = "nolotsubmit:test"
        PRODUCT_TYPES = ("delivery",)

        async def submit_order(self, **kwargs):
            return _Filled()

    venue = NoLotSubmit(meta=None)
    name = _register(venue)
    monkeypatch.setattr(broker_routes, "_require_typed_confirmation", lambda *a, **k: None)
    body = {
        "broker": name,
        "symbol": "TEST",
        "side": "buy",
        "quantity": 2.5,
        "order_type": "limit",
        "limit_price": 10,
        "origin": "manual",
        "confirmation_token": name,
    }
    response = client.post("/api/broker/orders", json=body)
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["lot_size_check"] == "not_published"
    assert "without a lot-size check" in payload["lot_size_note"]
