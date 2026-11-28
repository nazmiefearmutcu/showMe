"""WHAL#3 — rows without a USD value must not be reported as threshold-tested.

FX and index rows carry no USD notional, and SEC filings carry none either, so
no Min USD test can run on them. The summary must say so instead of "none
crossed $1,000,000", and those rows must not be marked as tested (False).
"""
from __future__ import annotations

import asyncio
import time


import showme.engine.functions.misc.whal as whal_mod
from showme.engine.core.base_function import FunctionDeps
from showme.engine.functions.misc.whal import WHALFunction

HOUR = 3600


def _fx_bars() -> list[dict]:
    """Zero-volume FX bars with one sharp price impulse (volume missing, so no USD notional)."""
    start = time.time() - 6 * HOUR
    closes = [1.1000] * 20 + [1.1060] + [1.1000] * 10
    return [
        {"timestamp": _iso(start + i * 300), "open": c, "high": c, "low": c,
         "close": c, "volume": 0, "interval": "5m", "range": "5d"}
        for i, c in enumerate(closes)
    ]


def _iso(epoch: float) -> str:
    from datetime import datetime, timezone
    return datetime.fromtimestamp(epoch, tz=timezone.utc).isoformat()


async def _fx_bars_fetch(*_args, **_kwargs):
    return _fx_bars()


def test_fx_summary_says_no_usd_basis_instead_of_none_crossed(monkeypatch) -> None:
    monkeypatch.setattr(whal_mod, "_fetch_yahoo_bars", _fx_bars_fetch)
    result = asyncio.run(WHALFunction(FunctionDeps()).execute(
        symbol="EURUSD", market="FX", threshold_usd=1_000_000))
    summary = result.data["summary"]
    assert "none crossed" not in summary, summary
    assert "could not be tested" in summary, summary
    rows = result.data["rows"]
    assert rows, "the FX impulse row should still be listed"
    assert all(row.get("threshold_crossed") is None for row in rows), rows


def test_sec_filings_are_not_counted_as_threshold_tested(monkeypatch) -> None:
    from tests._awareness_fakes import aw_filings_stub, filing_event

    async def _no_bars(*_args, **_kwargs):
        return []

    monkeypatch.setattr(whal_mod, "_fetch_yahoo_bars", _no_bars)
    monkeypatch.setattr(whal_mod, "aw_get", aw_filings_stub([
        filing_event("4", "2026-11-05", "0001-26-000001", "https://www.sec.gov/Archives/a.xml"),
        filing_event("4", "2026-11-03", "0001-26-000002", "https://www.sec.gov/Archives/b.xml"),
        filing_event("4", "2026-10-30", "0001-26-000004", "https://www.sec.gov/Archives/d.xml"),
    ]))

    result = asyncio.run(WHALFunction(FunctionDeps()).execute(
        symbol="AAPL", market="EQUITY", threshold_usd=1_000_000))
    rows = result.data["rows"]
    assert len(rows) == 3, rows
    assert all(row.get("threshold_crossed") is None for row in rows), rows
    summary = result.data["summary"]
    assert "none crossed" not in summary, summary
    assert "SEC filing" in summary and "without a USD value" in summary, summary
