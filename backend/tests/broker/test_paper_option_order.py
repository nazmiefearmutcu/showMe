"""Paper option orders from the OMON chain ticket: contract symbol, lots, product tag, premium.

Option contracts trade in lots: a quantity must be a whole multiple of the lot size,
the product tag (MIS or NRML) is recorded as order metadata, and the market fill of
an option takes the premium the ticket shows (the chain mid) as its reference, since
no quote source resolves an option contract. Only PAPER portfolios accept these
fields; a live venue refuses them with a 400. No network: the route quote is stubbed.
"""
from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import showme.server_routes.broker as broker_routes
from showme.brokers.base import BrokerError
from showme.brokers.paper_book import PaperBook, PaperPortfolioBroker
from showme.server import build_app
from showme.server_routes._models import OrderRequest

CONTRACT = "AAPL261218C00200000"
PORTFOLIO_NAME = "paper:pf_0123456789ab"


def _book(cash: float = 100_000.0) -> PaperBook:
    return PaperBook.new(name="Options", starting_cash=cash, slippage_bps=0.0, fee_bps=0.0)


def test_market_option_buy_fills_at_the_reference_premium_and_costs_premium_times_quantity() -> None:
    book = _book()
    order = book.submit(
        symbol=CONTRACT, side="buy", quantity=100, order_type="market",
        limit_price=2.5, product="MIS", lot_size=100,
    )
    assert order["status"] == "filled"
    assert order["avg_fill_price"] == pytest.approx(2.5)
    assert order["product"] == "MIS"
    assert order["lot_size"] == 100
    assert book.state["cash"] == pytest.approx(100_000.0 - 250.0)
    assert book.state["positions"][CONTRACT]["quantity"] == pytest.approx(100.0)


def test_quantity_must_be_a_whole_number_of_lots_and_nothing_is_recorded() -> None:
    book = _book()
    with pytest.raises(BrokerError, match="multiple of the lot size 100"):
        book.submit(symbol=CONTRACT, side="buy", quantity=150, order_type="market",
                    limit_price=2.5, lot_size=100)
    assert book.state["orders"] == []
    assert book.state["cash"] == pytest.approx(100_000.0)


def test_two_lots_of_a_hundred_are_accepted() -> None:
    book = _book()
    order = book.submit(symbol=CONTRACT, side="buy", quantity=200, order_type="market",
                        limit_price=1.0, lot_size=100)
    assert order["filled_quantity"] == pytest.approx(200.0)
    assert book.state["cash"] == pytest.approx(100_000.0 - 200.0)


@pytest.mark.parametrize("bad_lot", [0, -100, 2.5, "abc"])
def test_invalid_lot_size_is_refused(bad_lot) -> None:
    with pytest.raises(BrokerError):
        _book().submit(symbol=CONTRACT, side="buy", quantity=100, order_type="market",
                       limit_price=2.5, lot_size=bad_lot)


def test_product_must_be_mis_or_nrml() -> None:
    book = _book()
    with pytest.raises(BrokerError, match="product must be MIS or NRML"):
        book.submit(symbol=CONTRACT, side="buy", quantity=100, order_type="market",
                    limit_price=2.5, product="CNC")
    assert book.state["orders"] == []


def test_product_is_normalised_and_optional() -> None:
    book = _book()
    order = book.submit(symbol=CONTRACT, side="buy", quantity=100, order_type="market",
                        limit_price=2.5, product="nrml")
    assert order["product"] == "NRML"
    assert "lot_size" not in order
    plain = book.submit(symbol=CONTRACT, side="buy", quantity=100, order_type="market", limit_price=2.5)
    assert "product" not in plain


def test_naked_short_option_opens_a_short_position() -> None:
    book = _book()
    order = book.submit(symbol=CONTRACT, side="sell", quantity=100, order_type="market",
                        limit_price=2.5, lot_size=100)
    assert order["status"] == "filled"
    assert book.state["positions"][CONTRACT]["side"] == "sell"


def test_limit_option_order_below_the_market_rests_instead_of_filling() -> None:
    book = _book()
    order = book.submit(symbol=CONTRACT, side="buy", quantity=100, order_type="limit",
                        limit_price=2.0, reference_price=2.5, lot_size=100)
    assert order["status"] == "accepted"
    assert book.state["positions"].get(CONTRACT) is None


def test_model_accepts_product_and_lot_size_and_bounds_the_lot() -> None:
    body = OrderRequest(broker=PORTFOLIO_NAME, symbol=CONTRACT, quantity=100, product="MIS", lot_size=100)
    assert body.product == "MIS" and body.lot_size == 100
    with pytest.raises(ValueError):
        OrderRequest(broker=PORTFOLIO_NAME, symbol=CONTRACT, quantity=100, lot_size=0)


# ------------------------------------------------------------------ route


class _FakeOrder:
    def to_dict(self) -> dict:
        return {"id": "o-1", "status": "filled"}


class _FakePortfolioBroker(PaperPortfolioBroker):
    def __init__(self) -> None:
        self.name = PORTFOLIO_NAME
        self.calls: list[dict] = []

    async def submit_order(self, **kwargs):  # type: ignore[override]
        self.calls.append(kwargs)
        return _FakeOrder()


class _FakeLiveBroker:
    name = "binance:cred"

    def __init__(self) -> None:
        self.calls: list[dict] = []

    async def submit_order(self, **kwargs):
        self.calls.append(kwargs)
        return _FakeOrder()


@pytest.fixture
def client(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", "test-token")
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    monkeypatch.setenv("SHOWME_BROKER", "paper")
    app = build_app(engine_root=None)
    return TestClient(app, headers={"X-ShowMe-Token": "test-token"})


def _use_broker(monkeypatch, fake) -> None:
    import showme.brokers as brokers_mod

    monkeypatch.setattr(brokers_mod, "get_broker", lambda name=None: fake)
    monkeypatch.setattr(broker_routes, "_expected_confirmation_token", lambda name: name)


def _option_body(broker_name: str, **extra) -> dict:
    return {
        "broker": broker_name,
        "symbol": CONTRACT,
        "side": "buy",
        "quantity": 100,
        "order_type": "market",
        "limit_price": 2.5,
        "confirmation_token": broker_name,
        **extra,
    }


def test_portfolio_option_order_forwards_product_and_lot_size(client, monkeypatch) -> None:
    fake = _FakePortfolioBroker()
    _use_broker(monkeypatch, fake)
    r = client.post("/api/broker/orders", json=_option_body(PORTFOLIO_NAME, product="MIS", lot_size=100))
    assert r.status_code == 200, r.text
    call = fake.calls[-1]
    assert call["product"] == "MIS"
    assert call["lot_size"] == 100
    assert call["symbol"] == CONTRACT
    assert call["quantity"] == 100
    assert call["limit_price"] == 2.5


def test_portfolio_order_without_option_tags_keeps_its_old_call_shape(client, monkeypatch) -> None:
    fake = _FakePortfolioBroker()
    _use_broker(monkeypatch, fake)
    r = client.post("/api/broker/orders", json=_option_body(PORTFOLIO_NAME))
    assert r.status_code == 200, r.text
    assert "product" not in fake.calls[-1]
    assert "lot_size" not in fake.calls[-1]


def test_live_venue_refuses_option_tags(client, monkeypatch) -> None:
    live = _FakeLiveBroker()
    _use_broker(monkeypatch, live)
    r = client.post("/api/broker/orders", json=_option_body("binance:cred", lot_size=100))
    assert r.status_code == 400, r.text
    assert "only supported on PAPER portfolios" in r.json()["detail"]
    assert live.calls == []


def test_non_manual_option_order_is_refused_before_queueing(client, monkeypatch) -> None:
    fake = _FakePortfolioBroker()
    _use_broker(monkeypatch, fake)
    r = client.post("/api/broker/orders", json=_option_body(PORTFOLIO_NAME, lot_size=100, origin="bot"))
    assert r.status_code == 400, r.text
    assert "can only be placed manually" in r.json()["detail"]
    assert fake.calls == []
