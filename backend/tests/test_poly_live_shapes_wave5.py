"""Provider shapes captured from the live public endpoints (2026-11-30).

These fixtures are trimmed copies of real responses, so the parsers are pinned to
what the providers actually send, not to what an earlier API version used. No
network is used: the payloads below are literal data.

- Polymarket Data API v2 /holders?condition=...&include_pnl=true
  (wrapper ``data`` with one block per outcome token, rows carry proxy_wallet,
  pseudonym, outcome_index, avg_price, realized/unrealized/total pnl).
- Kalshi trade API orderbook (``orderbook_fp`` with [price, size] string pairs)
  and recent trades (``*_dollars`` strings, ``count_fp``).
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import httpx

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.alt import kalshi_adapter as kalshi
from showme.engine.data_sources.alt import polymarket_detail as pd
from showme.engine.functions.misc.poly_detail import POLYDFunction

LIVE_HOLDERS_V2 = {
    "data": [
        {
            "token_id": "80893276571638296422994083476659391155586027159707941317890636393882049158630",
            "holders": [
                {
                    "proxy_wallet": "0xb8afa5097018328e4f7d92845eae623729bc0550",
                    "pseudonym": "Hasty-Dome",
                    "amount": 999.99,
                    "outcome_index": 0,
                    "name": "0xB8AfA5097018328e4F7D92845eAe623729BC0550-1778233000842",
                    "avg_price": 0.0366,
                    "current_price": 0.023,
                    "realized_pnl": 0.0,
                    "unrealized_pnl": -11.9992,
                    "total_pnl": -11.9992,
                }
            ],
        },
        {
            "token_id": "76022379444051136555301561547716656856370788492111819459799913470873022980643",
            "holders": [
                {
                    "proxy_wallet": "0xb9abbf527032ba370e3519de95ff907d0154f282",
                    "pseudonym": "Fixed-Derivation",
                    "amount": 999.99,
                    "outcome_index": 1,
                    "name": "Stickman22",
                    "avg_price": 0.965,
                    "realized_pnl": 0.0,
                    "unrealized_pnl": 11.9998,
                    "total_pnl": 11.9998,
                },
                {
                    # No pseudonym or name: the shortened wallet is the label.
                    "proxy_wallet": "0xc0ffee00000000000000000000000000deadbeef",
                    "amount": 5.0,
                    "outcome_index": 1,
                    "avg_price": None,
                },
            ],
        },
    ],
    "pagination": {"limit": 3, "offset": 0, "has_more": False, "next_cursor": None},
}

LIVE_KALSHI_ORDERBOOK = {
    "orderbook_fp": {
        "no_dollars": [["0.0100", "2557795.51"], ["0.9000", "12.00"], ["0.0000", "9.00"]],
        "yes_dollars": [["0.0500", "100.00"], ["0.0400", "250.50"]],
    }
}

LIVE_KALSHI_TRADES = {
    "cursor": "EhIKEAcqg9vtIa7jT-sqzM_FsLIaDAiuzLPYBhDg15mfAQ",
    "trades": [
        {
            "count_fp": "157.27",
            "created_time": "2026-11-30T02:57:50.371553Z",
            "is_block_trade": False,
            "no_price_dollars": "0.5400",
            "taker_side": "yes",
            "ticker": "KXNFLTOTAL-26NOV29LVCLE-32",
            "trade_id": "072a83d3-1f61-8eb5-3219-faf3c0ba81f9",
            "yes_price_dollars": "0.4600",
        },
        {
            "count_fp": "1.08",
            "created_time": "2026-11-30T02:57:50.341114Z",
            "is_block_trade": False,
            "no_price_dollars": "0.0000",
            "taker_side": "no",
            "ticker": "KXNFLTOTAL-26NOV29LVCLE-32",
            "trade_id": "other",
            "yes_price_dollars": "0.9600",
        },
    ],
}


def test_live_v2_holders_split_by_outcome_and_keep_pnl() -> None:
    by = pd.parse_holders(LIVE_HOLDERS_V2)
    assert sorted(by) == ["0", "1"]
    yes = by["0"][0]
    assert yes["trader"] == "Hasty-Dome"
    assert yes["amount"] == 999.99
    assert yes["avg_price"] == 0.0366
    assert yes["pnl"] == -11.9992
    assert yes["outcome_index"] == 0


def test_live_v2_holders_label_without_handle_is_a_shortened_wallet_not_a_zero() -> None:
    rows = pd.parse_holders(LIVE_HOLDERS_V2)["1"]
    # Largest first: the named holder, then the anonymous wallet.
    assert rows[0]["trader"] == "Fixed-Derivation"
    anon = rows[1]
    assert anon["trader"] == "0xc0ff...beef"
    assert anon["pnl"] is None and anon["avg_price"] is None


def test_live_v2_concentration_is_scoped_to_the_listed_holders() -> None:
    by = pd.parse_holders(LIVE_HOLDERS_V2)
    conc = pd.concentration([h["amount"] for h in by["1"]])
    # Two holders: 5 / 1004.99 and 999.99 / 1004.99 of listed size; top 10 covers all.
    assert conc["top10_share_pct"] == 100.0
    expected_hhi = ((999.99 / 1004.99) * 100) ** 2 + ((5.0 / 1004.99) * 100) ** 2
    assert abs(conc["hhi"] - round(expected_hhi, 1)) < 0.05


def test_live_v2_holders_through_polyd_use_the_wrapper_and_report_listed_counts() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.host + request.url.path
        if path == "gamma-api.polymarket.com/markets/slug/live-market":
            return httpx.Response(200, json={
                "slug": "live-market", "question": "Live?", "conditionId": "0xf2c9",
                "clobTokenIds": '["80893", "76022"]', "outcomes": '["Yes", "No"]',
            })
        if path == "data-api.polymarket.com/v2/holders":
            assert request.url.params["condition"] == "0xf2c9"
            assert request.url.params["include_pnl"] == "true"
            return httpx.Response(200, json=LIVE_HOLDERS_V2)
        return httpx.Response(404)

    async def go():
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        import showme.providers._http as http

        orig = http.get_client

        async def fake_client():
            return client

        http.get_client = fake_client
        try:
            return await POLYDFunction(SimpleNamespace()).execute(slug="live-market", section="holders")
        finally:
            http.get_client = orig
            await client.aclose()

    result = asyncio.run(go())
    assert result.data["status"] == "ok"
    assert result.data["concentration"]["1"]["listed_holders"] == 2
    assert result.data["source"] == "polymarket"


def test_live_kalshi_orderbook_fp_builds_yes_bids_and_complement_asks() -> None:
    book = kalshi.parse_orderbook(LIVE_KALSHI_ORDERBOOK)
    # YES bids best first; the zero-price NO level and the zero-size level are dropped.
    assert [b["price"] for b in book["bids"]] == [0.05, 0.04]
    assert book["best_bid"] == 0.05
    # NO bid 0.90 becomes a YES ask at 0.10; NO bid 0.01 becomes YES ask 0.99.
    assert [a["price"] for a in book["asks"]] == [0.1, 0.99]
    assert book["best_ask"] == 0.1
    assert book["mid"] == 0.075
    assert book["unit"] == "contracts"


def test_live_kalshi_trades_use_yes_dollar_price_and_count_fp() -> None:
    rows = kalshi.parse_trades(LIVE_KALSHI_TRADES)
    assert rows[0]["price"] == 0.46
    assert rows[0]["size"] == 157.27
    assert rows[0]["taker_side"] == "yes"
    # A zero NO quote is a gap; the YES price is taken from the wire as given.
    assert rows[1]["no_price"] is None
    assert rows[1]["price"] == 0.96
    assert rows[1]["source"] == "kalshi_trade_api"


def test_polyd_and_poly_are_registered_for_the_live_shape_paths() -> None:
    assert FunctionRegistry.get("POLYD") is not None
    assert FunctionRegistry.get("POLY") is not None
