"""Universe scans take up to MAX_UNIVERSE_SYMBOLS; hand-typed symbol lists keep MAX_SYMBOLS.

Bar loads are stubbed: no provider is contacted.
"""
from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pandas as pd
import pytest

from showme import scanner
from showme.engine.services import scan_watches
from showme.strategies import scan_rules


def test_limits_are_40_for_lists_and_520_for_universes() -> None:
    assert scan_rules.MAX_SYMBOLS == 40
    assert scan_rules.MAX_UNIVERSE_SYMBOLS == 520


def test_sp500_preset_is_the_full_roster_when_the_bundled_file_loads() -> None:
    row = scanner.catalog().get("ICX:SPX500")
    if row is None:
        pytest.skip("bundled S&P 500 roster unavailable in this checkout")
    assert "ICX:SPX40" not in scanner.catalog()
    assert len(row["symbols"]) > 40
    assert row["coverage"] == ("full" if len(row["symbols"]) >= 503 else "partial")


def _universe(monkeypatch, size: int) -> None:
    members = [f"T{i:03d}" for i in range(size)]
    monkeypatch.setattr(scanner, "resolve_universe", lambda key: list(members))


def test_watch_accepts_a_universe_up_to_the_universe_cap(monkeypatch) -> None:
    _universe(monkeypatch, 100)
    universe, symbols = scan_watches._universe_symbols("BIG", None)
    assert universe == "BIG" and len(symbols) == 100


def test_watch_refuses_a_universe_above_the_universe_cap(monkeypatch) -> None:
    _universe(monkeypatch, scan_rules.MAX_UNIVERSE_SYMBOLS + 1)
    with pytest.raises(scan_watches.ScanWatchError, match="at most 520"):
        scan_watches._universe_symbols("HUGE", None)


def test_watch_hand_typed_list_keeps_the_40_cap() -> None:
    too_many = [f"S{i:03d}" for i in range(41)]
    with pytest.raises(scan_watches.ScanWatchError, match="at most 40"):
        scan_watches._universe_symbols(None, too_many)


def test_scan_of_100_symbols_loads_every_symbol_with_bounded_concurrency() -> None:
    symbols = [f"T{i:03d}" for i in range(100)]
    state = {"active": 0, "peak": 0}

    async def loader(sym: str, interval: str, limit: int = 300):
        state["active"] += 1
        state["peak"] = max(state["peak"], state["active"])
        await asyncio.sleep(0)
        state["active"] -= 1
        if sym.endswith("9"):
            return SimpleNamespace(ok=False, reason="no bars")
        frame = pd.DataFrame({"close": [1.0 + i for i in range(60)]})
        return SimpleNamespace(ok=True, df=frame, source="stub", interval=interval, as_of="2026-11-30T00:00:00Z")

    summary = asyncio.run(
        scan_rules.scan_symbols(
            symbols, interval="1d", indicators=[], rules=[], logic="all", loader=loader,
        )
    )
    assert summary.symbols == symbols
    assert len(summary.failures) == 10  # every symbol ending in 9 is reported, not dropped
    assert state["peak"] <= scan_rules.MAX_CONCURRENCY
