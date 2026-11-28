"""SOSC social block reads Awareness symbols[] first, with provider-labelled rows (fakes, no network)."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx

from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.awareness import AwarenessClient
from showme.engine.functions.news.sosc import SOSCFunction

ENTITY = {"count": 2, "mean": 0.3, "headlines": [], "series": [], "gdelt_tone": []}


def _client(social_data: Any) -> AwarenessClient:
    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/sentiment/social"):
            return httpx.Response(200, json={"data": social_data, "meta": {}})
        if "/sentiment/entity/" in path:
            return httpx.Response(200, json={"data": ENTITY, "meta": {}})
        return httpx.Response(404, json={"detail": "unexpected"})

    return AwarenessClient("http://aw.test", transport=httpx.MockTransport(handler), autostart=False)


def _run(symbol: str, social_data: Any) -> dict:
    fn = SOSCFunction()
    fn._awareness = _client(social_data)
    res = asyncio.run(fn.execute(instrument=Instrument(symbol=symbol, asset_class=AssetClass.EQUITY)))
    return res.data


_SYMBOLS = {
    "stocks": [{"ticker": "AAPL", "rank": 9, "mentions": 50, "mention_change_pct": 1.0}],
    "crypto": [],
    "symbols": [
        {
            "symbol": "AAPL",
            "wsb": {"comments": 30, "sentiment": 0.2, "score": 150},
            "stocktwits": {"bull_share": 0.7, "messages": 40},
            "apewisdom": {"rank": 3, "mentions": 120, "change_24h": 12.5},
            "as_of": "2026-11-29T10:00:00+00:00",
        }
    ],
}


def test_symbols_array_feeds_provider_labelled_social_block() -> None:
    data = _run("AAPL", _SYMBOLS)
    social = data["social"]
    assert social["source_kind"] == "symbols"
    assert social["polarity_from"] == ["wsb", "stocktwits"]
    assert social["providers"]["stocktwits"]["bull_share"] == 0.7
    assert social["providers"]["wsb"]["sentiment"] == 0.2
    assert social["rank"] == 3
    assert social["mention_change_pct"] == 12.5
    assert round(social["bullish_score"], 3) == 0.3  # mean(0.4 stocktwits, 0.2 wsb)
    rows = {r["platform"]: r for r in data["rows"]}
    assert rows["StockTwits (via Awareness)"]["sentiment"] == 0.4
    assert rows["WSB (via Awareness)"]["sentiment"] == 0.2
    assert "Reddit (ApeWisdom)" in rows


def test_rank_rows_fallback_gives_mentions_and_no_polarity() -> None:
    social_only_ranks = {
        "stocks": [{"ticker": "NVDA", "rank": 5, "mentions": 300, "mention_change_pct": -4.0, "rank_change": 2}],
        "crypto": [],
    }
    data = _run("NVDA", social_only_ranks)
    social = data["social"]
    assert social["source_kind"] == "apewisdom_rank"
    assert social["polarity_from"] == []
    assert social["bullish_score"] is None
    assert social["rank_change"] == 2
    labels = {r["platform"] for r in data["rows"]}
    assert "StockTwits (via Awareness)" not in labels
    assert "WSB (via Awareness)" not in labels
    assert "Reddit (ApeWisdom)" in labels


def test_mentions_never_become_a_sentiment_value() -> None:
    data = _run("NVDA", {"stocks": [{"ticker": "NVDA", "rank": 1, "mentions": 9999}], "crypto": []})
    for row in data["rows"]:
        if row["platform"].startswith("Reddit"):
            assert row.get("sentiment") is None


def test_unlisted_symbol_has_no_social_block() -> None:
    data = _run("MSFT", _SYMBOLS)
    assert data["social"] is None


def test_social_block_is_json_serialisable() -> None:
    data = _run("AAPL", _SYMBOLS)
    json.dumps(data["social"])
