"""Contract resolution for OSA basket legs against a listed option chain.

A leg whose contract is not on the listed chain refuses the whole basket and names
its position. A chain that cannot be read refuses its legs as unverified. The
yfinance chain parser is tested with a mocked adapter; nothing touches the network.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pandas as pd
import pytest

from showme.brokers import factory as factory_mod
from showme.brokers import paper_ops
from showme.brokers.option_listing import OptionListing, listing_problem, yfinance_listing
from showme.brokers.paper_book import create_book, load_book
from showme.engine.core.base_function import FunctionRegistry

EXPIRY = "2026-12-18"
CALL_190 = "AAPL  261218C00190000"
CALL_200 = "AAPL  261218C00200000"
CALL_195 = "AAPL  261218C00195000"
PUT_190 = "AAPL  261218P00190000"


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


def _run(coro):
    return asyncio.run(coro)


def _no_quotes():
    async def _fn(symbol: str) -> dict[str, Any]:
        raise RuntimeError(f"no equity quote for {symbol}")

    return _fn


def _chain(calls, puts, expiries=None, reads=None):
    """A listing stub: expiry EXPIRY lists the given strikes; every read is recorded."""

    async def _fn(root: str, expiry: str) -> OptionListing | None:
        if reads is not None:
            reads.append((root, expiry))
        return OptionListing(
            root=root,
            expiry=expiry,
            expiries=frozenset(expiries if expiries is not None else {EXPIRY}),
            calls=frozenset(calls),
            puts=frozenset(puts),
        )

    return _fn


def _leg(book_id: str, symbol: str, side: str = "buy", qty: float = 1) -> dict[str, Any]:
    return {"broker": f"paper:{book_id}", "symbol": symbol, "side": side, "quantity": qty,
            "order_type": "market", "model_price": 300.0}


def test_basket_of_listed_contracts_is_placed() -> None:
    book = create_book(name="Listed", starting_cash=100_000)
    legs = [_leg(book.id, CALL_190, "sell", 2), _leg(book.id, CALL_200, "buy", 2)]
    result = _run(paper_ops.run_basket(
        legs, quote_fn=_no_quotes(), confirmations={}, dry_run=False,
        listing_fn=_chain({190.0, 200.0}, set()),
    ))
    assert result["status"] == "ok", result
    assert result["placed"] == 2


def test_unlisted_strike_refuses_the_whole_basket_and_names_the_leg() -> None:
    book = create_book(name="Unlisted strike", starting_cash=100_000)
    legs = [
        _leg(book.id, CALL_190, "sell"),
        _leg(book.id, CALL_195, "buy"),  # 195 is not listed on this chain
        _leg(book.id, CALL_200, "buy"),
    ]
    result = _run(paper_ops.run_basket(
        legs, quote_fn=_no_quotes(), confirmations={}, dry_run=False,
        listing_fn=_chain({190.0, 200.0}, set()),
    ))
    assert result["status"] == "rejected"
    assert result["placed"] == 0
    assert [e["index"] for e in result["errors"]] == [1]
    assert result["errors"][0]["status"] == "unlisted"
    reason = result["errors"][0]["reason"]
    assert "strike 195 CALL is not listed for AAPL 2026-12-18" in reason
    assert "nearest listed: 190, 200" in reason
    assert load_book(book.id).state["orders"] == []


def test_preview_is_refused_for_an_unlisted_leg_too() -> None:
    book = create_book(name="Preview listing", starting_cash=100_000)
    result = _run(paper_ops.run_basket(
        [_leg(book.id, CALL_195)], quote_fn=_no_quotes(), confirmations={}, dry_run=True,
        listing_fn=_chain({190.0}, set()),
    ))
    assert result["status"] == "rejected"
    assert result["errors"][0]["index"] == 0
    assert load_book(book.id).state["orders"] == []


def test_put_side_is_checked_against_the_put_strikes_not_the_calls() -> None:
    book = create_book(name="Put side", starting_cash=100_000)
    result = _run(paper_ops.run_basket(
        [_leg(book.id, PUT_190)], quote_fn=_no_quotes(), confirmations={}, dry_run=True,
        listing_fn=_chain({190.0}, set()),
    ))
    assert result["status"] == "rejected"
    assert "PUT is not listed" in result["errors"][0]["reason"]


def test_unlisted_expiry_is_named() -> None:
    book = create_book(name="Expiry", starting_cash=100_000)
    result = _run(paper_ops.run_basket(
        [_leg(book.id, CALL_190)], quote_fn=_no_quotes(), confirmations={}, dry_run=True,
        listing_fn=_chain({190.0}, set(), expiries={"2027-01-15"}),
    ))
    assert result["status"] == "rejected"
    assert result["errors"][0]["reason"] == "expiry 2026-12-18 is not listed for AAPL"


def test_unreadable_chain_refuses_its_legs_as_unverified() -> None:
    book = create_book(name="Unreadable", starting_cash=100_000)

    async def _down(root: str, expiry: str):
        raise RuntimeError("yahoo returned 503")

    result = _run(paper_ops.run_basket(
        [_leg(book.id, CALL_190), _leg(book.id, CALL_200)], quote_fn=_no_quotes(),
        confirmations={}, dry_run=False, listing_fn=_down,
    ))
    assert result["status"] == "rejected"
    assert [e["index"] for e in result["errors"]] == [0, 1]
    assert all("could not be verified" in e["reason"] for e in result["errors"])
    assert "yahoo returned 503" in result["errors"][0]["reason"]
    assert load_book(book.id).state["orders"] == []


def test_none_listing_is_unverified_not_assumed_listed() -> None:
    book = create_book(name="None listing", starting_cash=100_000)

    async def _none(root: str, expiry: str):
        return None

    result = _run(paper_ops.run_basket(
        [_leg(book.id, CALL_190)], quote_fn=_no_quotes(), confirmations={}, dry_run=True,
        listing_fn=_none,
    ))
    assert result["status"] == "rejected"
    assert "option chain unavailable" in result["errors"][0]["reason"]


def test_one_chain_read_is_shared_by_every_leg_of_the_same_expiry() -> None:
    book = create_book(name="One read", starting_cash=100_000)
    reads: list[tuple[str, str]] = []
    legs = [_leg(book.id, CALL_190), _leg(book.id, CALL_200), _leg(book.id, PUT_190)]
    result = _run(paper_ops.run_basket(
        legs, quote_fn=_no_quotes(), confirmations={}, dry_run=True,
        listing_fn=_chain({190.0, 200.0}, {190.0}, reads=reads),
    ))
    assert result["status"] == "preview", result
    assert reads == [("AAPL", EXPIRY)]


def test_equity_legs_are_not_sent_to_the_option_chain() -> None:
    book = create_book(name="Equity leg", starting_cash=100_000)

    async def _must_not_run(root: str, expiry: str):
        raise AssertionError("an equity leg has no option listing to check")

    legs = [{"broker": f"paper:{book.id}", "symbol": "AAPL", "side": "buy", "quantity": 1,
             "order_type": "market"}]
    result = _run(paper_ops.run_basket(
        legs, quote_fn=_no_quotes(), confirmations={}, dry_run=True, listing_fn=_must_not_run,
    ))
    assert result["status"] != "rejected", result


def test_listing_problem_is_exact_on_strike_and_names_the_side() -> None:
    listing = OptionListing(root="AAPL", expiry=EXPIRY, expiries=frozenset({EXPIRY}),
                            calls=frozenset({190.0}), puts=frozenset({185.0}))
    assert listing_problem(listing, root="AAPL", expiry=EXPIRY, is_call=True, strike=190.0) is None
    assert listing_problem(listing, root="AAPL", expiry=EXPIRY, is_call=False, strike=190.0) is not None
    unverified = listing_problem(None, root="AAPL", expiry=EXPIRY, is_call=True, strike=190.0,
                                 unverified_reason="down")
    assert unverified is not None and unverified.endswith("down")


def test_papr_basket_action_is_registered() -> None:
    # Registration is what the app dispatches on; a missing registration answers "unknown function".
    import showme.engine.functions.trade.papr  # noqa: F401

    assert FunctionRegistry.get("PAPR") is not None


def _patch_chain(monkeypatch, payload, raises=None) -> None:
    from showme.engine.data_sources.equity.yfinance_adapter import YFinanceAdapter

    async def _fetch(self, request):
        if raises is not None:
            raise raises
        return payload

    monkeypatch.setattr(YFinanceAdapter, "fetch", _fetch)


def test_yfinance_listing_reads_strikes_from_the_chain_frames(monkeypatch) -> None:
    _patch_chain(monkeypatch, {
        "expiry": EXPIRY,
        "expiries": [EXPIRY, "2027-01-15"],
        "calls": pd.DataFrame({"strike": [190.0, 200.0, float("nan")]}),
        "puts": pd.DataFrame({"strike": [190.0]}),
    })
    listing = _run(yfinance_listing("AAPL", EXPIRY))
    assert listing is not None
    assert listing.expiries == {EXPIRY, "2027-01-15"}
    assert listing.calls == {190.0, 200.0}
    assert listing.puts == {190.0}


def test_yfinance_listing_reports_an_unlisted_expiry_with_no_strikes(monkeypatch) -> None:
    _patch_chain(monkeypatch, {"expiries": ["2027-01-15"], "calls": pd.DataFrame(), "puts": pd.DataFrame()})
    listing = _run(yfinance_listing("AAPL", EXPIRY))
    assert listing is not None
    assert EXPIRY not in listing.expiries
    assert listing.calls == frozenset()


def test_yfinance_listing_raises_when_the_chain_is_unreadable(monkeypatch) -> None:
    _patch_chain(monkeypatch, None, raises=RuntimeError("network down"))
    with pytest.raises(RuntimeError):
        _run(yfinance_listing("AAPL", EXPIRY))


def test_yfinance_listing_is_none_without_expiries_or_strikes(monkeypatch) -> None:
    _patch_chain(monkeypatch, {"expiries": [], "calls": pd.DataFrame(), "puts": pd.DataFrame()})
    assert _run(yfinance_listing("AAPL", EXPIRY)) is None
    _patch_chain(monkeypatch, {"expiry": EXPIRY, "expiries": [EXPIRY],
                               "calls": pd.DataFrame(), "puts": pd.DataFrame()})
    assert _run(yfinance_listing("AAPL", EXPIRY)) is None
