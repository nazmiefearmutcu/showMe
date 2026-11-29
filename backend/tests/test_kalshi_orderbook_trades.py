"""Kalshi: *_dollars and *_fp field names, cents fallback, orderbook, trades and POLYD routing.

Fixtures mirror the public Kalshi trade-API response shapes verified on 2026-11-29.
No test touches the network.
"""

from __future__ import annotations

import asyncio
from typing import Any

import httpx
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.data_sources.alt import kalshi_adapter as kalshi
from showme.engine.functions.misc import poly as poly_mod
from showme.engine.functions.misc import poly_detail as polyd_mod
from showme.providers import _http


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


# ── *_dollars and *_fp names, cents fallback ───────────────────────────────

def test_live_fp_fields_supply_volume_and_open_interest() -> None:
    row = kalshi.normalize_market({
        "ticker": "KX-LIVE", "title": "Live shape", "yes_bid_dollars": "0.4000",
        "yes_ask_dollars": "0.4400", "no_bid_dollars": "0.5600", "no_ask_dollars": "0.6000",
        "volume_fp": "1234.50", "volume_24h_fp": "88.00", "open_interest_fp": "5000.25",
        "last_price_dollars": "0.4200", "previous_price_dollars": "0.3700",
    })
    assert row is not None
    assert row["volume"] == pytest.approx(1234.5)
    assert row["volume_24h"] == pytest.approx(88.0)
    assert row["open_interest"] == pytest.approx(5000.25)
    assert row["yes_price"] == pytest.approx(0.42)
    assert row["no_price"] == pytest.approx(0.58)
    assert row["change_24h"] == pytest.approx(0.05)


def test_legacy_volume_and_open_interest_are_the_fallback() -> None:
    row = kalshi.normalize_market({"ticker": "OLD", "volume": 900, "open_interest": 77})
    assert row is not None
    assert row["volume"] == pytest.approx(900.0)
    assert row["open_interest"] == pytest.approx(77.0)


def test_cents_fallback_is_used_only_when_dollars_are_absent() -> None:
    dollars = kalshi.normalize_market({"ticker": "D", "yes_bid_dollars": "0.30", "yes_ask_dollars": "0.40",
                                       "yes_bid": 99, "yes_ask": 99})
    assert dollars is not None and dollars["yes_price"] == pytest.approx(0.35)
    cents = kalshi.normalize_market({"ticker": "C", "yes_bid": 30, "yes_ask": 40})
    assert cents is not None and cents["yes_price"] == pytest.approx(0.35)


def test_zero_bid_is_not_a_mid_and_is_not_fabricated() -> None:
    row = kalshi.normalize_market({"ticker": "Z", "yes_bid_dollars": "0.0000", "yes_ask_dollars": "1.0000",
                                   "last_price_dollars": "0.0000"})
    assert row is not None
    # Updated 2026-11-29: a 0.0000 last price means no print happened, so it is a
    # gap. The old expectation (a 0.0 last_trade price) turned silence into a price.
    assert row["yes_price"] is None
    assert row["price_basis"] is None


def test_missing_volume_stays_null_not_zero() -> None:
    row = kalshi.normalize_market({"ticker": "NOVOL", "title": "No volume published"})
    assert row is not None
    assert row["volume"] is None
    assert row["open_interest"] is None


# ── orderbook ──────────────────────────────────────────────────────────────

BOOK = {
    "orderbook_fp": {
        "yes_dollars": [["0.5800", "100.00"], ["0.5900", "50.00"]],
        "no_dollars": [["0.3900", "40.00"], ["0.4000", "25.00"]],
    }
}


def test_orderbook_builds_yes_bids_and_complement_asks() -> None:
    book = kalshi.parse_orderbook(BOOK)
    # YES bids: best first. YES asks are 1 - NO bid: 0.60 (size 25) then 0.61 (size 40).
    assert [b["price"] for b in book["bids"]] == [0.59, 0.58]
    assert [a["price"] for a in book["asks"]] == [0.6, 0.61]
    assert book["best_bid"] == pytest.approx(0.59)
    assert book["best_ask"] == pytest.approx(0.6)
    assert book["mid"] == pytest.approx(0.595)
    assert book["spread"] == pytest.approx(0.01)
    assert book["bids"][0]["total"] == pytest.approx(50.0)
    assert book["bids"][1]["total"] == pytest.approx(150.0)
    assert book["tick"] is None


def test_one_sided_book_has_null_mid_and_spread() -> None:
    book = kalshi.parse_orderbook({"orderbook_fp": {"yes_dollars": [["0.3000", "5"]], "no_dollars": []}})
    assert book["best_bid"] == pytest.approx(0.3)
    assert book["best_ask"] is None
    assert book["mid"] is None
    assert book["spread"] is None
    assert book["asks"] == []


def test_empty_or_malformed_book_is_empty_never_zero_levels() -> None:
    book = kalshi.parse_orderbook({"orderbook_fp": {"yes_dollars": [["bad"], None, ["0.2", "0"]], "no_dollars": None}})
    assert book["bids"] == [] and book["asks"] == []
    assert book["best_bid"] is None and book["mid"] is None


def test_legacy_cents_orderbook_is_divided_by_100() -> None:
    book = kalshi.parse_orderbook({"orderbook": {"yes": [[30, 10]], "no": [[60, 5]]}})
    assert book["best_bid"] == pytest.approx(0.30)
    assert book["best_ask"] == pytest.approx(0.40)


# ── trades ─────────────────────────────────────────────────────────────────

def test_trades_use_yes_price_and_derive_it_from_no_when_needed() -> None:
    trades = kalshi.parse_trades({"trades": [
        {"trade_id": "a", "ticker": "T", "created_time": "2026-11-29T10:00:00Z",
         "yes_price_dollars": "0.3700", "no_price_dollars": "0.6300", "count_fp": "21.65",
         "taker_side": "no"},
        {"trade_id": "b", "ticker": "T", "created_time": "2026-11-29T10:01:00Z",
         "no_price_dollars": "0.2500", "count": 3, "taker_side": "yes", "is_block_trade": True},
        {"trade_id": "c", "ticker": "T"},
    ]})
    assert trades[0]["price"] == pytest.approx(0.37)
    assert trades[0]["size"] == pytest.approx(21.65)
    assert trades[0]["taker_side"] == "no"
    assert trades[1]["price"] == pytest.approx(0.75)
    assert trades[1]["size"] == pytest.approx(3.0)
    assert trades[1]["is_block_trade"] is True
    assert trades[2]["price"] is None and trades[2]["size"] is None


def test_parse_trades_rejects_non_list_payloads() -> None:
    assert kalshi.parse_trades({"trades": "nope"}) == []
    assert kalshi.parse_trades(None) == []


def test_ticker_validation_refuses_path_injection() -> None:
    assert kalshi.valid_ticker("KXBTC15M-26NOV290930-30")
    assert not kalshi.valid_ticker("../etc")
    assert not kalshi.valid_ticker("A?x=1")
    assert not kalshi.valid_ticker("")


# ── fetch functions over a mock transport ───────────────────────────────────

def _kalshi_transport(request: httpx.Request) -> httpx.Response:
    if request.url.path.endswith("/orderbook"):
        return httpx.Response(200, json=BOOK)
    if request.url.path.endswith("/markets/trades"):
        assert request.url.params["ticker"] == "KX-OK"
        return httpx.Response(200, json={"trades": [{"ticker": "KX-OK", "yes_price_dollars": "0.5000",
                                                     "count_fp": "2"}]})
    return httpx.Response(404, json={"msg": "not found"})


def test_fetch_orderbook_and_trades_hit_the_keyless_endpoints() -> None:
    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(_kalshi_transport)) as client:
            book = await kalshi.fetch_orderbook(client, "KX-OK")
            trades = await kalshi.fetch_trades(client, "KX-OK")
        return book, trades

    book, trades = _run(run())
    assert book["best_bid"] == pytest.approx(0.59)
    assert trades[0]["price"] == pytest.approx(0.5)


def test_fetch_refuses_an_invalid_ticker_before_any_request() -> None:
    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(_kalshi_transport)) as client:
            await kalshi.fetch_orderbook(client, "../bad")

    with pytest.raises(ValueError):
        _run(run())


# ── POLYD routing for exchange=kalshi ───────────────────────────────────────

@pytest.fixture
def kalshi_http(monkeypatch: pytest.MonkeyPatch):
    client = httpx.AsyncClient(transport=httpx.MockTransport(_kalshi_transport))

    async def _get_client():
        return client

    monkeypatch.setattr(_http, "get_client", _get_client)
    return client


def test_polyd_kalshi_book_returns_the_ladder_with_kalshi_source(kalshi_http) -> None:
    result = _run(polyd_mod.POLYDFunction(FunctionDeps()).execute(exchange="kalshi", section="book", slug="KX-OK"))
    assert result.data["status"] == "ok"
    assert result.data["exchange"] == "kalshi"
    assert result.data["slug"] == "KX-OK"  # ticker keeps its case
    assert result.data["book"]["best_bid"] == pytest.approx(0.59)
    assert result.sources == ["kalshi"]


def test_polyd_kalshi_trades_section(kalshi_http) -> None:
    result = _run(polyd_mod.POLYDFunction(FunctionDeps()).execute(exchange="kalshi", section="trades", slug="KX-OK"))
    assert result.data["status"] == "ok"
    assert result.data["trades"][0]["size"] == pytest.approx(2.0)


def test_polyd_kalshi_unsupported_section_is_unavailable_not_fabricated(kalshi_http) -> None:
    result = _run(polyd_mod.POLYDFunction(FunctionDeps()).execute(exchange="kalshi", section="holders", slug="KX-OK"))
    assert result.data["status"] == "unavailable"
    assert result.sources == []


def test_polyd_kalshi_missing_ticker_is_invalid_input(kalshi_http) -> None:
    result = _run(polyd_mod.POLYDFunction(FunctionDeps()).execute(exchange="kalshi", section="book", slug=""))
    assert result.data["status"] == "invalid_input"


def test_polyd_kalshi_outage_names_the_feed_and_lists_no_source(monkeypatch: pytest.MonkeyPatch) -> None:
    def down(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, json={"msg": "down"})

    client = httpx.AsyncClient(transport=httpx.MockTransport(down))

    async def _get_client():
        return client

    monkeypatch.setattr(_http, "get_client", _get_client)
    result = _run(polyd_mod.POLYDFunction(FunctionDeps()).execute(exchange="kalshi", section="book", slug="KX-OK"))
    assert result.data["status"] == "provider_unavailable"
    assert result.data["data_mode"] == "not_configured"
    assert result.sources == []


# ── POLY on Kalshi: the default ranking and the disclosure ─────────────────

def test_poly_kalshi_default_sort_is_liquidity_and_floor_keeps_unknown(monkeypatch: pytest.MonkeyPatch) -> None:
    markets = [
        kalshi.normalize_market({"ticker": "LOW", "title": "Thin", "yes_bid_dollars": "0.2", "yes_ask_dollars": "0.3",
                                 "liquidity_dollars": "500"}),
        kalshi.normalize_market({"ticker": "HIGH", "title": "Deep", "yes_bid_dollars": "0.6", "yes_ask_dollars": "0.7",
                                 "liquidity_dollars": "90000"}),
        kalshi.normalize_market({"ticker": "NONE", "title": "No liquidity published", "yes_bid_dollars": "0.5",
                                 "yes_ask_dollars": "0.52"}),
    ]

    async def _fetch(client: Any, *, status: str | None, limit: int = 200):
        return markets

    monkeypatch.setattr(kalshi, "fetch_markets", _fetch)

    async def _client():
        return object()

    monkeypatch.setattr(_http, "get_client", _client)
    result = _run(poly_mod.POLYFunction(FunctionDeps()).execute(exchange="kalshi", status="open",
                                                                min_liquidity_usd=10_000))
    assert [m["slug"] for m in result.data["markets"]] == ["HIGH", "NONE"]
    assert result.data["liquidity_floor_removed"] == 1
    assert result.data["liquidity_unknown"] == 1
    assert result.data["total"] == 2


def test_poly_kalshi_paging_slices_the_sorted_window(monkeypatch: pytest.MonkeyPatch) -> None:
    markets = [
        kalshi.normalize_market({"ticker": f"K{i}", "title": f"M{i}", "yes_bid_dollars": "0.4",
                                 "yes_ask_dollars": "0.5", "liquidity_dollars": str(1000 * (i + 1))})
        for i in range(5)
    ]

    async def _fetch(client: Any, *, status: str | None, limit: int = 200):
        return markets

    monkeypatch.setattr(kalshi, "fetch_markets", _fetch)

    async def _client():
        return object()

    monkeypatch.setattr(_http, "get_client", _client)
    page = _run(poly_mod.POLYFunction(FunctionDeps()).execute(exchange="kalshi", status="open", limit=2,
                                                              offset=2, min_liquidity_usd=0))
    assert [m["slug"] for m in page.data["markets"]] == ["K2", "K1"]
    assert page.data["total"] == 5
    assert page.data["has_more"] is True


def test_kalshi_registration_is_unchanged() -> None:
    assert FunctionRegistry.get("POLY") is not None
    assert FunctionRegistry.get("POLYD") is not None


# ── Zero prices are gaps (live probe: untraded markets send 0.0000) ────────

def test_zero_last_and_previous_price_are_gaps_not_prices() -> None:
    row = kalshi.normalize_market({"ticker": "Z", "last_price_dollars": "0.0000",
                                   "previous_price_dollars": "0.0000"})
    assert row["yes_price"] is None
    assert row["no_price"] is None
    assert row["change_24h"] is None


def test_last_trade_is_used_without_a_quote_and_no_change_without_prior_print() -> None:
    row = kalshi.normalize_market({"ticker": "L", "last_price_dollars": "0.4200",
                                   "previous_price_dollars": "0.0000"})
    assert row["yes_price"] == 0.42
    assert row["price_basis"] == "last_trade"
    assert row["no_price"] == 0.58
    assert row["no_price_basis"] == "derived_from_yes"
    assert row["change_24h"] is None


def test_poly_kalshi_sort_scope_is_disclosed(monkeypatch: pytest.MonkeyPatch) -> None:
    markets = [kalshi.normalize_market({"ticker": "A", "title": "A", "yes_bid_dollars": "0.4",
                                        "yes_ask_dollars": "0.5"})]

    async def _fetch(client: Any, *, status: str | None, limit: int = 200):
        return markets

    monkeypatch.setattr(kalshi, "fetch_markets", _fetch)

    async def _client():
        return object()

    monkeypatch.setattr(_http, "get_client", _client)
    result = _run(poly_mod.POLYFunction(FunctionDeps()).execute(exchange="kalshi", status="open", sort="volume"))
    assert any("no server-side sort" in w for w in result.warnings)


# ── review fixes: strict ticker shape and zero print prices ─────────────────

def test_ticker_must_fully_match_and_contain_an_identifier() -> None:
    assert not kalshi.valid_ticker("KX-OK\n")      # `$` used to accept a trailing newline
    assert not kalshi.valid_ticker("..")           # dot segments walk the URL path
    assert not kalshi.valid_ticker(".")
    assert not kalshi.valid_ticker("...")
    assert kalshi.valid_ticker("KX.OK-1_2")


def test_zero_trade_price_is_a_gap_not_a_zero_print() -> None:
    rows = kalshi.parse_trades({"trades": [{"ticker": "K", "yes_price_dollars": "0.0000",
                                            "no_price_dollars": "0.0000", "count_fp": "1"}]})
    assert rows[0]["price"] is None
    assert rows[0]["no_price"] is None


def test_polyd_invalid_ticker_names_its_data_mode_in_metadata() -> None:
    result = _run(polyd_mod.POLYDFunction(FunctionDeps()).execute(exchange="kalshi", section="book", slug=".."))
    assert result.data["status"] == "invalid_input"
    assert result.metadata["data_mode"] == "not_configured"
    assert result.metadata["live"] is False
