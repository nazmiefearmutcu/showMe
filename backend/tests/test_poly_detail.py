"""POLYD — Polymarket market detail. Network is mocked with httpx.MockTransport."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import httpx
import pytest

from showme.engine.data_sources.alt import polymarket_detail as pd
from showme.engine.data_sources.alt import polymarket_market_ws as mws
from showme.engine.functions.misc.poly_detail import POLYDFunction


@pytest.fixture(autouse=True)
def _no_market_socket(monkeypatch):
    """Keep the live market socket closed in these HTTP-mocked tests."""
    monkeypatch.setattr(mws, "ENABLED", False)

MARKET = {
    "slug": "fed-cut-dec",
    "question": "Will the Fed cut in December?",
    "conditionId": "0xabc",
    "clobTokenIds": '["111", "222"]',
    "outcomes": '["Yes", "No"]',
    "outcomePrices": '["0.62", "0.38"]',
    "volume": "120000.5",
    "liquidity": "45000",
    "endDate": "2099-12-31T00:00:00Z",
    "closed": False,
    "active": True,
    "lastTradePrice": 0.63,
    "description": "Resolves YES if the Fed cuts.",
}


def _client(handler):
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _run(handler, **params):
    async def go():
        client = _client(handler)
        try:
            import showme.providers._http as http

            orig = http.get_client

            async def fake_get_client():
                return client

            http.get_client = fake_get_client
            try:
                return await POLYDFunction(SimpleNamespace()).execute(**params)
            finally:
                http.get_client = orig
        finally:
            await client.aclose()

    return asyncio.run(go())


def _router(routes):
    def handler(request: httpx.Request) -> httpx.Response:
        for prefix, payload in routes.items():
            if request.url.host + request.url.path == prefix:
                if isinstance(payload, Exception):
                    raise payload
                return httpx.Response(200, json=payload)
        return httpx.Response(404, json={"error": "not mocked"})

    return handler


GAMMA = "gamma-api.polymarket.com/markets/slug/fed-cut-dec"
BOOK = "clob.polymarket.com/book"
HIST = "clob.polymarket.com/prices-history"
TRADES = "data-api.polymarket.com/trades"
HOLD = "data-api.polymarket.com/v2/holders"  # v1 /holders is retired
LB = "data-api.polymarket.com/v1/leaderboard"


# ── pure parsers ──────────────────────────────────────────────────────────

def test_parse_book_sorts_levels_and_derives_top_of_book():
    book = pd.parse_book({
        "bids": [{"price": "0.60", "size": "10"}, {"price": "0.62", "size": "5"}, {"price": "0.5", "size": "0"}],
        "asks": [{"price": "0.65", "size": "20"}, {"price": "0.64", "size": "10"}],
        "tick_size": "0.01",
        "timestamp": 1_700_000_000_000,
    })
    assert [b["price"] for b in book["bids"]] == [0.62, 0.60]  # zero-size level dropped
    assert [a["price"] for a in book["asks"]] == [0.64, 0.65]
    assert book["best_bid"] == 0.62 and book["best_ask"] == 0.64
    assert book["spread"] == pytest.approx(0.02)
    assert book["mid"] == pytest.approx(0.63)
    # microprice = (ask * bid_size + bid * ask_size) / (bid_size + ask_size)
    assert book["microprice"] == pytest.approx((0.64 * 5 + 0.62 * 10) / 15, abs=1e-6)
    assert book["imbalance_top10"] == pytest.approx((15 - 30) / 45, abs=1e-4)
    assert book["tick_size"] == 0.01
    assert book["as_of"] is not None


def test_parse_book_empty_side_is_gap_not_zero():
    book = pd.parse_book({"bids": [], "asks": [{"price": "0.3", "size": "4"}]})
    assert book["best_bid"] is None and book["mid"] is None and book["spread"] is None
    assert book["best_ask"] == 0.3


def test_parse_history_drops_bad_points_and_normalises_seconds():
    points = pd.parse_history({"history": [
        {"t": 1_700_000_060, "p": 0.5},
        {"t": 1_700_000_000, "p": "0.4"},
        {"t": 1_700_000_120, "p": 1.7},  # out of range
        {"t": None, "p": 0.3},
    ]})
    assert points == [
        {"t": 1_700_000_000_000.0, "v": 0.4},
        {"t": 1_700_000_060_000.0, "v": 0.5},
    ]


def test_parse_trades_sides_and_gaps():
    rows = pd.parse_trades([
        {"price": "0.5", "size": "10", "side": "BUY", "timestamp": 100, "pseudonym": "alpha"},
        {"price": "0.6", "size": "3", "side": "SELL", "timestamp": 200, "proxyWallet": "0x1234567890abcdef"},
        {"price": None, "size": "1", "side": "BUY", "timestamp": 300},
    ])
    assert [r["t"] for r in rows] == [200_000.0, 100_000.0]  # newest first, no gap row
    assert rows[0]["side"] == "sell" and rows[0]["trader"] == "0x1234...cdef"
    assert rows[1]["trader"] == "alpha"


def test_parse_holders_splits_outcomes_and_concentration():
    by = pd.parse_holders([
        {"token": "111", "holders": [
            {"proxyWallet": "0xaaaaaaaaaaaaaaaa", "amount": 500, "outcomeIndex": 0, "avgPrice": 0.4},
            {"proxyWallet": "0xbbbbbbbbbbbbbbbb", "amount": 0, "outcomeIndex": 0},
        ]},
        {"token": "222", "holders": [{"proxyWallet": "0xcccccccccccccccc", "amount": 80, "outcomeIndex": 1}]},
    ])
    assert list(by) == ["0", "1"]
    assert len(by["0"]) == 1 and by["0"][0]["amount"] == 500
    conc = pd.concentration([500, 300, 200])
    assert conc["top10_share_pct"] == pytest.approx(100.0)
    assert conc["hhi"] == pytest.approx(0.5**2 * 1e4 + 0.3**2 * 1e4 + 0.2**2 * 1e4, abs=0.1)
    assert pd.concentration([]) == {"top10_share_pct": None, "hhi": None}


def test_parse_leaderboard_keeps_missing_pnl_as_gap():
    rows = pd.parse_leaderboard([
        {"rank": "1", "userName": "whale", "proxyWallet": "0x1", "pnl": 1234.5, "vol": 9000},
        {"rank": 2, "proxyWallet": "0x2", "pnl": None, "volume": 10},
    ])
    assert rows[0]["pnl"] == 1234.5 and rows[0]["volume"] == 9000 and rows[0]["trader"] == "whale"
    assert rows[1]["pnl"] is None and rows[1]["volume"] == 10 and rows[1]["trades"] is None


def test_token_ids_and_outcomes_accept_json_strings():
    assert pd.token_ids(MARKET) == ["111", "222"]
    assert pd.outcome_labels(MARKET) == ["Yes", "No"]


# ── handler ───────────────────────────────────────────────────────────────

def test_overview_returns_cards_and_null_gaps_not_zeros():
    market = {**MARKET, "spread": None}
    result = _run(_router({GAMMA: market}), slug="fed-cut-dec", section="overview")
    data = result.data
    assert data["status"] == "ok" and data["data_mode"] == "delayed_reference"
    cards = {c["key"]: c for c in data["cards"]}
    assert cards["volume"]["value"] == 120000.5
    assert cards["spread"]["value"] is None  # gap, never zero
    assert cards["best_bid"]["value"] is None
    assert data["rows"][0] == {"outcome": "Yes", "price": 0.62, "implied_prob": 62.0}
    assert data["source"] == "polymarket" and data["as_of"]


def test_book_uses_outcome_token_and_reports_empty_book():
    seen = {}

    def handler(request):
        if request.url.host + request.url.path == GAMMA:
            return httpx.Response(200, json=MARKET)
        if request.url.host + request.url.path == BOOK:
            seen["token"] = request.url.params.get("token_id")
            return httpx.Response(200, json={"bids": [], "asks": []})
        return httpx.Response(404)

    result = _run(handler, slug="fed-cut-dec", section="book", outcome_index=1)
    assert seen["token"] == "222"
    assert result.data["status"] == "empty"
    assert result.data["book"]["bids"] == []
    assert result.data["reason"]


def test_history_passes_interval_and_fidelity():
    seen = {}

    def handler(request):
        if request.url.host + request.url.path == GAMMA:
            return httpx.Response(200, json=MARKET)
        if request.url.host + request.url.path == HIST:
            seen.update(dict(request.url.params))
            return httpx.Response(200, json={"history": [{"t": 1_700_000_000, "p": 0.6}]})
        return httpx.Response(404)

    result = _run(handler, slug="fed-cut-dec", section="history", interval="1m")
    assert seen["interval"] == "1m" and seen["fidelity"] == "240" and seen["market"] == "111"
    assert result.data["history"] == [{"t": 1_700_000_000_000.0, "v": 0.6}]


def test_unknown_interval_falls_back_to_default_window():
    seen = {}

    def handler(request):
        if request.url.host + request.url.path == GAMMA:
            return httpx.Response(200, json=MARKET)
        seen.update(dict(request.url.params))
        return httpx.Response(200, json={"history": []})

    _run(handler, slug="fed-cut-dec", section="history", interval="2y")
    assert seen["interval"] == "1w"


def test_trades_and_holders_use_condition_id():
    def handler(request):
        path = request.url.host + request.url.path
        if path == GAMMA:
            return httpx.Response(200, json=MARKET)
        if path == TRADES:
            assert request.url.params["market"] == "0xabc"
            return httpx.Response(200, json=[{"price": 0.6, "size": 5, "side": "BUY", "timestamp": 10}])
        if path == HOLD:
            return httpx.Response(200, json=HOLDERS_V2)
        return httpx.Response(404)

    trades = _run(handler, slug="fed-cut-dec", section="trades").data
    assert trades["trades"][0]["side"] == "buy"
    holders = _run(handler, slug="fed-cut-dec", section="holders").data
    assert holders["holders"]["0"][0]["amount"] == 10
    assert holders["concentration"]["0"]["top10_share_pct"] == 100.0


def test_outage_is_explicit_provider_unavailable_with_no_rows():
    def handler(request):
        raise httpx.ConnectError("boom")

    result = _run(handler, slug="fed-cut-dec", section="history")
    assert result.data["status"] == "provider_unavailable"
    assert result.data["data_mode"] == "not_configured"
    assert result.warnings and "unavailable" in result.warnings[0]
    assert result.data.get("history") in (None, [])


def test_missing_slug_is_invalid_input_without_network():
    def handler(request):
        raise AssertionError("network must not be called without a slug")

    result = _run(handler, section="book")
    assert result.data["status"] == "invalid_input"


def test_slug_with_path_characters_is_rejected():
    def handler(request):
        raise AssertionError("network must not be called for a bad slug")

    result = _run(handler, slug="../etc", section="overview")
    assert result.data["status"] == "invalid_input"


def test_unknown_market_is_not_found():
    result = _run(_router({GAMMA: {}}), slug="fed-cut-dec", section="overview")
    assert result.data["status"] == "not_found"


def test_leaderboard_passes_period_and_order():
    seen = {}

    def handler(request):
        seen.update(dict(request.url.params))
        return httpx.Response(200, json=[{"rank": "1", "userName": "top", "pnl": -20.0, "vol": 100}])

    result = _run(handler, section="leaderboard", period="month", order="vol")
    assert seen["timePeriod"] == "MONTH" and seen["orderBy"] == "VOL"
    assert result.data["leaderboard"][0]["pnl"] == -20.0
    assert result.data["status"] == "ok"


def test_leaderboard_outage_is_explicit():
    def handler(request):
        raise httpx.ReadTimeout("slow")

    result = _run(handler, section="leaderboard")
    assert result.data["status"] == "provider_unavailable"
    assert result.data.get("leaderboard") in (None, [])


def test_json_serialisable_payload():
    result = _run(_router({GAMMA: MARKET}), slug="fed-cut-dec", section="overview")
    json.dumps(result.data)


def test_live_but_empty_section_is_empty_not_cached():
    def handler(request):
        if request.url.host + request.url.path == GAMMA:
            return httpx.Response(200, json=MARKET)
        return httpx.Response(200, json=[])

    result = _run(handler, slug="fed-cut-dec", section="trades")
    assert result.data["status"] == "empty"
    assert result.data["data_mode"] == "delayed_reference"
    assert result.warnings == []


def test_holder_concentration_reports_how_many_holders_it_covers():
    def handler(request):
        path = request.url.host + request.url.path
        if path == GAMMA:
            return httpx.Response(200, json=MARKET)
        if path == HOLD:
            return httpx.Response(200, json={"data": [{"token_id": "111", "holders": [
                {"proxy_wallet": "0x1", "amount": 300, "outcome_index": 0},
                {"proxy_wallet": "0x2", "amount": 100, "outcome_index": 0},
            ]}], "pagination": {"has_more": False}})
        return httpx.Response(404)

    conc = _run(handler, slug="fed-cut-dec", section="holders").data["concentration"]["0"]
    assert conc["listed_holders"] == 2
    assert conc["hhi"] == pytest.approx(0.75**2 * 1e4 + 0.25**2 * 1e4, abs=0.1)


HOLDERS_V2 = {"data": [{"token_id": "111", "holders": [
    {"proxy_wallet": "0x1", "amount": 10, "outcome_index": 0, "total_pnl": 2.5, "avg_price": 0.4},
]}], "pagination": {"has_more": False}}


def test_holders_use_v2_condition_with_pnl_and_limit_50():
    seen = {}

    def handler(request):
        path = request.url.host + request.url.path
        if path == GAMMA:
            return httpx.Response(200, json=MARKET)
        if path == HOLD:
            seen.update(dict(request.url.params))
            return httpx.Response(200, json=HOLDERS_V2)
        return httpx.Response(404)

    result = _run(handler, slug="fed-cut-dec", section="holders")
    assert seen == {"condition": "0xabc", "limit": "50", "include_pnl": "true"}
    assert result.data["status"] == "ok"
    assert result.data["holders"]["0"][0]["pnl"] == 2.5


def test_parse_holders_v2_keeps_pnl_and_missing_pnl_is_a_gap():
    by = pd.parse_holders({"data": [{"token_id": "1", "holders": [
        {"proxy_wallet": "0xaaaaaaaaaaaaaaaa", "amount": 5, "outcome_index": 1, "total_pnl": -1.25,
         "realized_pnl": 0, "unrealized_pnl": -1.25},
        {"proxy_wallet": "0xbbbbbbbbbbbbbbbb", "amount": 3, "outcome_index": 1},
    ]}]})
    rows = by["1"]
    assert rows[0]["trader"].startswith("0xaaaa")
    assert rows[0]["pnl"] == -1.25 and rows[0]["realized_pnl"] == 0.0
    assert rows[1]["pnl"] is None and rows[1]["avg_price"] is None


def test_market_header_carries_order_rules_and_token_ids():
    market = {**MARKET, "orderMinSize": 5, "orderPriceMinTickSize": 0.001}
    result = _run(_router({GAMMA: market}), slug="fed-cut-dec", section="overview").data
    assert result["market"]["order_min_size"] == 5
    assert result["market"]["order_tick_size"] == 0.001
    assert result["token_ids"] == ["111", "222"]


def test_market_header_omitted_order_rules_are_gaps():
    result = _run(_router({GAMMA: MARKET}), slug="fed-cut-dec", section="overview").data
    assert result["market"]["order_min_size"] is None
    assert result["market"]["order_tick_size"] is None


def test_poly_detail_is_registered():
    from showme.engine.core.base_function import FunctionRegistry

    assert FunctionRegistry.get("POLYD") is not None
