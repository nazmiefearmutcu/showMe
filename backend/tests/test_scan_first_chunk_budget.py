"""The first chunk of a budgeted roster pass is bounded too, and an outer cancellation
stops the chunk loads. No network: every loader is a fake coroutine."""

from __future__ import annotations

import asyncio
import time

import pandas as pd

from showme.engine.services import alert_engine, scan_watches
from showme.strategies import bars_loader, scan_rules

NOW_CLOSES = [1.0, 2.0, 3.0, 4.0]


def _ohlcv(symbol: str, interval: str) -> bars_loader.OhlcvLoad:
    idx = pd.date_range("2026-01-01", periods=len(NOW_CLOSES), freq="D", tz="UTC", name="time")
    frame = pd.DataFrame(
        {"open": NOW_CLOSES, "high": NOW_CLOSES, "low": NOW_CLOSES, "close": NOW_CLOSES, "volume": [1.0] * 4},
        index=idx,
    )
    return bars_loader.OhlcvLoad(frame, symbol, interval, "yahoo", "2026-11-30T00:00:00+00:00")


def _slow_loader(slow_for, delay, started=None, cancelled=None):
    async def load(symbol, interval, limit=300):
        if started is not None:
            started.append(symbol)
        if symbol in slow_for:
            try:
                await asyncio.sleep(delay)
            except asyncio.CancelledError:
                if cancelled is not None:
                    cancelled.append(symbol)
                raise
        return _ohlcv(symbol, interval)

    return load


def test_slow_first_chunk_returns_unreached_instead_of_failing(monkeypatch):
    monkeypatch.setattr(scan_rules, "FIRST_CHUNK_GRACE_S", 0.1)
    symbols = [f"S{i}" for i in range(6)]
    t0 = time.monotonic()
    summary = asyncio.run(scan_rules.scan_symbols(
        symbols, interval="1d", indicators=[], rules=[], logic="all",
        loader=_slow_loader(set(symbols), delay=2.0), budget_s=0.1, chunk_size=3,
    ))
    elapsed = time.monotonic() - t0
    # The first chunk stopped at its window: nothing failed, everything is unreached.
    assert elapsed < 1.5
    assert summary.failures == []
    assert summary.unreached == symbols
    assert summary.matches == []


def test_first_chunk_keeps_symbols_it_reached_inside_the_window(monkeypatch):
    monkeypatch.setattr(scan_rules, "FIRST_CHUNK_GRACE_S", 0.2)
    symbols = ["FAST1", "FAST2", "SLOW1", "SLOW2"]
    summary = asyncio.run(scan_rules.scan_symbols(
        symbols, interval="1d", indicators=[], rules=[], logic="all",
        loader=_slow_loader({"SLOW1", "SLOW2"}, delay=2.0), budget_s=0.1, chunk_size=4,
    ))
    assert summary.unreached == ["SLOW1", "SLOW2"]
    assert summary.failures == []
    assert sorted(m["symbol"] for m in summary.matches) == ["FAST1", "FAST2"]


def test_outer_cancellation_cancels_the_chunk_loads(monkeypatch):
    started: list[str] = []
    cancelled: list[str] = []
    symbols = [f"C{i}" for i in range(5)]

    async def run():
        try:
            await asyncio.wait_for(
                scan_rules.scan_symbols(
                    symbols, interval="1d", indicators=[], rules=[], logic="all",
                    loader=_slow_loader(set(symbols), delay=5.0, started=started, cancelled=cancelled),
                    budget_s=None, chunk_size=5,
                ),
                timeout=0.2,
            )
        except asyncio.TimeoutError:
            pass
        await asyncio.sleep(0.05)

    asyncio.run(run())
    assert sorted(started) == sorted(symbols)
    assert sorted(cancelled) == sorted(symbols)


def test_outer_watch_timeout_sits_above_the_pass_budget_and_grace(monkeypatch):
    monkeypatch.setattr(scan_watches, "WATCH_PASS_BUDGET_S", 100.0)
    monkeypatch.setattr(scan_rules, "FIRST_CHUNK_GRACE_S", 20.0)
    assert alert_engine.scan_watch_timeout_s() > 100.0 + 20.0
