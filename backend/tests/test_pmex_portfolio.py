"""PMEX pins: ledger cash flows against a benchmark index (Kaplan-Schoar PME and direct alpha).

No network: the yfinance adapter is an in-test stand-in and the ledger is a
temporary sqlite file with the tax-lot schema.
"""
from __future__ import annotations

import asyncio
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.functions.portfolio import pme as pmex_fn


def _epoch(day: str) -> int:
    return int(datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp())


def _make_ledger(path: Path, lots: list[tuple], sells: list[tuple] = ()) -> Path:
    con = sqlite3.connect(str(path))
    con.execute(
        "CREATE TABLE lots (lot_id TEXT PRIMARY KEY, symbol TEXT NOT NULL, quantity REAL NOT NULL, "
        "price REAL NOT NULL, opened_at INTEGER NOT NULL, account TEXT DEFAULT 'main', closed_qty REAL DEFAULT 0)"
    )
    con.execute(
        "CREATE TABLE realized (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, symbol TEXT NOT NULL, "
        "sold_lot TEXT NOT NULL, qty REAL NOT NULL, sale_price REAL NOT NULL, cost_basis REAL NOT NULL, "
        "realized_pnl REAL NOT NULL, holding_days INTEGER NOT NULL, term TEXT NOT NULL)"
    )
    for lot_id, symbol, qty, price, day, account in lots:
        con.execute(
            "INSERT INTO lots(lot_id, symbol, quantity, price, opened_at, account, closed_qty) VALUES (?,?,?,?,?,?,0)",
            [lot_id, symbol, qty, price, _epoch(day), account],
        )
    for day, symbol, lot_id, qty, sale_price, lot_price in sells:
        con.execute(
            "INSERT INTO realized(ts, symbol, sold_lot, qty, sale_price, cost_basis, realized_pnl, holding_days, term) "
            "VALUES (?,?,?,?,?,?,?,?,?)",
            [_epoch(day), symbol, lot_id, qty, sale_price, qty * lot_price, qty * (sale_price - lot_price), 0, "short"],
        )
    con.commit()
    con.close()
    return path


class _FakeYFinance:
    """Offline daily closes. A symbol absent from ``closes`` raises, like a dead feed."""

    def __init__(self, closes: dict[str, pd.Series]):
        self._closes = closes

    async def fetch(self, request):
        close = self._closes[request.instrument.symbol]
        return pd.DataFrame({"close": close.to_numpy()}, index=close.index)


def _series(start: str, values) -> pd.Series:
    values = np.asarray(values, dtype=float)
    return pd.Series(values, index=pd.bdate_range(start, periods=len(values)))


def _run(monkeypatch, tmp_path: Path, *, lots, closes, sells=(), **params):
    db = _make_ledger(tmp_path / "tax_lots.sqlite", lots=lots, sells=list(sells))
    monkeypatch.setattr(pmex_fn, "_ledger_path", lambda: db)
    fn = pmex_fn.PMEXFunction(deps=FunctionDeps(yfinance=_FakeYFinance(closes)))
    return asyncio.run(fn.execute(**params))


def test_pmex_is_registered():
    import showme.engine.functions.portfolio.pme  # noqa: F401

    assert FunctionRegistry.get("PMEX") is not None


def test_flat_index_gives_pme_equal_to_the_price_multiple(monkeypatch, tmp_path: Path) -> None:
    # Index flat at 100: PME must equal the open book's multiple (150 / 100 = 1.5).
    spy = _series("2023-12-01", np.full(160, 100.0))
    aaa_values = np.linspace(100.0, 150.0, len(spy))
    aaa = pd.Series(aaa_values, index=spy.index)
    result = _run(
        monkeypatch, tmp_path,
        lots=[("a", "AAA", 10, 100.0, "2024-01-02", "main")],
        closes={"AAA": aaa, "SPY": spy},
    )
    data = result.data
    assert data["status"] == "ok"
    assert data["pme"] == pytest.approx(1.5, rel=1e-6)
    assert data["direct_alpha"] > 0
    assert data["contributions"] == pytest.approx(1000.0)
    assert data["nav_end"] == pytest.approx(10 * aaa.iloc[-1])
    assert data["benchmark"] == "SPY"
    assert data["flows"]["contributions"] == 1
    assert data["cash_flows"][0]["kind"] == "contribution"
    assert data["cash_flows"][0]["amount"] == pytest.approx(-1000.0)


def test_timing_and_price_only_warnings_are_always_stated(monkeypatch, tmp_path: Path) -> None:
    spy = _series("2023-12-01", np.full(160, 100.0))
    aaa = pd.Series(np.linspace(100.0, 120.0, len(spy)), index=spy.index)
    result = _run(
        monkeypatch, tmp_path,
        lots=[("a", "AAA", 5, 100.0, "2024-01-02", "main")],
        closes={"AAA": aaa, "SPY": spy},
    )
    warnings = " ".join(result.data["warnings"])
    assert "Cash-flow timing" in warnings
    assert "price-only" in warnings
    assert result.data["as_of"] == spy.index[-1].date().isoformat()


def test_distributions_from_sells_enter_the_flows(monkeypatch, tmp_path: Path) -> None:
    spy = _series("2023-12-01", np.full(160, 100.0))
    aaa = pd.Series(np.full(len(spy), 120.0), index=spy.index)
    result = _run(
        monkeypatch, tmp_path,
        lots=[("a", "AAA", 10, 100.0, "2024-01-02", "main")],
        sells=[("2024-02-01", "AAA", "a", 4, 120.0, 100.0)],
        closes={"AAA": aaa, "SPY": spy},
    )
    data = result.data
    assert data["distributions"] == pytest.approx(480.0)
    assert any(f["kind"] == "distribution" and f["amount"] == pytest.approx(480.0) for f in data["cash_flows"])
    assert data["holdings"]["AAA"]["quantity"] == pytest.approx(6.0)


def test_missing_close_for_a_held_symbol_blocks_pme_instead_of_zeroing(monkeypatch, tmp_path: Path) -> None:
    spy = _series("2023-12-01", np.full(160, 100.0))
    result = _run(
        monkeypatch, tmp_path,
        lots=[("a", "AAA", 10, 100.0, "2024-01-02", "main")],
        closes={"SPY": spy},  # AAA not returned by the feed
    )
    data = result.data
    assert data["status"] == "unpriced_holdings"
    assert data["pme"] is None
    assert data["nav_end"] is None
    assert "AAA" in data["reason"]


def test_missing_benchmark_is_a_provider_state_not_a_number(monkeypatch, tmp_path: Path) -> None:
    aaa = _series("2023-12-01", np.linspace(100.0, 130.0, 160))
    result = _run(
        monkeypatch, tmp_path,
        lots=[("a", "AAA", 10, 100.0, "2024-01-02", "main")],
        closes={"AAA": aaa},  # SPY missing
    )
    assert result.data["status"] == "provider_unavailable"
    assert result.data["pme"] is None
    assert "SPY" in result.data["reason"]


def test_empty_ledger_is_explicit(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr(pmex_fn, "_ledger_path", lambda: tmp_path / "none.sqlite")
    fn = pmex_fn.PMEXFunction(deps=FunctionDeps(yfinance=_FakeYFinance({})))
    result = asyncio.run(fn.execute())
    assert result.data["status"] == "empty_ledger"
    assert result.data["pme"] is None


def test_flows_before_index_history_are_excluded_and_named(monkeypatch, tmp_path: Path) -> None:
    # Index history starts after the only purchase, so nothing can be valued.
    spy = _series("2024-03-01", np.full(80, 100.0))
    aaa = _series("2023-12-01", np.linspace(100.0, 130.0, 160))
    result = _run(
        monkeypatch, tmp_path,
        lots=[("a", "AAA", 10, 100.0, "2024-01-02", "main")],
        closes={"AAA": aaa, "SPY": spy},
    )
    data = result.data
    assert data["status"] == "unavailable"
    assert data["pme"] is None
    assert any("before the index history" in w for w in data["warnings"])


def test_account_filter_restricts_the_ledger(monkeypatch, tmp_path: Path) -> None:
    spy = _series("2023-12-01", np.full(160, 100.0))
    aaa = _series("2023-12-01", np.linspace(100.0, 150.0, 160))
    result = _run(
        monkeypatch, tmp_path,
        lots=[("a", "AAA", 10, 100.0, "2024-01-02", "main"), ("b", "AAA", 10, 100.0, "2024-01-03", "ira")],
        closes={"AAA": aaa, "SPY": spy},
        account="ira",
    )
    assert result.data["contributions"] == pytest.approx(1000.0)
    assert result.data["holdings"]["AAA"]["quantity"] == pytest.approx(10.0)


def test_timing_warning_is_stated_once_and_flow_count_excludes_the_terminal_nav(monkeypatch, tmp_path: Path) -> None:
    spy = _series("2023-12-01", np.full(160, 100.0))
    aaa = pd.Series(np.linspace(100.0, 150.0, len(spy)), index=spy.index)
    result = _run(
        monkeypatch, tmp_path,
        lots=[("a", "AAA", 10, 100.0, "2024-01-02", "main")],
        closes={"AAA": aaa, "SPY": spy},
    )
    timing = [w for w in result.data["warnings"] if w.startswith("Cash-flow timing:")]
    assert len(timing) == 1
    # One ledger buy: the open book is the terminal NAV, not a listed flow.
    assert result.data["flows"]["total"] == len(result.data["cash_flows"]) == 1
