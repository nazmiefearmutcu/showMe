"""POST /api/broker/orders forwards margin fields to PAPER portfolios only.

Leverage, margin_mode and reduce_only used to be accepted by the request model
and then silently dropped. They now reach a paper:<id> portfolio book, and any
other venue refuses non-default values with a 400 instead of ignoring them.
"""
from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import showme.server_routes.broker as broker_routes
from showme.brokers.paper_book import PaperPortfolioBroker
from showme.server import build_app

PORTFOLIO_NAME = "paper:pf_0123456789ab"


class _FakeOrder:
    def to_dict(self) -> dict:
        return {"id": "o-1", "status": "filled"}


class _FakePortfolioBroker(PaperPortfolioBroker):
    def __init__(self) -> None:  # skip the on-disk book; only the call shape matters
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


def _body(broker_name: str, **extra) -> dict:
    return {
        "broker": broker_name,
        "symbol": "BTC/USDT",
        "side": "buy",
        "quantity": 0.1,
        "order_type": "market",
        "confirmation_token": broker_name,
        **extra,
    }


def test_portfolio_order_forwards_leverage_margin_and_reduce_only(client, monkeypatch):
    fake = _FakePortfolioBroker()
    _use_broker(monkeypatch, fake)
    r = client.post(
        "/api/broker/orders",
        json=_body(PORTFOLIO_NAME, leverage=5, margin_mode="isolated", reduce_only=True),
    )
    assert r.status_code == 200, r.text
    assert fake.calls, "the paper portfolio broker was not called"
    call = fake.calls[-1]
    assert call["leverage"] == 5.0
    assert call["margin_mode"] == "isolated"
    assert call["reduce_only"] is True


def test_portfolio_order_defaults_keep_cross_one_x(client, monkeypatch):
    fake = _FakePortfolioBroker()
    _use_broker(monkeypatch, fake)
    r = client.post("/api/broker/orders", json=_body(PORTFOLIO_NAME))
    assert r.status_code == 200, r.text
    call = fake.calls[-1]
    assert call["leverage"] == 1.0
    assert call["margin_mode"] == "cross"
    assert call["reduce_only"] is False


def test_live_venue_refuses_leverage_instead_of_dropping_it(client, monkeypatch):
    live = _FakeLiveBroker()
    _use_broker(monkeypatch, live)
    r = client.post("/api/broker/orders", json=_body("binance:cred", leverage=5))
    assert r.status_code == 400, r.text
    assert "only supported on PAPER portfolios" in r.json()["detail"]
    assert live.calls == [], "a live venue must not receive a leverage order"


def test_live_venue_plain_order_still_places(client, monkeypatch):
    live = _FakeLiveBroker()
    _use_broker(monkeypatch, live)
    r = client.post("/api/broker/orders", json=_body("binance:cred"))
    assert r.status_code == 200, r.text
    assert len(live.calls) == 1
    assert "leverage" not in live.calls[0]


@pytest.fixture(autouse=True)
def _no_network_quotes(monkeypatch):
    """The route fetches a live hint for market orders; tests never reach the network."""
    import showme.quotes as quotes_mod

    async def _quote(symbol: str) -> dict:
        return {"symbol": symbol, "last": 100.0, "source": "test_fixture", "fetched_at": "2026-01-02T00:00:00+00:00"}

    monkeypatch.setattr(quotes_mod, "fetch_quote_snapshot", _quote)


def test_portfolio_market_order_takes_live_reference_as_argument_not_from_notes(client, monkeypatch):
    fake = _FakePortfolioBroker()
    _use_broker(monkeypatch, fake)
    r = client.post("/api/broker/orders", json=_body(PORTFOLIO_NAME, notes="last:1"))
    assert r.status_code == 200, r.text
    call = fake.calls[-1]
    assert call["reference_price"] == 100.0
    assert "last:" in call["notes"] and call["notes"].startswith("last:1")
    assert "last:100" not in call["notes"]


def test_portfolio_market_order_never_uses_offline_template_quote(client, monkeypatch):
    import showme.quotes as quotes_mod

    async def _template(symbol: str) -> dict:
        return {"symbol": symbol, "last": 78000.0, "source": "showme_quote_template"}

    monkeypatch.setattr(quotes_mod, "fetch_quote_snapshot", _template)
    fake = _FakePortfolioBroker()
    _use_broker(monkeypatch, fake)
    client.post("/api/broker/orders", json=_body(PORTFOLIO_NAME))
    assert fake.calls[-1]["reference_price"] is None


def test_margin_order_from_an_automated_origin_is_refused_not_queued_without_terms(client, monkeypatch):
    # Wave-2 merge guard: the approval queue stores plain orders, so a bot or
    # agent margin order would later fill at 1x. It is refused up front.
    fake = _FakePortfolioBroker()
    _use_broker(monkeypatch, fake)
    r = client.post("/api/broker/orders", json=_body(PORTFOLIO_NAME, leverage=3, origin="agent"))
    assert r.status_code == 400, r.text
    assert "only be placed manually" in r.json()["detail"]
    assert fake.calls == []


def test_portfolio_order_passes_through_the_trading_safety_guard(client, monkeypatch):
    # The merged route sends PAPER portfolio margin terms through guarded_submit.
    import showme.server_routes.broker as routes

    seen: dict = {}
    real = routes.guarded_submit

    async def spy(broker, **kwargs):
        seen.update(kwargs)
        return await real(broker, **kwargs)

    monkeypatch.setattr(routes, "guarded_submit", spy)
    fake = _FakePortfolioBroker()
    _use_broker(monkeypatch, fake)
    r = client.post("/api/broker/orders", json=_body(PORTFOLIO_NAME, leverage=2))
    assert r.status_code == 200, r.text
    assert seen["broker_kwargs"]["leverage"] == 2.0
    assert fake.calls[-1]["leverage"] == 2.0
