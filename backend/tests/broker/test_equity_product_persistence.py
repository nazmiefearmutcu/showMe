"""Equity product type stored on the PAPER order record, and the labelled margin model in EMSX.

The product type (delivery | intraday | margin) is written onto the order itself,
so the ledger shows what was chosen at entry. An unknown type is refused before
anything is recorded. The EMSX margin figure is the Reg-T model estimate from
margin_engine for equity tickets; every other asset class says no model applies.
No network and no broker call: the book is in memory.
"""
from __future__ import annotations

import pytest

from showme.brokers.base import BrokerError
from showme.brokers.paper_book import PaperBook
from showme.engine.functions.trade._funcs import _margin_model_preview


def _book() -> PaperBook:
    return PaperBook.new(name="Equity", starting_cash=100_000.0, slippage_bps=0.0, fee_bps=0.0)


def test_product_type_is_stored_on_the_order_record() -> None:
    book = _book()
    order = book.submit(
        symbol="AAPL", side="buy", quantity=5, order_type="market",
        reference_price=100.0, product_type="intraday",
    )
    assert order["product_type"] == "intraday"
    assert book.state["orders"][-1]["product_type"] == "intraday"


def test_product_type_is_normalised_to_lower_case() -> None:
    book = _book()
    order = book.submit(
        symbol="AAPL", side="buy", quantity=1, order_type="market",
        reference_price=100.0, product_type="  Margin ",
    )
    assert order["product_type"] == "margin"


def test_unknown_product_type_is_refused_and_nothing_is_recorded() -> None:
    book = _book()
    with pytest.raises(BrokerError, match="unknown product_type"):
        book.submit(
            symbol="AAPL", side="buy", quantity=1, order_type="market",
            reference_price=100.0, product_type="options",
        )
    assert book.state["orders"] == []


def test_orders_without_a_product_type_do_not_get_one_invented() -> None:
    book = _book()
    order = book.submit(symbol="AAPL", side="buy", quantity=1, order_type="market", reference_price=100.0)
    assert "product_type" not in order


def test_equity_margin_model_is_the_labelled_reg_t_estimate() -> None:
    out = _margin_model_preview(asset_class="EQUITY", quantity=5.0, price=100.0, side="buy")
    assert out["model"] == "Reg-T initial margin (margin_engine, 50%)"
    # Reg-T initial margin on a long is half the notional: 5 x 100 x 50%.
    assert out["initial_margin"] == pytest.approx(250.0)
    assert "not a broker figure" in out["note"]


def test_equity_margin_without_a_price_is_a_gap_with_a_reason() -> None:
    out = _margin_model_preview(asset_class="EQUITY", quantity=5.0, price=None, side="buy")
    assert out["initial_margin"] is None
    assert "no price" in out["note"]


def test_non_equity_ticket_states_that_no_margin_model_applies() -> None:
    out = _margin_model_preview(asset_class="CRYPTO", quantity=5.0, price=100.0, side="buy")
    assert out["model"] is None
    assert out["initial_margin"] is None
    assert "no margin model for CRYPTO" in out["note"]
