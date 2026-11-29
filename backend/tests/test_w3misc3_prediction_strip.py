"""POLY 24h change for the dashboard prediction strip (Polymarket and Kalshi).

Network is never touched: only the pure normalisers and the registry are used.
"""

from __future__ import annotations

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.alt import kalshi_adapter as kalshi
from showme.engine.functions.misc import poly as poly_mod


def test_poly_is_registered_for_the_dispatcher() -> None:
    assert FunctionRegistry.get("POLY") is not None


def test_kalshi_change_24h_is_yes_minus_prior_yes_when_both_are_published() -> None:
    row = kalshi.normalize_market({
        "ticker": "KXFED-25DEC-T4.25",
        "yes_bid_dollars": "0.4000",
        "yes_ask_dollars": "0.4400",
        "last_price_dollars": "0.4200",
        "previous_price_dollars": "0.3800",
        "status": "active",
    })
    assert row is not None
    assert row["yes_price"] == pytest.approx(0.42)
    assert row["change_24h"] == pytest.approx(0.04)


def test_kalshi_change_24h_is_a_gap_without_a_prior_price() -> None:
    row = kalshi.normalize_market({
        "ticker": "KXFED-25DEC-T4.25",
        "yes_bid_dollars": "0.4000",
        "yes_ask_dollars": "0.4400",
        "status": "active",
    })
    assert row is not None
    assert row["change_24h"] is None


def test_kalshi_change_24h_is_a_gap_when_the_current_price_is_missing() -> None:
    row = kalshi.normalize_market({
        "ticker": "KXX-1",
        "previous_price_dollars": "0.3000",
        "status": "active",
    })
    assert row is not None
    assert row["yes_price"] is None
    assert row["change_24h"] is None


def test_polymarket_shape_carries_one_day_change_or_a_gap() -> None:
    shaped = poly_mod._shape_market({
        "slug": "fed-cut",
        "question": "Fed cut?",
        "outcomes": '["Yes", "No"]',
        "outcomePrices": '["0.61", "0.39"]',
        "oneDayPriceChange": -0.02,
    })
    assert shaped["change_24h"] == pytest.approx(-0.02)
    assert shaped["yes_price"] == pytest.approx(0.61)

    gap = poly_mod._shape_market({
        "slug": "fed-cut",
        "outcomes": '["Yes", "No"]',
        "outcomePrices": '["0.61", "0.39"]',
    })
    assert gap["change_24h"] is None


def test_outcome_rows_attach_change_only_to_the_yes_outcome() -> None:
    rows = poly_mod._expand_outcome_rows([{
        "slug": "fed-cut",
        "question": "Fed cut?",
        "outcomes": "Yes, No",
        "outcome_prices": "0.61, 0.39",
        "change_24h": 0.03,
    }])
    by_outcome = {r["outcome"]: r for r in rows}
    assert by_outcome["Yes"]["change_24h"] == pytest.approx(0.03)
    assert by_outcome["No"]["change_24h"] is None
