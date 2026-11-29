"""GOAL portfolio-NAV history source pins.

No network: the yfinance adapter is an in-test stand-in and the tax-lot ledger is a
temporary sqlite file with the tax-lot schema. Covers the NAV assumptions maths, the
required-return hand-off figure, the NAV source of the handler, and the fallback chain
NAV -> proxy -> manual with the note the panel shows.
"""
from __future__ import annotations

import asyncio
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import pytest

from showme.analytical import goal_planning as gp
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.functions.portfolio import goal as goal_fn
from showme.engine.functions.portfolio import pnav as pnav_fn


# ------------------------------------------------------------------ helpers


def _epoch(day: str) -> int:
    return int(datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp())


def _ledger(path: Path, lots: list[tuple[str, str, float, float, str]]) -> Path:
    """Tax-lot ledger with buys only: (lot_id, symbol, qty, price, opened_on)."""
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
    for lot_id, symbol, qty, price, day in lots:
        con.execute(
            "INSERT INTO lots(lot_id, symbol, quantity, price, opened_at, account, closed_qty) VALUES (?,?,?,?,?,'main',0)",
            [lot_id, symbol, qty, price, _epoch(day)],
        )
    con.commit()
    con.close()
    return path


def _closes(seed: int, n: int, drift: float = 0.0004, start: str = "2023-01-02") -> pd.Series:
    idx = pd.bdate_range(start, periods=n)
    rng = np.random.default_rng(seed)
    vals = 100 * np.exp(np.cumsum(rng.normal(drift, 0.01, n)))
    return pd.Series(vals, index=idx)


class _FakeYF:
    def __init__(self, closes: dict[str, pd.Series], fail: set[str] | frozenset[str] = frozenset()):
        self.closes = closes
        self.fail = set(fail)
        self.requested: list[str] = []

    async def fetch(self, request: Any) -> Any:
        sym = request.instrument.symbol
        self.requested.append(sym)
        if sym in self.fail or sym not in self.closes:
            raise RuntimeError(f"no data for {sym}")
        s = self.closes[sym]
        return pd.DataFrame({"close": s.to_numpy()}, index=s.index)


def _run(yf: Any, **params: Any) -> Any:
    fn = goal_fn.GOALFunction()
    fn.deps = FunctionDeps(yfinance=yf)
    return asyncio.run(fn.execute(**params))


@pytest.fixture()
def ledger_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / "tax_lots.sqlite"
    monkeypatch.setattr(pnav_fn, "_ledger_path", lambda: path)
    return path


# ------------------------------------------------------------------ registration


def test_goal_is_registered_for_the_nav_source() -> None:
    assert FunctionRegistry.get("GOAL") is not None


# ------------------------------------------------------------------ assumptions maths


def test_nav_assumptions_give_cagr_and_annualised_vol() -> None:
    rets = [0.01, -0.005, 0.002] * 40  # 120 sessions
    out = gp.nav_historical_assumptions(growth=1.5, years=2.0, daily_returns=rets)
    assert out["cagr"] == pytest.approx(1.5 ** 0.5 - 1.0)
    mean = sum(rets) / len(rets)
    var = sum((r - mean) ** 2 for r in rets) / (len(rets) - 1)
    assert out["volatility"] == pytest.approx((var ** 0.5) * (252 ** 0.5))
    assert out["reason"] is None
    assert out["observations"] == 120


def test_nav_assumptions_under_one_year_are_null_with_reason() -> None:
    out = gp.nav_historical_assumptions(growth=1.1, years=0.5, daily_returns=[0.001, 0.002] * 100)
    assert out["cagr"] is None and out["volatility"] is None
    assert "0.50 years" in out["reason"]


def test_nav_assumptions_few_returns_keep_cagr_but_no_volatility() -> None:
    out = gp.nav_historical_assumptions(growth=1.2, years=1.5, daily_returns=[0.001] * 10)
    assert out["cagr"] == pytest.approx(1.2 ** (1 / 1.5) - 1)
    assert out["volatility"] is None
    assert "at least 60" in out["reason"]


def test_nav_assumptions_non_positive_growth_is_null() -> None:
    out = gp.nav_historical_assumptions(growth=0.0, years=2.0, daily_returns=[0.0] * 100)
    assert out["cagr"] is None and out["reason"]


def test_required_return_reaches_the_target_exactly() -> None:
    r = gp.required_return_no_new_saving(nominal=200.0, current=100.0, years=10.0)
    assert r == pytest.approx(2.0 ** 0.1 - 1.0)
    assert 100.0 * (1 + r) ** 10 == pytest.approx(200.0)


@pytest.mark.parametrize("nominal,current,years", [(200.0, 0.0, 10.0), (200.0, 100.0, 0.0), (0.0, 100.0, 5.0)])
def test_required_return_undefined_cases_are_none(nominal: float, current: float, years: float) -> None:
    assert gp.required_return_no_new_saving(nominal, current, years) is None


def test_goal_plan_exposes_the_required_return_hand_off() -> None:
    plan = gp.goal_plan(target=1000.0, years=10, current=500.0, annual_return=0.05, inflation=0.0, target_is_real=False)
    assert plan["required_annual_return_no_new_saving"] == pytest.approx(2.0 ** 0.1 - 1.0)


# ------------------------------------------------------------------ handler: NAV source


def test_nav_source_seeds_assumptions_from_the_ledger(ledger_path: Path) -> None:
    close = _closes(seed=5, n=520)
    _ledger(ledger_path, [("a", "AAA", 10.0, float(close.iloc[0]), close.index[0].strftime("%Y-%m-%d"))])
    yf = _FakeYF({"AAA": close, "SPY": _closes(seed=9, n=520)})
    res = _run(yf, return_source="historical", history_source="nav", mc_trials=100)
    assert res.data["status"] == "ok"
    assert res.data["history_source"] == "nav"
    assert res.data["warnings"] == []
    sources = {a["name"]: a["source"] for a in res.data["assumptions"]}
    assert sources["Expected return"].startswith("portfolio NAV")
    assert sources["Volatility"].startswith("portfolio NAV")
    ret = next(a["value"] for a in res.data["assumptions"] if a["name"] == "Expected return")
    # Single holding bought on day one at the first close: NAV growth equals the price growth.
    years = (close.index[-1] - close.index[0]).days / 365.25
    expected = (float(close.iloc[-1]) / float(close.iloc[0])) ** (1 / years) - 1
    assert ret == pytest.approx(expected, rel=0.02)
    assert "local_tax_lot_ledger" in res.sources
    assert "yfinance" in res.sources
    assert res.data["providers"]["local_tax_lot_ledger"]["requested"] == ["AAA"]
    assert "SPY" not in yf.requested


def test_nav_source_without_ledger_falls_back_to_proxy_and_says_so(ledger_path: Path) -> None:
    assert not ledger_path.exists()
    yf = _FakeYF({"SPY": _closes(seed=2, n=2600, start="2016-01-04")})
    res = _run(yf, return_source="historical", history_source="nav", mc_trials=100)
    assert res.data["status"] == "ok"
    assert res.data["history_source"] == "proxy"
    assert any("Portfolio NAV history unavailable (the tax-lot ledger has no buys or sells)" in w and "SPY proxy" in w
               for w in res.data["warnings"])
    sources = {a["name"]: a["source"] for a in res.data["assumptions"]}
    assert "SPY" in sources["Expected return"]
    assert "yfinance" in res.sources and "local_tax_lot_ledger" not in res.sources


def test_nav_source_too_short_history_falls_back_to_proxy(ledger_path: Path) -> None:
    close = _closes(seed=8, n=120)  # about six months
    _ledger(ledger_path, [("a", "AAA", 5.0, float(close.iloc[0]), close.index[0].strftime("%Y-%m-%d"))])
    yf = _FakeYF({"AAA": close, "SPY": _closes(seed=3, n=2600, start="2016-01-04")})
    res = _run(yf, return_source="historical", history_source="nav", mc_trials=100)
    assert res.data["history_source"] == "proxy"
    assert any("under one year" in w or "spans" in w for w in res.data["warnings"])


def test_nav_source_unpriced_ledger_falls_back_to_manual_when_proxy_also_fails(ledger_path: Path) -> None:
    _ledger(ledger_path, [("a", "ZZZ", 5.0, 50.0, "2023-01-02")])
    res = _run(_FakeYF({}), return_source="historical", history_source="nav", mc_trials=100)
    assert res.data["history_source"] is None
    warnings = " ".join(res.data["warnings"])
    assert "no daily closes for any ledger symbol (ZZZ)" in warnings
    assert "manual assumptions used" in warnings
    assert all("manual" in a["source"] for a in res.data["assumptions"][:2])


def test_nav_source_without_adapter_says_so(ledger_path: Path) -> None:
    _ledger(ledger_path, [("a", "AAA", 5.0, 50.0, "2023-01-02")])
    res = _run(None, return_source="historical", history_source="nav", mc_trials=100)
    assert res.data["history_source"] is None
    assert any("yfinance adapter is not configured" in w for w in res.data["warnings"])


def test_proxy_history_source_is_unchanged_and_labelled(ledger_path: Path) -> None:
    yf = _FakeYF({"SPY": _closes(seed=4, n=2600, start="2016-01-04")})
    res = _run(yf, return_source="historical", history_source="proxy", mc_trials=100)
    assert res.data["history_source"] == "proxy"
    assert res.data["warnings"] == []
    assert res.sources == ["user_input", "yfinance"]


def test_unknown_history_source_is_an_input_error() -> None:
    res = _run(None, return_source="historical", history_source="bogus")
    assert res.data["status"] == "input_error"
    assert "history_source" in res.data["reason"]


def test_goal_result_carries_the_required_return_for_the_hand_off() -> None:
    res = _run(None, current_savings=100000, goal_amount=200000, goal_years=10, mc_trials=100)
    goal = res.data["goal"]
    # The goal is in today's money: the nominal target is inflated at the default 2.5% over 10 years.
    nominal = 200000 * 1.025 ** 10
    assert goal["target_nominal"] == pytest.approx(nominal)
    assert goal["required_annual_return_no_new_saving"] == pytest.approx((nominal / 100000) ** 0.1 - 1)


# ------------------------------------------------------------------ split handling (NAV source)


class _SplitYF:
    """Stand-in adapter that returns unadjusted closes and a yfinance-style splits column."""

    def __init__(self, closes: dict[str, pd.Series], splits: dict[str, pd.Series]) -> None:
        self.closes = closes
        self.splits = splits

    async def fetch(self, request: Any) -> Any:
        sym = request.instrument.symbol
        s = self.closes[sym]
        return pd.DataFrame({"close": s.to_numpy(), "splits": self.splits[sym].to_numpy()}, index=s.index)


def test_nav_source_is_not_read_as_a_fall_across_a_two_for_one_split(ledger_path: Path) -> None:
    # Flat price of 100 that halves to 50 after a 2-for-1 split: the holder has twice the shares,
    # so the portfolio value is unchanged and the NAV history must show no return at all.
    idx = pd.bdate_range("2023-01-02", periods=520)
    close = pd.Series(100.0, index=idx)
    close.iloc[260:] = 50.0
    splits = pd.Series(0.0, index=idx)
    splits.iloc[260] = 2.0
    _ledger(ledger_path, [("a", "AAA", 10.0, 100.0, idx[0].strftime("%Y-%m-%d"))])
    res = _run(_SplitYF({"AAA": close}, {"AAA": splits}), return_source="historical", history_source="nav", mc_trials=100)
    assert res.data["history_source"] == "nav"
    ret = next(a["value"] for a in res.data["assumptions"] if a["name"] == "Expected return")
    vol = next(a["value"] for a in res.data["assumptions"] if a["name"] == "Volatility")
    assert ret == pytest.approx(0.0, abs=1e-9)
    assert vol == pytest.approx(0.0, abs=1e-9)


def test_split_adjusted_trades_keep_flow_and_cost() -> None:
    from showme.engine.functions.portfolio import pnav_math as pm

    trade = pm.Trade(day=pd.Timestamp("2023-01-02"), symbol="AAA", qty=10.0, price=100.0,
                     lot_price=100.0, account="main", kind="buy")
    splits = {"AAA": pd.Series([0.0, 2.0], index=pd.DatetimeIndex(["2023-01-02", "2023-06-01"]))}
    (adj,) = goal_fn._split_adjusted_trades([trade], splits)
    assert adj.qty == pytest.approx(20.0)
    assert adj.price == pytest.approx(50.0)
    assert adj.flow == pytest.approx(trade.flow)
    assert adj.cost == pytest.approx(trade.cost)


def test_split_on_or_before_the_trade_day_is_not_applied() -> None:
    from showme.engine.functions.portfolio import pnav_math as pm

    trade = pm.Trade(day=pd.Timestamp("2023-06-01"), symbol="AAA", qty=10.0, price=50.0,
                     lot_price=50.0, account="main", kind="buy")
    splits = {"AAA": pd.Series([2.0], index=pd.DatetimeIndex(["2023-06-01"]))}
    (adj,) = goal_fn._split_adjusted_trades([trade], splits)
    assert adj is trade
