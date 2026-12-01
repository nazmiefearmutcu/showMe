import asyncio
import time

import pytest

from showme.market_map_stream import MarketMapStream, normalize_ticker


def ticker(**changes):
    return {"s": "BTCUSDT", "c": "100", "P": "1.234", "E": int(time.time() * 1000), **changes}


def test_exact_identity_currency_and_exchange_observation():
    raw = ticker()
    row = normalize_ticker(raw)
    assert row["id"] == "bitcoin"
    assert row["currency"] == "USDT"
    assert row["change_pct"] == 1.234
    assert row["ts"] == raw["E"]
    assert normalize_ticker(ticker(s="FIGRUSDT")) is None
    assert normalize_ticker(ticker(s="BTCUSD")) is None


@pytest.mark.parametrize("changes", [{"c": "NaN"}, {"c": "-1"}, {"P": "Infinity"}, {"E": None}, {"E": 1}, {"E": "future"}])
def test_invalid_quotes_cannot_replace_prices(changes):
    if changes.get("E") == "future":
        changes = {**changes, "E": (time.time() + 120) * 1000}
    assert normalize_ticker(ticker(**changes)) is None


@pytest.mark.asyncio
async def test_shared_feed_latest_only_backpressure_and_cleanup(monkeypatch):
    async def idle(self):
        await asyncio.Event().wait()
    monkeypatch.setattr(MarketMapStream, "_poll", idle)
    monkeypatch.setattr(MarketMapStream, "_websocket", idle)
    feed = MarketMapStream()
    async with feed.subscribe() as first:
        tasks = list(feed.tasks)
        async with feed.subscribe() as second:
            assert feed.tasks == tasks
            assert len(tasks) == 2
            feed.publish([ticker(c="100")], "poll")
            feed.publish([ticker(c="101")], "stream")
            assert first.qsize() == second.qsize() == 1
            frame = await first.get()
            assert frame["rows"][0]["price"] == 101
            assert frame["mode"] == "stream"
        assert feed.tasks == tasks
    assert not feed.tasks and not feed.queues
    assert all(task.done() for task in tasks)


def test_out_of_order_exchange_events_do_not_roll_back_prices():
    feed = MarketMapStream()
    now = int(time.time() * 1000)
    feed.publish([ticker(c="101", E=now)], "stream")
    feed.publish([ticker(c="99", E=now - 1000)], "poll")
    assert feed.latest["bitcoin"]["price"] == 101
