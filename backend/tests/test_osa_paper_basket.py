"""OSA option basket on the PAPER engine: OCC legs priced from the OSA model.

Quotes are fakes (no network). An OCC option symbol has no equity quote, so a
leg priced only by a live quote is unpriced; a leg carrying ``model_price`` is
priced from the model, labelled as model-priced, and never shown as live.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from showme.brokers import factory as factory_mod
from showme.brokers import paper_ops
from showme.brokers.paper_book import create_book, load_book

CALL_190 = "AAPL  261218C00190000"
CALL_200 = "AAPL  261218C00200000"


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path / "home"))
    snap_reg = dict(factory_mod._REGISTRY)
    snap_live = dict(factory_mod._LIVE)
    yield
    factory_mod._REGISTRY.clear()
    factory_mod._REGISTRY.update(snap_reg)
    factory_mod._LIVE.clear()
    factory_mod._LIVE.update(snap_live)


def _no_quotes():
    async def _fn(symbol: str) -> dict[str, Any]:
        raise RuntimeError(f"no equity quote for {symbol}")

    return _fn


def _run(coro):
    return asyncio.run(coro)


def test_occ_legs_are_placed_at_the_model_price_and_labelled_model_priced() -> None:
    book = create_book(name="Options A", starting_cash=100_000)
    legs = [
        {"broker": f"paper:{book.id}", "symbol": CALL_190, "side": "sell", "quantity": 2,
         "order_type": "market", "model_price": 510.0},
        {"broker": f"paper:{book.id}", "symbol": CALL_200, "side": "buy", "quantity": 2,
         "order_type": "market", "model_price": 325.0},
    ]
    result = _run(paper_ops.run_basket(legs, quote_fn=_no_quotes(), confirmations={}, dry_run=False))
    assert result["status"] == "ok", result
    assert result["placed"] == 2
    assert result["model_priced_legs"] == 2
    short, long_ = result["legs"]
    assert short["symbol"] == CALL_190 and short["price_source"] == "model"
    assert short["reference_price"] == 510.0
    assert short["notional"] == pytest.approx(1020.0)
    assert long_["reference_price"] == 325.0
    assert "model-priced" in short["label"]
    state = load_book(book.id).state
    assert state["positions"][CALL_190]["side"] == "sell"
    assert state["positions"][CALL_190]["quantity"] == pytest.approx(2)
    assert state["positions"][CALL_200]["side"] == "buy"
    assert state["positions"][CALL_200]["quantity"] == pytest.approx(2)


def test_occ_leg_without_a_model_price_stays_unpriced_and_is_not_filled() -> None:
    book = create_book(name="Options B", starting_cash=100_000)
    legs = [{"broker": f"paper:{book.id}", "symbol": CALL_190, "side": "buy", "quantity": 1,
             "order_type": "market"}]
    result = _run(paper_ops.run_basket(legs, quote_fn=_no_quotes(), confirmations={}, dry_run=False))
    row = result["legs"][0]
    assert row["reference_price"] is None
    assert row["price_source"] is None
    assert row["status"] == "failed"
    assert load_book(book.id).state["positions"].get(CALL_190) is None


def test_preview_prices_model_legs_without_placing_anything() -> None:
    book = create_book(name="Options C", starting_cash=100_000)
    legs = [{"broker": f"paper:{book.id}", "symbol": CALL_190, "side": "buy", "quantity": 1,
             "order_type": "market", "model_price": 300.0}]
    result = _run(paper_ops.run_basket(legs, quote_fn=_no_quotes(), confirmations={}, dry_run=True))
    assert result["status"] == "preview"
    assert result["legs"][0]["price_source"] == "model"
    assert load_book(book.id).state["orders"] == []


def test_model_price_is_refused_for_a_non_option_symbol() -> None:
    book = create_book(name="Options D", starting_cash=100_000)
    legs = [{"broker": f"paper:{book.id}", "symbol": "AAPL", "side": "buy", "quantity": 1,
             "order_type": "market", "model_price": 300.0}]
    result = _run(paper_ops.run_basket(legs, quote_fn=_no_quotes(), confirmations={}, dry_run=False))
    assert result["status"] == "rejected"
    assert "OCC option symbols" in result["errors"][0]["reason"]
    assert load_book(book.id).state["orders"] == []


@pytest.mark.parametrize("bad", [0, -5.0, "abc", float("inf")])
def test_model_price_must_be_a_positive_finite_number(bad) -> None:
    book = create_book(name="Options E", starting_cash=100_000)
    legs = [{"broker": f"paper:{book.id}", "symbol": CALL_190, "side": "buy", "quantity": 1,
             "order_type": "market", "model_price": bad}]
    result = _run(paper_ops.run_basket(legs, quote_fn=_no_quotes(), confirmations={}, dry_run=False))
    assert result["status"] == "rejected"
    assert result["errors"][0]["index"] == 0
