"""OSA option basket on the PAPER engine: OCC legs priced from the OSA model.

Quotes are fakes (no network). An OCC option symbol has no equity quote, so a
leg priced only by a live quote is unpriced; a leg carrying ``model_price`` is
priced from the model, labelled as model-priced, and never shown as live.
"""

from __future__ import annotations

import asyncio
import math
from datetime import datetime, timedelta, timezone
from typing import Any

import pytest

from showme.brokers import factory as factory_mod
from showme.brokers import paper_ops
from showme.brokers.paper_book import create_book, load_book

CALL_190 = "AAPL  261218C00190000"
CALL_200 = "AAPL  261218C00200000"


@pytest.fixture(autouse=True)
def _every_strike_listed(monkeypatch):
    """These tests cover placement, not listing: every strike and expiry is listed.

    The listing refusals themselves are covered in test_osa_basket_listing.py.
    """
    from showme.brokers import option_listing

    async def _listed(root: str, expiry: str) -> option_listing.OptionListing:
        strikes = frozenset(float(i) for i in range(1, 5001))
        return option_listing.OptionListing(
            root=root, expiry=expiry, expiries=frozenset({expiry}), calls=strikes, puts=strikes,
        )

    monkeypatch.setattr(option_listing, "yfinance_listing", _listed)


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


# ── model re-marking of option positions (wave 4) ───────────────────────────
EXPIRY_UTC = datetime(2026, 12, 18, 21, 0, tzinfo=timezone.utc)


def _spot_quote(spot: float):
    async def _fn(symbol: str) -> dict[str, Any]:
        if symbol != "AAPL":
            raise RuntimeError(f"no equity quote for {symbol}")
        return {"last": spot, "fetched_at": "2026-11-30T15:00:00+00:00", "source": "test"}

    return _fn


def test_model_price_at_expiry_is_intrinsic_value_per_contract() -> None:
    # Call struck 190 with spot 200 at expiry: 10 per share x 100 = 1000 per contract.
    value = paper_ops.model_option_price(
        CALL_190, 200.0, vol=0.3, rate=0.04, div_yield=0.0, now=EXPIRY_UTC
    )
    assert value == pytest.approx(1000.0)


def test_model_price_matches_black_scholes_at_the_money() -> None:
    now = EXPIRY_UTC - timedelta(days=30)
    value = paper_ops.model_option_price(
        "AAPL  261218C00100000", 100.0, vol=0.2, rate=0.0, div_yield=0.0, now=now
    )
    # ATM call with zero rate: about 0.4 * sigma * sqrt(T) * S per share, x 100.
    t = 30 / 365.0
    approx = 0.4 * 0.2 * math.sqrt(t) * 100.0 * 100.0
    assert value == pytest.approx(approx, rel=0.02)


def test_model_price_refuses_missing_vol_and_bad_symbols() -> None:
    assert paper_ops.model_option_price(CALL_190, 200.0, vol=None, rate=0.0, div_yield=0.0, now=EXPIRY_UTC) is None
    assert paper_ops.model_option_price("AAPL", 200.0, vol=0.3, rate=0.0, div_yield=0.0, now=EXPIRY_UTC) is None


def test_option_position_with_model_inputs_is_marked_from_the_model() -> None:
    book = create_book(name="Options Mark", starting_cash=100_000)
    legs = [{
        "broker": f"paper:{book.id}", "symbol": CALL_190, "side": "buy", "quantity": 1,
        "order_type": "market", "model_price": 300.0,
        "model_iv": 0.3, "model_rate": 0.04, "model_div_yield": 0.0,
    }]
    placed = _run(paper_ops.run_basket(legs, quote_fn=_spot_quote(200.0), confirmations={}, dry_run=False))
    assert placed["placed"] == 1
    state = load_book(book.id).state
    assert state["option_models"][CALL_190]["vol"] == pytest.approx(0.3)

    marked = _run(paper_ops.mark_portfolio(book.id, _spot_quote(200.0)))
    assert CALL_190 in marked["model_marked"]
    assert CALL_190 not in marked["unpriced"]
    assert marked["marked"][CALL_190] > 0
    rows = load_book(book.id).positions_view()
    row = next(r for r in rows if r["symbol"] == CALL_190)
    assert row["mark_source"] == "model"
    assert row["mark_price"] == pytest.approx(marked["marked"][CALL_190])


def test_option_position_without_model_inputs_stays_unpriced_on_mark() -> None:
    book = create_book(name="Options NoModel", starting_cash=100_000)
    legs = [{"broker": f"paper:{book.id}", "symbol": CALL_200, "side": "buy", "quantity": 1,
             "order_type": "market", "model_price": 300.0}]
    _run(paper_ops.run_basket(legs, quote_fn=_spot_quote(200.0), confirmations={}, dry_run=False))
    marked = _run(paper_ops.mark_portfolio(book.id, _spot_quote(200.0)))
    assert CALL_200 in marked["unpriced"]
    assert marked["model_marked"] == []
    assert marked["status"] == "partial"


def test_model_mark_is_unpriced_when_the_underlying_has_no_quote() -> None:
    book = create_book(name="Options NoSpot", starting_cash=100_000)
    legs = [{"broker": f"paper:{book.id}", "symbol": CALL_190, "side": "buy", "quantity": 1,
             "order_type": "market", "model_price": 300.0,
             "model_iv": 0.3, "model_rate": 0.0, "model_div_yield": 0.0}]
    _run(paper_ops.run_basket(legs, quote_fn=_spot_quote(200.0), confirmations={}, dry_run=False))
    marked = _run(paper_ops.mark_portfolio(book.id, _no_quotes()))
    assert CALL_190 in marked["unpriced"]
    assert "AAPL" in marked["unpriced"][CALL_190]


@pytest.mark.parametrize(("field", "bad"), [("model_iv", 0), ("model_iv", 9), ("model_rate", 5), ("model_div_yield", -1)])
def test_model_inputs_out_of_range_are_refused(field, bad) -> None:
    book = create_book(name="Options Bad", starting_cash=100_000)
    leg = {"broker": f"paper:{book.id}", "symbol": CALL_190, "side": "buy", "quantity": 1,
           "order_type": "market", "model_price": 300.0, "model_iv": 0.3,
           "model_rate": 0.0, "model_div_yield": 0.0}
    leg[field] = bad
    result = _run(paper_ops.run_basket([leg], quote_fn=_no_quotes(), confirmations={}, dry_run=False))
    assert result["status"] == "rejected"
    assert field in result["errors"][0]["reason"]
