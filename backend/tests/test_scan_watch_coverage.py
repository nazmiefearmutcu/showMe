"""Budgeted, resumable roster scans for background scan watches.

A full index roster (about 500 symbols) cannot always finish inside one pass when
providers are slow. These tests pin the behaviour: a pass stops between chunks
when its budget is spent, unreached symbols keep their previous state, the watch
resumes from its cursor on the next pass, and the first complete sweep is the
baseline. No network: the loaders are fakes.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import pandas as pd
import pytest

from showme.engine.services import scan_watches as sw
from showme.strategies import bars_loader, scan_rules
from showme.strategies.spec import IndicatorRef, Rule

NOW = datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc)
RISING = [10.0, 10.0, 20.0, 30.0]
FLAT = [1.0, 1.0, 1.0, 1.0]
FAST = [IndicatorRef(alias="fast", id="sma", params={"period": 2})]
ABOVE_20 = [Rule(kind="greater_than", left="fast", right="literal:20")]


def _frame(closes):
    idx = pd.date_range("2026-01-01", periods=len(closes), freq="D", tz="UTC", name="time")
    return pd.DataFrame(
        {"open": closes, "high": closes, "low": closes, "close": closes, "volume": [1.0] * len(closes)},
        index=idx,
    )


def _loader(closes_by_symbol, *, delay_for=None, delay=0.0):
    delay_for = set(delay_for or ())

    async def load(symbol, interval, limit=300):
        if symbol in delay_for:
            await asyncio.sleep(delay)
        closes = closes_by_symbol.get(symbol, FLAT)
        return bars_loader.OhlcvLoad(_frame(closes), symbol, interval, "yahoo", "2026-11-30T00:00:00+00:00")

    return load


@pytest.fixture()
def store(tmp_path, monkeypatch):
    path = tmp_path / "scan_watches.json"
    monkeypatch.setattr(sw, "_path", lambda: path)
    return path


def _payload(symbols):
    return {
        "name": "Roster",
        "symbols": symbols,
        "interval": "1d",
        "indicators": [{"alias": "fast", "id": "sma", "params": {"period": 2}}],
        "rules": [{"kind": "greater_than", "left": "fast", "right": "literal:20"}],
        "logic": "all",
        "interval_minutes": 60,
    }


def test_budget_stops_between_chunks_and_reports_unreached(monkeypatch):
    closes = {"A": RISING, "B": RISING, "C": RISING, "D": RISING, "E": RISING}
    loader = _loader(closes)
    summary = asyncio.run(scan_rules.scan_symbols(
        ["A", "B", "C", "D", "E"], interval="1d", indicators=FAST, rules=ABOVE_20,
        logic="all", loader=loader, budget_s=5.0, chunk_size=2,
    ))
    # Budget is not spent, so every chunk runs.
    assert summary.unreached == []
    assert [m["symbol"] for m in summary.matches] == ["A", "B", "C", "D", "E"]


def test_spent_budget_leaves_later_chunks_unreached(monkeypatch):
    slow = {"C", "D"}
    loader = _loader({}, delay_for=slow, delay=5.0)
    summary = asyncio.run(scan_rules.scan_symbols(
        ["A", "B", "C", "D", "E"], interval="1d", indicators=FAST, rules=ABOVE_20,
        logic="all", loader=loader, budget_s=0.2, chunk_size=2,
    ))
    # The first chunk (A, B) always completes; the slow second chunk is cut at the
    # budget and the rest is never started.
    assert sorted(summary.unreached) == ["C", "D", "E"]
    env = scan_rules.scan_envelope(universe=None, interval="1d", logic="all", rules=ABOVE_20, summary=summary)
    assert env["status"] == "partial"
    assert env["reached"] == 2 and env["scanned"] == 2 and env["requested"] == 5
    assert env["resume_from"] == "C"
    # Symbols that were not reached are never reported as "no match" or as data.
    assert all(m["symbol"] in {"A", "B"} for m in env["matches"])


def test_envelope_without_budget_is_unchanged_when_everything_loads():
    summary = asyncio.run(scan_rules.scan_symbols(
        ["UP", "DOWN"], interval="1d", indicators=FAST, rules=ABOVE_20, logic="all",
        loader=_loader({"UP": RISING, "DOWN": FLAT}),
    ))
    env = scan_rules.scan_envelope(universe=None, interval="1d", logic="all", rules=ABOVE_20, summary=summary)
    assert env["status"] == "ok"
    assert env["unreached"] == [] and env["resume_from"] is None
    assert env["scanned"] == 2 and env["matched"] == 1


def test_watch_resumes_from_cursor_and_completes_a_baseline_over_passes(store, monkeypatch):
    symbols = ["A", "B", "C", "D", "E", "F"]
    closes = {s: RISING for s in ("A", "B", "C")}
    loader = _loader(closes, delay_for={"D", "E", "F"}, delay=5.0)
    monkeypatch.setattr(bars_loader, "load_ohlcv", loader)
    monkeypatch.setattr(scan_rules, "SCAN_CHUNK_SIZE", 2)
    monkeypatch.setattr(sw, "WATCH_PASS_BUDGET_S", 0.3)

    row = sw.create_watch(_payload(symbols), now=NOW)
    env1 = asyncio.run(sw.run_watch(row, now=NOW))
    assert env1["status"] == "partial" and env1["resume_from"] == "D"
    assert sw.fire_events(row, env1, NOW) == []
    stored = sw.list_watches()[0]
    assert stored["cursor"] == 3 and stored["baseline_done"] is False
    assert sorted(stored["covered"]) == ["A", "B", "C"]
    assert stored["last_coverage"]["reached"] == 3

    # Next pass starts at D (cursor) and the loader is fast now, so the sweep completes.
    monkeypatch.setattr(bars_loader, "load_ohlcv", _loader(closes))
    later = NOW + timedelta(hours=2)
    row2 = sw.list_watches()[0]
    env2 = asyncio.run(sw.run_watch(row2, now=later))
    assert env2["status"] == "ok" and env2["reached"] == 6
    events = sw.fire_events(sw.list_watches()[0], env2, later)
    final = sw.list_watches()[0]
    assert final["baseline_done"] is True and final["cursor"] == 0 and final["covered"] == []
    # Completing the baseline stores matches without logging them.
    assert events == []
    assert sorted(final["matched"]) == ["A", "B", "C"]


def test_unreached_symbols_keep_their_previous_match_state(store):
    row = sw.create_watch(_payload(["A", "B", "C"]), now=NOW)
    watch = sw.list_watches()[0]
    watch.update({"baseline_done": True, "matched": ["A", "C"], "symbols": ["A", "B", "C"]})
    envelope = {
        "status": "partial",
        "matches": [{"symbol": "B", "matched_rules": ["fast > 20"], "values": {}, "as_of": "x"}],
        "failures": [],
        "unreached": ["C"],
        "resume_from": "C",
        "scanned": 2,
        "sources": ["yahoo"],
        "as_of": "x",
    }
    events = sw.fire_events(watch, envelope, NOW + timedelta(hours=1))
    # A was reached this pass and did not match, so it drops out; C was not reached, so it keeps its state.
    stored = sw.list_watches()[0]
    assert sorted(stored["matched"]) == ["B", "C"]
    assert [m["symbol"] for m in events[0]["context"]["new_matches"]] == ["B"]
    assert stored["cursor"] == 2 and stored["last_coverage"]["reached"] == 2
    assert row["id"] == stored["id"]


def test_a_pass_that_reaches_nothing_moves_the_cursor_one_chunk(store, monkeypatch):
    symbols = ["A", "B", "C", "D", "E", "F"]
    monkeypatch.setattr(bars_loader, "load_ohlcv", _loader({}, delay_for=set(symbols), delay=2.0))
    monkeypatch.setattr(scan_rules, "SCAN_CHUNK_SIZE", 2)
    monkeypatch.setattr(scan_rules, "FIRST_CHUNK_GRACE_S", 0.1)
    monkeypatch.setattr(sw, "WATCH_PASS_BUDGET_S", 0.2)

    row = sw.create_watch(_payload(symbols), now=NOW)
    env = asyncio.run(sw.run_watch(row, now=NOW))
    assert env["reached"] == 0 and env["resume_from"] == "A"
    sw.fire_events(row, env, NOW)
    # The same first chunk would be retried forever; the cursor moves one chunk on instead.
    assert sw.list_watches()[0]["cursor"] == 2
