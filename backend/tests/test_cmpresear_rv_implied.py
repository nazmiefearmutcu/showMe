"""RV implied price: the ratios filter and the quote currency (research-peer-implied-price).

Pure helper tests on ``_implied_price_block``; no network is used.
"""

from __future__ import annotations

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.equity.rv import _implied_price_block, _selected_ratios

TARGET = {
    "symbol": "AAPL",
    "price": 100.0,
    "currency": "try",
    "pe": 25.0,
    "ps": 5.0,
    "pb": 4.0,
    "ev_ebitda": 12.0,
    "enterprise_value": 1200.0,
    "marketCap": 1000.0,
    "shares_outstanding": 10.0,
}
PEER = {"pe": 30.0, "ps": 6.0, "pb": 5.0, "ev_ebitda": 15.0}


def _keys(block: dict) -> list[str]:
    return [item["key"] for item in block["items"]]


def test_rv_is_registered() -> None:
    assert FunctionRegistry.get("RV") is not None


def test_no_ratio_filter_computes_every_multiple() -> None:
    block = _implied_price_block(TARGET, PEER, ["MSFT"], selected=None)
    assert _keys(block) == ["pe", "ev_ebitda", "ps", "pb"]


def test_ratio_filter_restricts_the_implied_multiples() -> None:
    selected, unknown = _selected_ratios("pe_ttm,pb")
    assert unknown == []
    block = _implied_price_block(TARGET, PEER, ["MSFT"], selected=selected)
    assert _keys(block) == ["pe", "pb"]
    # The multiples the user did not pick are not reported as failures either.
    assert block["skipped"] == []


def test_ratio_filter_on_a_yield_leaves_no_implied_multiple() -> None:
    selected, _ = _selected_ratios("dividend_yield")
    block = _implied_price_block(TARGET, PEER, ["MSFT"], selected=selected)
    assert block["items"] == []
    assert block["average"] is None


def test_block_carries_the_target_quote_currency_upper_cased() -> None:
    block = _implied_price_block(TARGET, PEER, ["MSFT"])
    assert block["currency"] == "TRY"


def test_block_currency_is_null_when_the_provider_gave_none() -> None:
    target = {k: v for k, v in TARGET.items() if k != "currency"}
    block = _implied_price_block(target, PEER, ["MSFT"])
    assert block["currency"] is None


def test_pence_quote_code_keeps_its_case_so_prices_are_not_read_as_pounds() -> None:
    # yfinance reports London prices in pence as "GBp"; upper-casing it to "GBP" would
    # label a price 100 times too large as pounds (review fix).
    from showme.engine.functions.equity.rv import _quote_currency

    assert _quote_currency("GBp") == "GBp"
    assert _quote_currency("try") == "TRY"
    assert _quote_currency("USD") == "USD"
    assert _quote_currency("  ") is None
    assert _quote_currency(None) is None
    block = _implied_price_block({**TARGET, "currency": "GBp"}, PEER, ["MSFT"])
    assert block["currency"] == "GBp"
