"""PNAV pins: ledger reading, NAV/TWR honesty, gaps, drawdowns, relative risk,
Monte Carlo labelling and the handler's explicit provider/ledger states.

No network: the yfinance adapter is an in-test stand-in and the ledger is a
temporary sqlite file with the tax-lot schema.
"""
from __future__ import annotations

import asyncio
import sqlite3
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps
from showme.engine.functions.portfolio import pnav as pnav_fn
from showme.engine.functions.portfolio import pnav_math as m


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


def _bdays(start: str, n: int) -> pd.DatetimeIndex:
    return pd.bdate_range(start, periods=n)


def test_read_ledger_reads_buys_and_sells_and_filters_account(tmp_path: Path) -> None:
    db = _make_ledger(
        tmp_path / "tax_lots.sqlite",
        lots=[("a", "aapl", 10, 100.0, "2024-01-02", "main"), ("b", "MSFT", 5, 200.0, "2024-01-03", "ira")],
        sells=[("2024-02-01", "AAPL", "a", 4, 120.0, 100.0)],
    )
    trades = m.read_ledger(db)
    assert [t.kind for t in trades] == ["buy", "buy", "sell"]
    assert trades[0].symbol == "AAPL"
    assert trades[2].qty == -4 and trades[2].price == 120.0 and trades[2].lot_price == 100.0
    only_ira = m.read_ledger(db, account="ira")
    assert [t.symbol for t in only_ira] == ["MSFT"]


def test_read_ledger_missing_file_is_empty_and_creates_nothing(tmp_path: Path) -> None:
    target = tmp_path / "nope.sqlite"
    assert m.read_ledger(target) == []
    assert not target.exists()


def test_flat_prices_give_zero_return_and_no_drawdown() -> None:
    days = _bdays("2024-01-02", 40)
    closes = pd.DataFrame({"AAA": 50.0}, index=days)
    trades = [m.Trade(days[0], "AAA", 10, 50.0, 50.0, "main", "buy")]
    report = m.build_report(trades, closes, pd.Series(100.0, index=days), benchmark="SPY", as_of=date(2024, 3, 1))
    assert report["status"] == "ok"
    assert report["kpis"]["twr_total"] == pytest.approx(0.0, abs=1e-12)
    assert report["drawdowns"]["max"] == pytest.approx(0.0, abs=1e-12)
    assert report["gaps"]["gap_days"] == 0


def test_twr_is_neutral_to_a_mid_period_purchase_at_the_close() -> None:
    """A buy made at the day's close must not change the time-weighted return."""
    days = _bdays("2024-01-02", 60)
    prices = np.linspace(100.0, 130.0, len(days))
    closes = pd.DataFrame({"AAA": prices}, index=days)
    single = [m.Trade(days[0], "AAA", 10, prices[0], prices[0], "main", "buy")]
    with_add = single + [m.Trade(days[30], "AAA", 10, prices[30], prices[30], "main", "buy")]
    r1 = m.build_report(single, closes, None, benchmark="SPY", as_of=date(2024, 4, 1))
    r2 = m.build_report(with_add, closes, None, benchmark="SPY", as_of=date(2024, 4, 1))
    # Full price path: 100 -> 130 on the single position. The add shares the same price moves.
    assert r1["kpis"]["twr_total"] == pytest.approx(130.0 / 100.0 - 1.0, rel=1e-6)
    assert r2["kpis"]["twr_total"] == pytest.approx(r1["kpis"]["twr_total"], rel=1e-3)


def test_missing_price_beyond_fill_window_is_a_gap_not_zero() -> None:
    days = _bdays("2024-01-02", 40)
    prices = pd.Series(100.0, index=days)
    prices.iloc[10:25] = np.nan  # 15 sessions, longer than MAX_FILL_DAYS
    closes = pd.DataFrame({"AAA": prices})
    trades = [m.Trade(days[0], "AAA", 10, 100.0, 100.0, "main", "buy")]
    report = m.build_report(trades, closes, None, benchmark="SPY", as_of=date(2024, 3, 1))
    assert report["gaps"]["gap_days"] > 0
    assert report["gaps"]["dates"][0] == days[15].strftime("%Y-%m-%d")  # first 5 sessions carried forward
    gap_points = [p for p in report["series"]["points"] if p["d"] == days[17].strftime("%Y-%m-%d")]
    assert gap_points and gap_points[0]["nav"] is None and gap_points[0]["twr"] is None
    assert any("no price" in w for w in report["warnings"])


def test_symbol_without_any_price_is_reported_missing() -> None:
    days = _bdays("2024-01-02", 30)
    closes = pd.DataFrame({"AAA": 100.0}, index=days)
    trades = [
        m.Trade(days[0], "AAA", 1, 100.0, 100.0, "main", "buy"),
        m.Trade(days[0], "ZZZ", 1, 10.0, 10.0, "main", "buy"),
    ]
    report = m.build_report(trades, closes, None, benchmark="SPY", as_of=date(2024, 2, 1))
    assert report["gaps"]["missing_symbols"] == ["ZZZ"]


def test_drawdown_periods_name_peak_trough_and_recovery() -> None:
    idx = pd.Series(
        [100, 120, 108, 90, 100, 125, 130, 128, 130, 131],
        index=pd.bdate_range("2024-01-01", periods=10),
        dtype=float,
    )
    periods = m.drawdown_periods(idx, top=5)
    assert len(periods) == 2
    worst = periods[0]
    assert worst["depth"] == pytest.approx(90 / 120 - 1)
    assert worst["peak"] == idx.index[1].strftime("%Y-%m-%d")
    assert worst["trough"] == idx.index[3].strftime("%Y-%m-%d")
    assert worst["recovery"] == idx.index[5].strftime("%Y-%m-%d")
    assert worst["open"] is False
    assert periods[1]["depth"] == pytest.approx(128 / 130 - 1)
    assert periods[1]["open"] is False and periods[1]["recovery"] == idx.index[8].strftime("%Y-%m-%d")
    still_down = m.drawdown_periods(pd.Series([100.0, 110.0, 105.0], index=pd.bdate_range("2024-01-01", periods=3)))
    assert still_down[0]["open"] is True and still_down[0]["recovery"] is None


def test_beta_and_alpha_of_a_levered_copy_of_the_benchmark() -> None:
    rng = np.random.default_rng(3)
    n = 300
    bench_ret = rng.normal(0.0004, 0.01, n)
    bench = 100 * np.cumprod(1 + bench_ret)
    days = pd.bdate_range("2023-01-02", periods=n)
    port_ret = 2.0 * bench_ret
    r = pd.Series(port_ret, index=days)
    b = pd.Series(bench_ret, index=days)
    rel = m._relative(r, b)
    assert rel["beta"] == pytest.approx(2.0, rel=1e-9)
    assert rel["r_squared"] == pytest.approx(1.0, rel=1e-9)
    assert rel["n_aligned"] == n
    assert rel["tracking_error"] == pytest.approx(np.std(bench_ret, ddof=1) * np.sqrt(252), rel=1e-6)
    assert bench.size == n


def test_monte_carlo_is_seeded_labelled_and_needs_history() -> None:
    r = pd.Series(np.random.default_rng(1).normal(0.0005, 0.01, 250))
    first = m.monte_carlo(r, horizon=60, seed=7, paths=200)
    again = m.monte_carlo(r, horizon=60, seed=7, paths=200)
    other = m.monte_carlo(r, horizon=60, seed=8, paths=200)
    assert first["is_simulation"] is True
    assert len(first["fan"]) == 60
    assert first["fan"] == again["fan"]
    assert first["fan"] != other["fan"]
    assert first["prob_loss"] is not None and 0.0 <= first["prob_loss"] <= 1.0
    short = m.monte_carlo(pd.Series([0.01] * 10), horizon=60, seed=7)
    assert short["insufficient"] is True and "fan" not in short


def test_since_first_trade_period_is_always_covered() -> None:
    days = _bdays("2024-01-02", 260)
    closes = pd.DataFrame({"AAA": np.linspace(100, 150, len(days))}, index=days)
    trades = [m.Trade(days[0], "AAA", 10, 100.0, 100.0, "main", "buy")]
    report = m.build_report(trades, closes, pd.Series(np.linspace(200, 220, len(days)), index=days),
                            benchmark="SPY", as_of=date(2025, 1, 1))
    since = [p for p in report["periods"] if p["label"] == "Since first trade"][0]
    assert since["portfolio"] == pytest.approx(150 / 100 - 1, rel=1e-6)
    assert since["benchmark"] == pytest.approx(220 / 200 - 1, rel=1e-6)
    one_year = [p for p in report["periods"] if p["label"] == "1Y"][0]
    assert one_year["note"] is not None  # ledger starts after the 1Y window start


def test_empty_ledger_is_an_explicit_status() -> None:
    report = m.build_report([], pd.DataFrame(), None, benchmark="SPY", as_of=date(2024, 1, 1))
    assert report["status"] == "empty_ledger"
    assert "series" not in report


class _FakeYF:
    def __init__(self, closes: dict[str, pd.Series], fail: set[str] = frozenset()) -> None:
        self.closes = closes
        self.fail = fail
        self.requested: list[str] = []

    async def fetch(self, request: Any) -> pd.DataFrame:
        sym = request.instrument.symbol
        self.requested.append(sym)
        if sym in self.fail or sym not in self.closes:
            raise RuntimeError(f"no data for {sym}")
        s = self.closes[sym]
        return pd.DataFrame({"close": s.to_numpy()}, index=s.index)


def _run_handler(ledger: Path, yf: Any, monkeypatch: pytest.MonkeyPatch, **params: Any) -> Any:
    monkeypatch.setattr(pnav_fn, "_ledger_path", lambda: ledger)
    fn = pnav_fn.PNAVFunction()
    fn.deps = FunctionDeps(yfinance=yf)
    return asyncio.run(fn.execute(**params))


def test_handler_reports_empty_ledger_without_calling_provider(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    ledger = _make_ledger(tmp_path / "t.sqlite", lots=[])
    yf = _FakeYF({})
    res = _run_handler(ledger, yf, monkeypatch)
    assert res.data["status"] == "empty_ledger"
    assert yf.requested == []


def test_handler_without_adapter_says_provider_unavailable(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    ledger = _make_ledger(tmp_path / "t.sqlite", lots=[("a", "AAA", 10, 100.0, "2024-01-02", "main")])
    res = _run_handler(ledger, None, monkeypatch)
    assert res.data["status"] == "provider_unavailable"
    assert "yfinance" in res.data["reason"]


def test_handler_builds_report_with_mocked_prices_and_names_failed_benchmark(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    days = _bdays("2024-01-02", 120)
    ledger = _make_ledger(tmp_path / "t.sqlite", lots=[("a", "AAA", 10, 100.0, "2024-01-02", "main")])
    yf = _FakeYF({"AAA": pd.Series(np.linspace(100, 120, len(days)), index=days)}, fail={"SPY"})
    res = _run_handler(ledger, yf, monkeypatch, benchmark="spy", mc_horizon=30, mc_seed=5)
    assert res.data["status"] == "ok"
    assert res.data["benchmark"] == "SPY"
    assert res.data["monte_carlo"]["is_simulation"] is True
    assert res.data["monte_carlo"]["seed"] == 5
    assert any("Benchmark SPY" in w for w in res.warnings)
    assert "yfinance" in res.sources and "local_tax_lot_ledger" in res.sources


def test_handler_rejects_malformed_benchmark_and_clamps_horizon(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    days = _bdays("2024-01-02", 120)
    ledger = _make_ledger(tmp_path / "t.sqlite", lots=[("a", "AAA", 10, 100.0, "2024-01-02", "main")])
    yf = _FakeYF({"AAA": pd.Series(100.0, index=days), "SPY": pd.Series(100.0, index=days)})
    res = _run_handler(ledger, yf, monkeypatch, benchmark="drop table;", mc_horizon=99999)
    assert res.data["benchmark"] == "SPY"
    assert res.data["monte_carlo"]["horizon"] == 1260


def test_return_across_a_gap_is_kept_out_of_daily_statistics() -> None:
    """The first priced day after a gap spans several sessions: it chain-links the index
    but must not be counted as one daily return (vol, VaR and the bootstrap use daily returns)."""
    days = _bdays("2024-01-02", 40)
    prices = pd.Series(np.linspace(100.0, 130.0, len(days)), index=days)
    prices.iloc[10:25] = np.nan  # sessions 15-24 are beyond the 5-session carry-forward
    closes = pd.DataFrame({"AAA": prices})
    trades = [m.Trade(days[0], "AAA", 10, 100.0, 100.0, "main", "buy")]
    report = m.build_report(trades, closes, None, benchmark="SPY", as_of=date(2024, 3, 1))
    # 40 sessions, minus 10 gap sessions, minus the post-gap session whose return spans the gap = 29.
    assert report["distribution"]["n"] == 29
    # The index still telescopes through the gap to the last price.
    assert report["kpis"]["twr_total"] == pytest.approx(130.0 / 100.0 - 1.0, rel=1e-6)


def test_trade_stamped_on_a_weekend_snaps_to_the_next_priced_session() -> None:
    days = _bdays("2024-01-02", 40)
    closes = pd.DataFrame({"AAA": 100.0}, index=days)
    saturday = pd.Timestamp("2024-01-06")
    trades = [m.Trade(saturday, "AAA", 10, 100.0, 100.0, "main", "buy")]
    report = m.build_report(trades, closes, None, benchmark="SPY", as_of=date(2024, 3, 1))
    assert report["first_trade"] == "2024-01-08"
    weekend_points = [p["d"] for p in report["series"]["points"] if pd.Timestamp(p["d"]).dayofweek >= 5]
    assert weekend_points == []


def test_as_of_is_the_last_priced_session_and_generated_on_is_the_run_date() -> None:
    days = _bdays("2024-01-02", 40)
    closes = pd.DataFrame({"AAA": np.linspace(100, 110, len(days))}, index=days)
    trades = [m.Trade(days[0], "AAA", 10, 100.0, 100.0, "main", "buy")]
    report = m.build_report(trades, closes, None, benchmark="SPY", as_of=date(2024, 3, 1))
    assert report["as_of"] == days[-1].strftime("%Y-%m-%d")
    assert report["generated_on"] == "2024-03-01"


def test_handler_survives_a_non_numeric_timeout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    days = _bdays("2024-01-02", 120)
    ledger = _make_ledger(tmp_path / "t.sqlite", lots=[("a", "AAA", 10, 100.0, "2024-01-02", "main")])
    yf = _FakeYF({"AAA": pd.Series(100.0, index=days), "SPY": pd.Series(100.0, index=days)})
    res = _run_handler(ledger, yf, monkeypatch, yfinance_timeout="soon")
    assert res.data["status"] == "ok"
    assert res.metadata["as_of"] == days[-1].strftime("%Y-%m-%d")


def test_handler_names_the_ledger_symbols_when_none_could_be_priced(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    days = _bdays("2024-01-02", 120)
    ledger = _make_ledger(tmp_path / "t.sqlite", lots=[("a", "AAA", 10, 100.0, "2024-01-02", "main")])
    yf = _FakeYF({"SPY": pd.Series(100.0, index=days)}, fail={"AAA"})
    res = _run_handler(ledger, yf, monkeypatch)
    assert res.data["status"] == "provider_unavailable"
    assert "AAA" in res.data["reason"]


class _FakeYFCurrency(_FakeYF):
    """Prices as in _FakeYF; REFDATA answers with a listing currency (or fails) per symbol."""

    def __init__(self, closes: dict[str, pd.Series], currencies: dict[str, Any]) -> None:
        super().__init__(closes)
        self.currencies = currencies

    async def fetch(self, request: Any) -> Any:
        from showme.engine.core.base_data_source import DataKind

        if request.kind == DataKind.REFDATA:
            sym = request.instrument.symbol
            value = self.currencies.get(sym)
            if isinstance(value, BaseException):
                raise value
            return type("Ref", (), {"currency": value})()
        return await super().fetch(request)


def test_nav_currency_is_the_single_listing_currency_of_every_priced_holding(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    days = _bdays("2024-01-02", 120)
    ledger = _make_ledger(
        tmp_path / "t.sqlite",
        lots=[("a", "AAA", 10, 100.0, "2024-01-02", "main"), ("b", "BBB", 5, 50.0, "2024-01-02", "main")],
    )
    closes = {"AAA": pd.Series(np.linspace(100, 120, len(days)), index=days),
              "BBB": pd.Series(np.linspace(50, 60, len(days)), index=days),
              "SPY": pd.Series(np.linspace(300, 330, len(days)), index=days)}
    yf = _FakeYFCurrency(closes, {"AAA": "USD", "BBB": "USD"})
    res = _run_handler(ledger, yf, monkeypatch)
    assert res.data["status"] == "ok"
    assert res.data["currency"]["base"] == "USD"
    assert res.data["currency"]["by_symbol"] == {"AAA": "USD", "BBB": "USD"}
    assert res.data["kpis"]["nav_currency"] == "USD"


def test_mixed_or_unknown_listing_currency_leaves_nav_without_a_currency(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    days = _bdays("2024-01-02", 120)
    ledger = _make_ledger(
        tmp_path / "t.sqlite",
        lots=[("a", "AAA", 10, 100.0, "2024-01-02", "main"), ("b", "BBB", 5, 50.0, "2024-01-02", "main"),
              ("c", "CCC", 5, 50.0, "2024-01-02", "main")],
    )
    closes = {s: pd.Series(np.linspace(100, 110, len(days)), index=days) for s in ("AAA", "BBB", "CCC", "SPY")}
    # AAA trades in EUR, BBB in GBp (pence, not an ISO code), CCC has no reference data at all.
    yf = _FakeYFCurrency(closes, {"AAA": "EUR", "BBB": "GBp", "CCC": RuntimeError("no refdata")})
    res = _run_handler(ledger, yf, monkeypatch)
    assert res.data["status"] == "ok"
    assert res.data["currency"]["base"] is None
    assert res.data["currency"]["by_symbol"] == {"AAA": "EUR", "BBB": None, "CCC": None}
    assert res.data["kpis"]["nav_currency"] is None
    assert "not converted" in res.data["currency"]["note"]


def test_single_non_usd_listing_currency_is_the_nav_currency(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    days = _bdays("2024-01-02", 120)
    ledger = _make_ledger(tmp_path / "t.sqlite", lots=[("a", "AAA", 10, 100.0, "2024-01-02", "main")])
    closes = {"AAA": pd.Series(np.linspace(100, 120, len(days)), index=days),
              "SPY": pd.Series(np.linspace(300, 330, len(days)), index=days)}
    res = _run_handler(ledger, _FakeYFCurrency(closes, {"AAA": "EUR"}), monkeypatch)
    assert res.data["kpis"]["nav_currency"] == "EUR"
    assert res.data["currency"]["base"] == "EUR"
