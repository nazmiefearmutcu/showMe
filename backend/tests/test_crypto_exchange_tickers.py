"""Crypto ticker topic: Binance/Kraken/HyperLiquid producers and /ws/crypto-ticker.

Every socket and REST call is a fake: nothing here touches the network.
"""
from __future__ import annotations

import asyncio
import json
import time

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from showme.engine.data_sources.crypto import exchange_tickers as xt
from showme.flowmap.binance_feed import (
    AggTrade,
    TradeFlowWindow,
    parse_binance_ticker_24h,
)
from showme.server import build_app


# --- helpers ------------------------------------------------------------------------


class FakeClock:
    def __init__(self) -> None:
        self.now = 1_700_000_000.0
        self.mono = 0.0
        self.sleeps: list[float] = []

    def time(self) -> float:
        return self.now

    def monotonic(self) -> float:
        return self.mono

    async def sleep(self, delay: float) -> None:
        self.sleeps.append(delay)
        self.mono += delay


def scripted_transport(frames_per_session, calls):
    """Each connection replays its own frame list; an exception value raises."""
    sessions = list(frames_per_session)

    async def transport(url, subscribe):
        calls.append((url, list(subscribe)))
        frames = sessions.pop(0) if sessions else []
        for frame in frames:
            if isinstance(frame, Exception):
                raise frame
            yield frame

    return transport


async def collect_until(gen, predicate, limit: int = 200):
    out = []
    try:
        async for event in gen:
            out.append(event)
            if predicate(out) or len(out) >= limit:
                break
    finally:
        await gen.aclose()
    return out


def ticks_of(events):
    return [e for e in events if isinstance(e, xt.TickerUpdate)]


def states_of(events):
    return [(e.venue, e.state) for e in events if isinstance(e, xt.VenueState)]


# --- normalisation and pure parsers ------------------------------------------------


def test_normalize_pair_per_venue():
    assert xt.normalize_pair("binance", "btc-usdt") == "BTCUSDT"
    assert xt.normalize_pair("binance", "BTC/USDT") == "BTCUSDT"
    assert xt.normalize_pair("kraken", "btcusd") == "BTC/USD"
    assert xt.normalize_pair("kraken", "ETH/USD") == "ETH/USD"
    assert xt.normalize_pair("hyperliquid", "btc") == "BTC"
    assert xt.normalize_pair("hyperliquid", "BTC/USD") is None
    assert xt.normalize_pair("kraken", "") is None
    assert xt.normalize_pair("unknown", "BTC") is None


def test_validate_pairs_rejects_unknown_venue_and_bad_symbol():
    with pytest.raises(ValueError):
        xt.validate_pairs([("nope", "BTC")])
    with pytest.raises(ValueError):
        xt.validate_pairs([("hyperliquid", "BTC/USD!")])
    pairs = xt.validate_pairs([("kraken", "btcusd"), ("kraken", "BTC/USD")])
    assert pairs == [("kraken", "BTC/USD")]


def test_build_feeds_groups_one_producer_per_venue():
    feeds = xt.build_feeds(
        [("binance", "BTCUSDT"), ("kraken", "BTC/USD"), ("binance", "ETHUSDT")]
    )
    by_venue = {f.venue: f for f in feeds}
    assert set(by_venue) == {"binance", "kraken"}
    assert by_venue["binance"].symbols == ["BTCUSDT", "ETHUSDT"]


def test_parse_kraken_row_keeps_gaps_as_none():
    upd = xt.parse_kraken_ticker_row({"symbol": "BTC/USD", "last": 97000.5, "change_pct": None}, 1)
    assert upd is not None and upd.last == 97000.5 and upd.change_pct_24h is None
    assert xt.parse_kraken_ticker_row({"symbol": "BTC/USD", "last": "x"}, 1) is None


def test_hyperliquid_change_and_ctx_parsing():
    assert xt.hyperliquid_change_pct(110.0, 100.0) == pytest.approx(10.0)
    assert xt.hyperliquid_change_pct(110.0, None) is None
    assert xt.hyperliquid_change_pct(110.0, 0.0) is None
    ctxs = xt.parse_hyperliquid_ctxs(
        [{"universe": [{"name": "BTC"}, {"name": "ETH"}]}, [{"markPx": "110", "prevDayPx": "100"}, {}]]
    )
    assert ctxs["BTC"] == (110.0, 100.0)
    assert ctxs["ETH"] == (None, None)
    assert xt.parse_hyperliquid_ctxs({"bad": 1}) == {}


def test_kraken_rest_pair_uses_xbt():
    assert xt.kraken_rest_pair("BTC/USD") == "XBTUSD"
    assert xt.kraken_rest_pair("ETH/USD") == "ETHUSD"


def test_binance_ticker_parser_gaps_and_validity():
    parsed = parse_binance_ticker_24h({"e": "24hrTicker", "s": "BTCUSDT", "c": "60000", "P": "2.5"})
    assert parsed == {"symbol": "BTCUSDT", "last": 60000.0, "change_pct": 2.5}
    no_change = parse_binance_ticker_24h({"e": "24hrTicker", "s": "BTCUSDT", "c": "60000"})
    assert no_change is not None and no_change["change_pct"] is None
    assert parse_binance_ticker_24h({"e": "24hrTicker", "s": "BTCUSDT", "c": "0"}) is None
    assert parse_binance_ticker_24h({"e": "24hrTicker", "s": "BTCUSDT"}) is None


def test_trade_flow_window_totals_and_pruning():
    window = TradeFlowWindow(window_s=60)
    assert window.totals(10**18) == (None, None)
    window.add(AggTrade(ts_ns=10**18, price=1.0, qty=1.0, is_buyer_maker=False))
    window.add(AggTrade(ts_ns=10**18, price=1.0, qty=0.5, is_buyer_maker=True))
    assert window.totals(10**18) == (1.0, 0.5)
    # Trades older than the 60 s window drop out; the remainder is None.
    assert window.totals(10**18 + 61 * 10**9) == (None, None)


# --- producers with fake sockets ---------------------------------------------------


def test_kraken_ws_pushes_ticker_rows_with_live_state():
    async def scenario():
        clock = FakeClock()
        calls: list = []
        transport = scripted_transport(
            [[
                json.dumps({"channel": "heartbeat"}),
                json.dumps({
                    "channel": "ticker",
                    "type": "snapshot",
                    "data": [{"symbol": "BTC/USD", "last": 97000.0, "change_pct": 1.5}],
                }),
            ]],
            calls,
        )
        feed = xt.KrakenTickerFeed(["BTC/USD"], ws_transport=transport, clock=clock.time, monotonic=clock.monotonic, sleep=clock.sleep)
        events = await collect_until(feed.run(), lambda evs: bool(ticks_of(evs)))
        return events, calls

    events, calls = asyncio.run(scenario())
    assert calls[0][0] == xt.KRAKEN_WS_URL
    subscribe = json.loads(calls[0][1][0])
    assert subscribe["params"]["channel"] == "ticker"
    assert subscribe["params"]["symbol"] == ["BTC/USD"]
    assert ("kraken", "reconnecting") in states_of(events)
    assert ("kraken", "live") in states_of(events)
    (tick,) = ticks_of(events)
    assert (tick.symbol, tick.last, tick.change_pct_24h, tick.state) == ("BTC/USD", 97000.0, 1.5, "live")
    assert tick.buy_flow is None and tick.sell_flow is None


def test_kraken_rejected_subscription_degrades_without_updates():
    async def scenario():
        clock = FakeClock()
        calls: list = []
        transport = scripted_transport(
            [[json.dumps({"method": "subscribe", "success": False, "error": "Currency pair not supported"})]],
            calls,
        )
        feed = xt.KrakenTickerFeed(["BTC/USD"], ws_transport=transport, clock=clock.time, monotonic=clock.monotonic, sleep=clock.sleep, max_ws_failures=5)
        return await collect_until(feed.run(), lambda evs: len(evs) >= 3)

    events = asyncio.run(scenario())
    assert not ticks_of(events)
    assert ("kraken", "degraded") in states_of(events)


def test_hyperliquid_allmids_computes_change_from_prev_day_seed():
    async def scenario():
        clock = FakeClock()
        calls: list = []
        rest_calls: list = []

        async def rest(method, url, params, body):
            rest_calls.append((method, url, body))
            return [{"universe": [{"name": "BTC"}, {"name": "ETH"}]}, [{"markPx": "110", "prevDayPx": "100"}, {"markPx": "5", "prevDayPx": "5"}]]

        transport = scripted_transport(
            [[json.dumps({"channel": "allMids", "data": {"mids": {"BTC": "110", "ETH": "5", "SOL": "1"}}})]],
            calls,
        )
        feed = xt.HyperliquidTickerFeed(["BTC", "ETH"], ws_transport=transport, rest=rest, clock=clock.time, monotonic=clock.monotonic, sleep=clock.sleep)
        return await collect_until(feed.run(), lambda evs: len(ticks_of(evs)) >= 2), calls, rest_calls

    events, calls, rest_calls = asyncio.run(scenario())
    assert rest_calls[0] == ("POST", xt.HYPERLIQUID_REST_URL, {"type": "metaAndAssetCtxs"})
    assert json.loads(calls[0][1][0])["subscription"] == {"type": "allMids"}
    by_symbol = {t.symbol: t for t in ticks_of(events)}
    assert set(by_symbol) == {"BTC", "ETH"}  # SOL is not subscribed
    assert by_symbol["BTC"].last == 110.0
    assert by_symbol["BTC"].change_pct_24h == pytest.approx(10.0)
    assert by_symbol["ETH"].change_pct_24h == pytest.approx(0.0)


def test_hyperliquid_change_stays_gap_when_seed_fails():
    async def scenario():
        clock = FakeClock()

        async def rest(method, url, params, body):
            raise RuntimeError("seed down")

        transport = scripted_transport([[json.dumps({"channel": "allMids", "data": {"mids": {"BTC": "110"}}})]], [])
        feed = xt.HyperliquidTickerFeed(["BTC"], ws_transport=transport, rest=rest, clock=clock.time, monotonic=clock.monotonic, sleep=clock.sleep)
        return await collect_until(feed.run(), lambda evs: bool(ticks_of(evs)))

    (tick,) = ticks_of(asyncio.run(scenario()))
    assert tick.last == 110.0
    assert tick.change_pct_24h is None


def test_binance_ws_publishes_ticker_and_trade_flow():
    async def scenario():
        clock = FakeClock()
        calls: list = []
        ts_ms = int(clock.now * 1000)
        transport = scripted_transport(
            [[
                json.dumps({"stream": "btcusdt@ticker", "data": {"e": "24hrTicker", "s": "BTCUSDT", "c": "60000", "P": "2.5"}}),
                json.dumps({"stream": "btcusdt@aggTrade", "data": {"e": "aggTrade", "s": "BTCUSDT", "p": "60001", "q": "1.0", "T": ts_ms, "m": False}}),
                json.dumps({"stream": "btcusdt@aggTrade", "data": {"e": "aggTrade", "s": "BTCUSDT", "p": "60000", "q": "0.5", "T": ts_ms, "m": True}}),
            ]],
            calls,
        )
        feed = xt.BinanceTickerFeed(["BTCUSDT"], ws_transport=transport, clock=clock.time, monotonic=clock.monotonic, sleep=clock.sleep)
        return await collect_until(feed.run(), lambda evs: len(ticks_of(evs)) >= 3), calls

    events, calls = asyncio.run(scenario())
    assert "btcusdt@ticker/btcusdt@aggTrade" in calls[0][0]
    ticks = ticks_of(events)
    assert ticks[0].change_pct_24h == pytest.approx(2.5)
    assert ticks[0].buy_flow is None  # no trade yet
    assert ticks[-1].last == 60000.0
    assert ticks[-1].buy_flow == pytest.approx(1.0)
    assert ticks[-1].sell_flow == pytest.approx(0.5)
    assert ticks[-1].change_pct_24h == pytest.approx(2.5)


def test_polled_fallback_after_repeated_socket_failures():
    async def scenario():
        clock = FakeClock()
        calls: list = []
        rest_calls: list = []

        async def rest(method, url, params, body):
            rest_calls.append((method, url, params))
            return {"error": [], "result": {"XXBTZUSD": {"c": ["110.0", "1"], "o": "100.0"}}}

        transport = scripted_transport(
            [[ConnectionError("boom")], [ConnectionError("boom")]],
            calls,
        )
        feed = xt.KrakenTickerFeed(
            ["BTC/USD"],
            ws_transport=transport,
            rest=rest,
            clock=clock.time,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            max_ws_failures=2,
            ws_retry_after_s=5.0,
            poll_interval_s=1.0,
        )
        return await collect_until(feed.run(), lambda evs: len(ticks_of(evs)) >= 1), rest_calls

    events, rest_calls = asyncio.run(scenario())
    assert ("kraken", "polled") in states_of(events)
    assert rest_calls[0] == ("GET", xt.KRAKEN_REST_URL, {"pair": "XBTUSD"})
    (tick,) = ticks_of(events)
    assert tick.state == "polled"
    assert tick.last == 110.0
    # Kraken REST "o" is today's open, not a 24h open: the polled change is a gap.
    assert tick.change_pct_24h is None
    assert tick.buy_flow is None and tick.sell_flow is None


def test_polled_state_returns_to_polled_after_a_failed_poll():
    async def scenario():
        clock = FakeClock()
        attempts: list[int] = []

        async def rest(method, url, params, body):
            attempts.append(len(attempts))
            if len(attempts) == 1:
                raise ConnectionError("rest down")
            return {"error": [], "result": {"XXBTZUSD": {"c": ["111.0", "1"]}}}

        transport = scripted_transport([[ConnectionError("boom")], [ConnectionError("boom")]], [])
        feed = xt.KrakenTickerFeed(
            ["BTC/USD"],
            ws_transport=transport,
            rest=rest,
            clock=clock.time,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            max_ws_failures=2,
            ws_retry_after_s=60.0,
            poll_interval_s=1.0,
        )
        return await collect_until(feed.run(), lambda evs: len(ticks_of(evs)) >= 1)

    events = asyncio.run(scenario())
    labels = [(e.venue, e.state) for e in events if isinstance(e, xt.VenueState)]
    polled_at = labels.index(("kraken", "polled"))
    # The failed poll (after the polled label) reports degraded, then a good poll restores polled.
    degraded_at = labels.index(("kraken", "degraded"), polled_at)
    assert ("kraken", "polled") in labels[degraded_at + 1 :]
    (tick,) = ticks_of(events)
    assert (tick.last, tick.state) == (111.0, "polled")


def test_binance_polled_rows_carry_no_flow():
    async def scenario():
        clock = FakeClock()

        async def rest(method, url, params, body):
            assert params is not None and "BTCUSDT" in params["symbols"]
            return [{"symbol": "BTCUSDT", "lastPrice": "60000", "priceChangePercent": "-1.25"}]

        feed = xt.BinanceTickerFeed(["BTCUSDT"], rest=rest, clock=clock.time, monotonic=clock.monotonic, sleep=clock.sleep)
        return await feed._poll_once()

    (tick,) = asyncio.run(scenario())
    assert (tick.last, tick.change_pct_24h, tick.state) == (60000.0, -1.25, "polled")
    assert tick.buy_flow is None


def test_reconnect_backoff_doubles_between_degraded_sessions():
    async def scenario():
        clock = FakeClock()
        transport = scripted_transport([[ConnectionError("a")], [ConnectionError("b")], [ConnectionError("c")]], [])
        feed = xt.KrakenTickerFeed(
            ["BTC/USD"],
            ws_transport=transport,
            clock=clock.time,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            max_ws_failures=99,
            backoff_base_s=1.0,
            backoff_cap_s=3.0,
        )
        await collect_until(feed.run(), lambda evs: len(clock.sleeps) >= 3)
        return clock.sleeps

    sleeps = asyncio.run(scenario())
    assert sleeps[:3] == [1.0, 2.0, 3.0]


# --- /ws/crypto-ticker route -------------------------------------------------------


class _FakeFeed:
    venue = "kraken"

    def __init__(self, events):
        self._events = events
        self.released = False

    async def run(self):
        try:
            for event in self._events:
                yield event
            await asyncio.Event().wait()
        finally:
            # Set when the route cancels this producer on client disconnect.
            self.released = True


@pytest.fixture
def ticker_client(monkeypatch):
    monkeypatch.setenv("SHOWME_WS_REQUIRE_ORIGIN", "0")
    monkeypatch.delenv("SHOWME_AUTH_TOKEN", raising=False)
    app = build_app(engine_root=None)
    return TestClient(app)


def test_route_rejects_unknown_venue_and_malformed_pairs(ticker_client):
    for query in ("pairs=nope:BTC", "pairs=kraken-BTC", "pairs=", "pairs=hyperliquid:BTC/USD!"):
        with pytest.raises(WebSocketDisconnect) as info:
            with ticker_client.websocket_connect(f"/ws/crypto-ticker?{query}"):
                pass
        assert info.value.code == 4400, query


def test_route_requires_origin_when_enforced(monkeypatch):
    monkeypatch.setenv("SHOWME_WS_REQUIRE_ORIGIN", "1")
    monkeypatch.delenv("SHOWME_AUTH_TOKEN", raising=False)
    client = TestClient(build_app(engine_root=None))
    with pytest.raises(WebSocketDisconnect) as info:
        with client.websocket_connect("/ws/crypto-ticker?pairs=kraken:BTC/USD"):
            pass
    assert info.value.code == 1008


def test_route_coalesces_updates_into_one_frame(ticker_client, monkeypatch):
    events = [
        xt.TickerUpdate("kraken", "BTC/USD", 1.0, 0.1, state="live", ts_ms=1),
        xt.TickerUpdate("kraken", "BTC/USD", 2.0, 0.2, state="live", ts_ms=2),
        xt.TickerUpdate("kraken", "BTC/USD", 3.0, 0.3, state="live", ts_ms=3),
        xt.VenueState("kraken", "live"),
    ]
    feed = _FakeFeed(events)
    monkeypatch.setattr(
        "showme.server_routes.websocket._build_crypto_feeds",
        lambda pairs: [feed],
    )
    with ticker_client.websocket_connect("/ws/crypto-ticker?pairs=kraken:BTC/USD") as socket:
        frame = socket.receive_json()
        # Disconnect from inside the block and let the route release its
        # producers before the context manager cancels the app task (the
        # pattern used by test_bughunt_w4_py_server for ws/quote).
        socket.close(1000)
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline and not feed.released:
            time.sleep(0.02)
        time.sleep(0.2)
    assert feed.released, "crypto ticker producer leaked after client disconnect"
    assert frame["type"] == "ticks"
    assert len(frame["ticks"]) == 1
    assert frame["ticks"][0]["last"] == 3.0
    assert frame["venues"] == {"kraken": "live"}
