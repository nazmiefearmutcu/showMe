"""Equity order preview: product types, lot size, margin preview (network mocked)."""
from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from showme.brokers import factory as factory_mod
from showme.brokers.alpaca import AlpacaPaperBroker
from showme.brokers.equity_order import (
    lot_size_error,
    normalise_product_type,
    preview_equity_order,
    reg_t_initial_margin,
    supported_product_types,
    valid_equity_symbol,
)
from showme.server import build_app


# Shaped like AlpacaPaperBroker.account(): coerced top-level fields plus the broker's raw payload.
CASH_ACCOUNT = {"buying_power": 5000.0, "raw": {"buying_power": "5000", "multiplier": "1"}}
MARGIN_ACCOUNT = {"buying_power": 8000.0, "raw": {"buying_power": "8000", "multiplier": "4"}}


def test_normalise_product_type_accepts_known_and_rejects_unknown() -> None:
    assert normalise_product_type(" Intraday ") == "intraday"
    assert normalise_product_type(None) == "delivery"
    with pytest.raises(ValueError):
        normalise_product_type("options")


def test_supported_product_types_follows_broker_multiplier() -> None:
    assert supported_product_types(CASH_ACCOUNT)["supported"] == ["delivery"]
    assert supported_product_types(MARGIN_ACCOUNT)["supported"] == ["delivery", "intraday", "margin"]
    no_field = supported_product_types({"raw": {}})
    assert no_field["supported"] == ["delivery"]
    assert "no multiplier" in no_field["source"]
    assert supported_product_types(None)["supported"] == ["delivery"]


def test_lot_size_error_checks_multiples_and_minimum() -> None:
    assert lot_size_error(10, 1) is None
    assert lot_size_error(10.5, 1) is not None
    assert lot_size_error(0.5, 0.01) is None
    assert lot_size_error(3, None) is None  # unknown lot size is not checked
    assert "minimum" in (lot_size_error(0.5, None, min_order_size=1) or "")


def test_delivery_requires_full_notional_and_reports_balance_after() -> None:
    out = preview_equity_order(quantity=10, price=100.0, product_type="delivery", account=CASH_ACCOUNT)
    assert out["notional"] == 1000.0
    assert out["required_cash"] == 1000.0
    assert out["balance_after"] == 4000.0


def test_intraday_requirement_uses_broker_multiplier() -> None:
    out = preview_equity_order(quantity=10, price=100.0, product_type="intraday", account=MARGIN_ACCOUNT)
    assert out["required_rate"] == 0.25
    assert out["required_cash"] == 250.0
    # Buying power is consumed by the notional, not by the margin requirement.
    assert out["balance_after"] == 7000.0


def test_overnight_margin_is_capped_at_two_times_even_on_a_pdt_account() -> None:
    out = preview_equity_order(quantity=10, price=100.0, product_type="margin", account=MARGIN_ACCOUNT)
    assert out["required_rate"] == 0.5
    assert out["required_cash"] == 500.0
    assert out["balance_after"] == 7000.0
    assert "capped at 2x" in out["required_source"]


def test_buying_power_missing_from_raw_broker_payload_is_a_gap_not_zero() -> None:
    account = {"buying_power": 0.0, "raw": {"multiplier": "1"}}  # account() coerced the missing field to 0
    out = preview_equity_order(quantity=10, price=100.0, product_type="delivery", account=account)
    assert out["buying_power"] is None
    assert out["balance_after"] is None
    assert any("buying power unavailable" in n for n in out["notes"])


def test_valid_equity_symbol_rejects_paths_and_query_text() -> None:
    assert valid_equity_symbol("AAPL")
    assert valid_equity_symbol("brk.b")
    assert not valid_equity_symbol("../account")
    assert not valid_equity_symbol("AAPL?x=1")
    assert not valid_equity_symbol("")


def test_missing_price_and_unknown_multiplier_yield_nulls_with_notes() -> None:
    out = preview_equity_order(quantity=10, price=None, product_type="delivery", account=CASH_ACCOUNT)
    assert out["notional"] is None and out["balance_after"] is None
    assert any("no price" in n for n in out["notes"])
    margin_unknown = preview_equity_order(quantity=10, price=100.0, product_type="margin", account={"buying_power": "9"})
    assert margin_unknown["required_cash"] is None
    assert any("multiplier unknown" in n for n in margin_unknown["notes"])


def test_reg_t_model_margin_is_half_notional_for_long() -> None:
    assert reg_t_initial_margin(10, 100.0, "buy") == pytest.approx(500.0)
    assert reg_t_initial_margin(10, None, "buy") is None


def _alpaca_http(assets: dict[str, Any] | None = None, account: dict[str, Any] | None = None):
    async def _http(method, path, query, body):
        if path == "/v2/account":
            return account if account is not None else {"buying_power": "5000", "multiplier": "1", "cash": "5000"}
        if path.startswith("/v2/assets/"):
            return assets if assets is not None else {
                "symbol": "AAPL", "tradable": True, "fractionable": True,
                "min_trade_increment": "1", "min_order_size": "1",
            }
        raise AssertionError(f"unexpected call {method} {path}")

    return _http


@pytest.mark.asyncio
async def test_alpaca_instrument_meta_reads_increments_from_asset_record() -> None:
    broker = AlpacaPaperBroker(api_key="k", secret="s", http_call=_alpaca_http())
    meta = await broker.instrument_meta("aapl")
    assert meta["lot_size"] == 1.0
    assert meta["min_order_size"] == 1.0
    assert meta["source"] == "alpaca GET /v2/assets"


@pytest.mark.asyncio
async def test_alpaca_instrument_meta_omits_missing_increment_as_none() -> None:
    broker = AlpacaPaperBroker(api_key="k", secret="s", http_call=_alpaca_http(assets={"symbol": "AAPL"}))
    meta = await broker.instrument_meta("AAPL")
    assert meta["lot_size"] is None and meta["min_order_size"] is None


@pytest.fixture
def client(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", "test-token")
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    factory_mod._LIVE.pop("alpaca-preview-test", None)
    factory_mod._REGISTRY.pop("alpaca-preview-test", None)
    app = build_app(engine_root=None)
    return TestClient(app, headers={"X-ShowMe-Token": "test-token"})


def _register(name: str, http) -> None:
    factory_mod.register_broker(name, lambda: AlpacaPaperBroker(api_key="k", secret="s", http_call=http))
    factory_mod._LIVE.pop(name, None)


def test_order_preview_route_uses_broker_account_and_asset(client: TestClient) -> None:
    _register("alpaca-preview-test", _alpaca_http(account={"buying_power": "2000", "multiplier": "2"}))
    r = client.post("/api/broker/order-preview", json={
        "broker": "alpaca-preview-test", "symbol": "aapl", "side": "buy", "quantity": 5,
        "order_type": "limit", "limit_price": 100, "product_type": "intraday",
    })
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["supported"] is True
    assert body["symbol"] == "AAPL"
    assert body["price_source"] == "limit price"
    assert body["lot"]["lot_size"] == 1.0
    assert body["preview"]["required_cash"] == 250.0
    assert body["preview"]["balance_after"] == 1500.0  # 2000 buying power less the 500 notional
    assert body["preview"]["model_initial_margin"] == pytest.approx(250.0)
    assert body["product_types"]["supported"] == ["delivery", "intraday", "margin"]


def test_order_preview_route_flags_unoffered_product_and_bad_lot(client: TestClient) -> None:
    _register("alpaca-preview-test", _alpaca_http(assets={"symbol": "AAPL", "min_trade_increment": "1"}))
    r = client.post("/api/broker/order-preview", json={
        "broker": "alpaca-preview-test", "symbol": "AAPL", "quantity": 2.5,
        "limit_price": 50, "product_type": "margin",
    })
    assert r.status_code == 200
    body = r.json()
    assert body["preview"]["lot_error"] is not None
    assert any("not offered" in n for n in body["preview"]["notes"])


def test_order_preview_route_rejects_path_like_symbol_and_bad_side(client: TestClient) -> None:
    _register("alpaca-preview-test", _alpaca_http())
    bad_symbol = client.post("/api/broker/order-preview", json={
        "broker": "alpaca-preview-test", "symbol": "../account", "quantity": 1, "limit_price": 10,
    })
    assert bad_symbol.status_code == 400
    bad_side = client.post("/api/broker/order-preview", json={
        "broker": "alpaca-preview-test", "symbol": "AAPL", "side": "hold", "quantity": 1, "limit_price": 10,
    })
    assert bad_side.status_code == 400


def test_order_preview_route_rejects_unknown_product_type(client: TestClient) -> None:
    _register("alpaca-preview-test", _alpaca_http())
    r = client.post("/api/broker/order-preview", json={
        "broker": "alpaca-preview-test", "symbol": "AAPL", "quantity": 1,
        "limit_price": 10, "product_type": "futures",
    })
    assert r.status_code == 400


def test_order_preview_route_is_unsupported_for_paper_broker(client: TestClient) -> None:
    r = client.post("/api/broker/order-preview", json={
        "broker": "paper", "symbol": "AAPL", "quantity": 1, "limit_price": 10,
    })
    assert r.status_code == 200
    assert r.json()["supported"] is False


def test_order_preview_route_has_no_price_when_quote_unavailable(client: TestClient, monkeypatch) -> None:
    async def _no_quote(symbol: str):
        return None

    import showme.quotes as quotes

    monkeypatch.setattr(quotes, "fetch_quote_snapshot", _no_quote)
    _register("alpaca-preview-test", _alpaca_http())
    r = client.post("/api/broker/order-preview", json={
        "broker": "alpaca-preview-test", "symbol": "AAPL", "quantity": 1,
    })
    body = r.json()
    assert body["preview"]["notional"] is None
    assert body["price_source"] is None


# ── submit gate: product type and lot size on POST /api/broker/orders ──────────

from fastapi import HTTPException  # noqa: E402

from showme.server_routes.broker import _equity_order_gate  # noqa: E402

CASH_RAW = {"buying_power": "5000", "multiplier": "1", "cash": "5000"}
MARGIN_RAW = {"buying_power": "8000", "multiplier": "4", "cash": "5000"}
ALPACA_NAME = AlpacaPaperBroker(api_key="k", secret="s", http_call=None).name  # typed-label identity
WHOLE_LOT_ASSET = {"symbol": "AAPL", "tradable": True, "min_trade_increment": "1", "min_order_size": "1"}


@pytest.mark.asyncio
async def test_gate_refuses_a_lot_violation_with_the_reason() -> None:
    broker = AlpacaPaperBroker(api_key="k", secret="s", http_call=_alpaca_http(account=CASH_RAW, assets=WHOLE_LOT_ASSET))
    with pytest.raises(HTTPException) as exc:
        await _equity_order_gate(broker, "AAPL", 2.5, "delivery")
    assert exc.value.status_code == 400
    assert "lot size" in exc.value.detail


@pytest.mark.asyncio
async def test_gate_refuses_a_product_type_the_account_does_not_offer() -> None:
    broker = AlpacaPaperBroker(api_key="k", secret="s", http_call=_alpaca_http(account=CASH_RAW, assets=WHOLE_LOT_ASSET))
    with pytest.raises(HTTPException) as exc:
        await _equity_order_gate(broker, "AAPL", 5, "intraday")
    assert exc.value.status_code == 400
    assert "not offered by this account" in exc.value.detail


@pytest.mark.asyncio
async def test_gate_passes_an_offered_product_and_a_lot_multiple_and_echoes_the_type() -> None:
    broker = AlpacaPaperBroker(api_key="k", secret="s", http_call=_alpaca_http(account=MARGIN_RAW, assets=WHOLE_LOT_ASSET))
    assert await _equity_order_gate(broker, "AAPL", 5, "intraday") == "intraday"


@pytest.mark.asyncio
async def test_gate_defaults_to_delivery_when_no_product_type_is_given() -> None:
    broker = AlpacaPaperBroker(api_key="k", secret="s", http_call=_alpaca_http(account=CASH_RAW, assets=WHOLE_LOT_ASSET))
    assert await _equity_order_gate(broker, "AAPL", 5, None) == "delivery"


@pytest.mark.asyncio
async def test_gate_fails_closed_when_the_instrument_record_is_unreadable() -> None:
    async def _http(method, path, query, body):
        if path == "/v2/account":
            return CASH_RAW
        raise RuntimeError("assets endpoint down")

    broker = AlpacaPaperBroker(api_key="k", secret="s", http_call=_http)
    with pytest.raises(HTTPException) as exc:
        await _equity_order_gate(broker, "AAPL", 5, "delivery")
    assert exc.value.status_code == 503
    assert "lot size cannot be verified" in exc.value.detail


@pytest.mark.asyncio
async def test_gate_rejects_an_unknown_product_type_on_every_venue() -> None:
    with pytest.raises(HTTPException) as exc:
        await _equity_order_gate(object(), "AAPL", 1, "options")
    assert exc.value.status_code == 400


@pytest.mark.asyncio
async def test_gate_leaves_paper_orders_unaffected_by_the_lot_rule() -> None:
    # A non-Alpaca venue only gets the format check: a fractional quantity passes.
    assert await _equity_order_gate(object(), "AAPL", 2.5, None) == "delivery"


def test_submit_route_refuses_a_lot_violation_before_sending(client: TestClient) -> None:
    _register("alpaca-preview-test", _alpaca_http(account=CASH_RAW, assets=WHOLE_LOT_ASSET))
    r = client.post("/api/broker/orders", json={
        "broker": "alpaca-preview-test", "symbol": "AAPL", "side": "buy", "quantity": 2.5,
        "order_type": "limit", "limit_price": 100, "confirmation_token": ALPACA_NAME,
    })
    assert r.status_code == 400, r.text
    assert "lot size" in r.json()["detail"]


def test_submit_route_refuses_a_product_type_the_account_lacks(client: TestClient) -> None:
    _register("alpaca-preview-test", _alpaca_http(account=CASH_RAW, assets=WHOLE_LOT_ASSET))
    r = client.post("/api/broker/orders", json={
        "broker": "alpaca-preview-test", "symbol": "AAPL", "side": "buy", "quantity": 5,
        "order_type": "limit", "limit_price": 100, "product_type": "margin",
        "confirmation_token": ALPACA_NAME,
    })
    assert r.status_code == 400, r.text
    assert "not offered" in r.json()["detail"]


def test_submit_route_refuses_an_unknown_product_type(client: TestClient) -> None:
    r = client.post("/api/broker/orders", json={
        "broker": "paper", "symbol": "AAPL", "side": "buy", "quantity": 1,
        "order_type": "limit", "limit_price": 100, "product_type": "options",
        "confirmation_token": "paper",
    })
    assert r.status_code == 400, r.text


def test_submit_route_leaves_paper_orders_unaffected_by_the_lot_rule(client: TestClient) -> None:
    r = client.post("/api/broker/orders", json={
        "broker": "paper", "symbol": "AAPL", "side": "buy", "quantity": 2.5,
        "order_type": "limit", "limit_price": 100, "confirmation_token": "paper",
    })
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["product_type"] == "delivery"
    assert body["order"]["product_type"] == "delivery"
