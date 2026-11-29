"""Polymarket market channel: parsing, 500 ms throttle, freshness, trade cap and handler fallback.

The socket is never opened: the clock is injected, ``ensure_started`` is
replaced by a no-op and HTTP goes through httpx.MockTransport.
"""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import httpx
import pytest

from showme.engine.data_sources.alt import polymarket_market_ws as mws
from showme.engine.functions.misc.poly_detail import POLYDFunction

ASSET = "111"
MARKET_ID = "0xabc"


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


@pytest.fixture
def channel(monkeypatch) -> mws.MarketChannel:
    clock = FakeClock()
    ch = mws.MarketChannel(clock=clock)
    ch.clock = clock  # type: ignore[attr-defined]
    monkeypatch.setattr(ch, "ensure_started", lambda: None)
    monkeypatch.setattr(mws, "_channel", ch)
    return ch


def _book_frame(bid: str, ask: str = "0.52", asset: str = ASSET) -> dict:
    return {
        "event_type": "book",
        "asset_id": asset,
        "market": MARKET_ID,
        "timestamp": "1700000000000",
        "tick_size": "0.01",
        "bids": [{"price": bid, "size": "100"}],
        "asks": [{"price": ask, "size": "50"}],
    }


def _trade_frame(price: str, size: str, ts: str, side: str = "BUY") -> dict:
    return {
        "event_type": "last_trade_price",
        "asset_id": ASSET,
        "market": MARKET_ID,
        "price": price,
        "size": size,
        "side": side,
        "timestamp": ts,
    }


# ── parsing ───────────────────────────────────────────────────────────────

def test_book_frame_is_normalised_with_tick_and_top_of_book():
    events = mws.parse_market_message(_book_frame("0.48"))
    assert len(events) == 1 and events[0]["kind"] == "book"
    book = events[0]["book"]
    assert book["best_bid"] == 0.48 and book["best_ask"] == 0.52
    assert book["tick_size"] == 0.01
    assert book["spread"] == pytest.approx(0.04)


def test_unknown_frames_and_bad_levels_are_ignored_not_repaired():
    frame = _book_frame("0.48")
    frame["bids"].append({"price": "oops", "size": "5"})
    frame["bids"].append({"price": "0.47", "size": "0"})
    events = mws.parse_market_message([frame, {"event_type": "price_change"}, "junk"])
    assert len(events) == 1
    assert [lvl["price"] for lvl in events[0]["book"]["bids"]] == [0.48]


def test_last_trade_price_becomes_a_trade_row_with_source_and_stable_id():
    events = mws.parse_market_message(_trade_frame("0.5", "12", "1700000000000", "SELL"))
    trade = events[0]["trade"]
    assert events[0]["market"] == MARKET_ID
    assert trade["side"] == "sell" and trade["size"] == 12.0
    assert trade["source"] == "CLOB WS"
    assert trade["id"].startswith("ws:111:")


# ── throttle and freshness ────────────────────────────────────────────────

def test_book_updates_are_throttled_to_500ms(channel):
    clock = channel.clock
    channel.ingest(_book_frame("0.48"))
    clock.now += 0.1
    channel.ingest(_book_frame("0.49"))  # coalesced, not yet committed
    assert channel.live_book(ASSET)["best_bid"] == 0.48
    clock.now += 0.5
    assert channel.live_book(ASSET)["best_bid"] == 0.49


def test_a_snapshot_older_than_the_freshness_window_is_not_served(channel):
    channel.ingest(_book_frame("0.48"))
    assert channel.live_book(ASSET) is not None
    channel.clock.now += mws.FRESH_SECONDS + 1
    assert channel.live_book(ASSET) is None


def test_unknown_asset_has_no_live_book(channel):
    assert channel.live_book("999") is None


# ── trades ────────────────────────────────────────────────────────────────

def test_live_trades_are_deduplicated_newest_first_and_capped_at_500(channel):
    for i in range(600):
        channel.ingest(_trade_frame("0.5", "1", str(1_700_000_000_000 + i)))
    channel.ingest(_trade_frame("0.5", "1", str(1_700_000_000_000 + 599)))  # duplicate
    rows = channel.live_trades(MARKET_ID)
    assert len(rows) == mws.TRADE_CAP == 500
    assert rows[0]["t"] > rows[-1]["t"]
    assert rows[0]["t"] == 1_700_000_000_599.0


# ── handler: WS first, REST fallback ──────────────────────────────────────

MARKET = {
    "slug": "fed-cut-dec",
    "conditionId": MARKET_ID,
    "clobTokenIds": json.dumps([ASSET, "222"]),
    "outcomes": json.dumps(["Yes", "No"]),
    "outcomePrices": json.dumps(["0.5", "0.5"]),
}
GAMMA = "gamma-api.polymarket.com/markets/slug/fed-cut-dec"
BOOK = "clob.polymarket.com/book"
TRADES = "data-api.polymarket.com/trades"


def _run(handler, monkeypatch, **params):
    async def go():
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        try:
            import showme.providers._http as http

            async def fake_get_client():
                return client

            monkeypatch.setattr(http, "get_client", fake_get_client)
            return await POLYDFunction(SimpleNamespace()).execute(**params)
        finally:
            await client.aclose()

    return asyncio.run(go())


def test_book_is_served_from_the_live_channel_without_a_rest_call(channel, monkeypatch):
    channel.ingest(_book_frame("0.48"))
    calls: list[str] = []

    def handler(request):
        calls.append(request.url.host + request.url.path)
        if request.url.host + request.url.path == GAMMA:
            return httpx.Response(200, json=MARKET)
        return httpx.Response(500)

    result = _run(handler, monkeypatch, slug="fed-cut-dec", section="book")
    assert BOOK not in calls
    assert result.data["transport"] == "ws"
    assert result.data["throttle_ms"] == 500
    assert result.data["book"]["best_bid"] == 0.48
    assert ASSET in channel.subscribed()


def test_book_falls_back_to_rest_when_the_channel_has_no_fresh_snapshot(channel, monkeypatch):
    def handler(request):
        path = request.url.host + request.url.path
        if path == GAMMA:
            return httpx.Response(200, json=MARKET)
        if path == BOOK:
            return httpx.Response(200, json={"bids": [{"price": "0.4", "size": "3"}], "asks": []})
        return httpx.Response(404)

    result = _run(handler, monkeypatch, slug="fed-cut-dec", section="book")
    assert result.data["transport"] == "rest"
    assert result.data["book"]["best_bid"] == 0.4


def test_trades_merge_live_prints_with_rest_rows_newest_first(channel, monkeypatch):
    channel.ingest(_trade_frame("0.55", "7", "1700000900000"))

    def handler(request):
        path = request.url.host + request.url.path
        if path == GAMMA:
            return httpx.Response(200, json=MARKET)
        if path == TRADES:
            assert request.url.params["limit"] == "500"
            return httpx.Response(200, json=[
                {"price": 0.5, "size": 2, "side": "BUY", "timestamp": 1700000000,
                 "transactionHash": "0xdead"},
            ])
        return httpx.Response(404)

    result = _run(handler, monkeypatch, slug="fed-cut-dec", section="trades")
    rows = result.data["trades"]
    assert [r["source"] for r in rows] == ["CLOB WS", "Data API"]
    assert result.data["live_count"] == 1
    assert result.data["transport"] == "ws+rest"
    json.dumps(result.data)


def test_socket_is_not_started_when_the_feature_is_disabled(monkeypatch):
    monkeypatch.setattr(mws, "ENABLED", False)
    started: list[bool] = []
    monkeypatch.setattr(mws.MarketChannel, "_run", lambda self: started.append(True) or asyncio.sleep(0))
    ch = mws.MarketChannel()
    ch.ensure_started()
    assert started == []


# ── review fixes ──────────────────────────────────────────────────────────

def test_a_pending_snapshot_keeps_its_arrival_time_for_freshness(channel):
    """A coalesced snapshot that arrived long ago must not look fresh when a read commits it."""
    clock = channel.clock
    channel.ingest(_book_frame("0.48"))  # committed at t0
    clock.now += 0.2
    channel.ingest(_book_frame("0.49"))  # pending, arrived at t0 + 0.2
    clock.now += mws.FRESH_SECONDS + 1  # the socket then went quiet
    assert channel.live_book(ASSET) is None


def test_a_pending_snapshot_is_served_with_its_own_age_when_recent(channel):
    clock = channel.clock
    channel.ingest(_book_frame("0.48"))
    clock.now += 0.2
    channel.ingest(_book_frame("0.49"))
    clock.now += 0.4  # throttle passed, pending arrived 0.4 s ago
    book = channel.live_book(ASSET)
    assert book is not None and book["best_bid"] == 0.49


def test_a_live_print_echoed_by_rest_is_not_counted_twice(channel):
    from showme.engine.functions.misc import poly_detail as pdf

    channel.ingest(_trade_frame("0.55", "7", "1700000900000"))  # live
    channel.ingest(_trade_frame("0.55", "9", "1700000600000"))  # live, 5 min earlier, not echoed
    live = channel.live_trades(MARKET_ID)
    rest = [
        {"price": 0.55, "size": 7.0, "side": "buy", "t": 1700000899000.0, "id": "0xabc", "source": "Data API"},  # same print, 1 s apart
    ]
    merged = pdf._merge_trades(live, rest)
    sizes = sorted(r["size"] for r in merged)
    assert sizes == [7.0, 9.0]  # the 7-unit print appears once; the 9-unit print is kept
    assert [r["source"] for r in merged if r["size"] == 7.0] == ["Data API"]

