"""Backtest parity package (W1): analytics, purged k-fold, spec walk-forward,
BTFW real-by-default, the real-bars loader and the backtest route.

The network is never touched: providers are replaced with in-memory fakes.
"""
from __future__ import annotations

import asyncio
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.portfolio.btfw import BTFWFunction
from showme.engine.services import backtest_analytics as ba
from showme.engine.services.backtest_framework import (
    LeakageError as FrameworkLeakageError,
    WalkForwardBacktest,
)
from showme.engine.services.purged_kfold import (
    LeakageError,
    PurgedFold,
    assert_no_leakage,
    embargo_bars,
    purged_kfold_splits,
)


def _frame(n: int, seed: int = 3, drift: float = 0.05) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100 + np.cumsum(rng.normal(drift, 1.0, n))
    close = np.maximum(close, 5.0)
    idx = pd.date_range("2024-01-01", periods=n, freq="B", tz="UTC")
    return pd.DataFrame({"open": close, "high": close * 1.01, "low": close * 0.99,
                         "close": close, "volume": 1_000_000.0}, index=idx)


def _equity(values, start="2024-01-01", freq="D") -> pd.Series:
    idx = pd.date_range(start, periods=len(values), freq=freq, tz="UTC")
    return pd.Series(values, index=idx, dtype=float)


# ── analytics ──────────────────────────────────────────────────────────────

def test_full_metrics_flags_short_samples_as_null_not_zero() -> None:
    m = ba.full_metrics(_equity([100, 101, 102]), periods_per_year_=252)
    assert m["sample_sufficient"] is False
    assert m["sharpe"] is None
    assert m["var95"] is None
    assert m["win_rate"] is None  # no trades: a gap, not 0


def test_full_metrics_known_drawdown_and_tail_fields() -> None:
    values = [100.0] * 5 + [90.0] * 5 + [110.0] * 40
    rng = np.random.default_rng(0)
    values = list(np.array(values) * (1 + rng.normal(0, 0.001, len(values))))
    m = ba.full_metrics(_equity(values), periods_per_year_=252)
    assert m["sample_sufficient"] is True
    assert m["max_drawdown"] == pytest.approx(-0.1, abs=0.01)
    assert m["var95"] is not None and m["cvar95"] <= m["var95"]
    assert m["skewness"] is not None and m["kurtosis"] is not None
    assert m["ulcer_index"] is not None and m["ulcer_index"] > 0


def test_profit_factor_is_null_when_no_trade_lost() -> None:
    stats = ba.trade_stats([0.02, 0.05, 0.01])
    assert stats["win_rate"] == 1.0
    assert stats["profit_factor"] is None
    assert stats["expectancy"] == pytest.approx(0.02667, abs=1e-4)


def test_trade_stats_on_mixed_trades() -> None:
    stats = ba.trade_stats([0.10, -0.05, -0.05, 0.10])
    assert stats["win_rate"] == 0.5
    assert stats["profit_factor"] == pytest.approx(2.0)
    assert stats["max_consecutive_losses"] == 2


def test_round_trip_returns_from_positions() -> None:
    close = [100.0, 110.0, 121.0, 100.0, 90.0]
    pos = [0.0, 1.0, 1.0, 0.0, -1.0]
    rets = ba.round_trip_returns(close, pos)
    # Only the closed long counts. The short is still open on the last bar,
    # so it is not a closed trade and must not enter win rate or expectancy.
    assert len(rets) == 1
    assert rets[0] == pytest.approx(100.0 / 110.0 - 1.0)
    marked = ba.round_trip_returns(close, pos, include_open=True)
    assert len(marked) == 2
    assert marked[1] == pytest.approx(0.0)


def test_drawdown_episodes_report_peak_trough_and_recovery() -> None:
    values = [100, 120, 90, 100, 130, 110, 125]
    eps = ba.drawdown_episodes(_equity(values), top=5)
    assert len(eps) == 2
    deepest = eps[0]
    assert deepest["depth"] == pytest.approx(90 / 120 - 1, abs=1e-6)
    assert deepest["recovered"] is True
    assert deepest["peak"].startswith("2024-01-02")
    assert deepest["trough"].startswith("2024-01-03")
    assert deepest["recovery"].startswith("2024-01-05")
    open_ep = eps[1]
    assert open_ep["recovered"] is False and open_ep["recovery"] is None


def test_monthly_returns_leave_missing_months_blank() -> None:
    idx = pd.to_datetime(["2024-01-31", "2024-02-29", "2024-04-30"], utc=True)
    eq = pd.Series([100.0, 110.0, 121.0], index=idx)
    out = ba.monthly_returns(eq)
    row = out["rows"][0]
    assert row["year"] == 2024
    assert row["months"][0] == pytest.approx(0.0, abs=1e-9)
    assert row["months"][1] == pytest.approx(0.1, abs=1e-6)
    assert row["months"][2] is None  # March had no bars: blank, not zero
    # April is measured from its own first month-end, not from February's end.
    # Feb -> Apr is a two-month move, so the April cell stays blank.
    assert row["months"][3] is None
    assert out["period_total"] == pytest.approx(0.21, abs=1e-6)


def test_monthly_returns_contiguous_months_after_gap_are_measured() -> None:
    idx = pd.to_datetime(["2024-01-31", "2024-02-29", "2024-04-30", "2024-05-31"], utc=True)
    eq = pd.Series([100.0, 110.0, 121.0, 133.1], index=idx)
    out = ba.monthly_returns(eq)
    months = out["rows"][0]["months"]
    assert months[4] == pytest.approx(0.1, abs=1e-6)  # May vs April month-end


def test_rolling_metrics_gap_before_first_full_window_and_range_guard() -> None:
    eq = _equity(list(100 * np.cumprod(1 + np.random.default_rng(1).normal(0.001, 0.01, 80))))
    out = ba.rolling_metrics(eq, window=20)
    assert out["status"] == "ok"
    assert out["points"][0]["sharpe"] is None
    assert out["points"][-1]["sharpe"] is not None
    bad = ba.rolling_metrics(eq, window=3)
    assert bad["status"] == "invalid_window"


def test_benchmark_stats_against_itself_is_beta_one_alpha_zero() -> None:
    close = _frame(120, seed=9)["close"]
    eq = close / close.iloc[0] * 10_000
    stats = ba.benchmark_stats(eq, close, periods_per_year_=252)
    assert stats["status"] == "ok"
    assert stats["beta"] == pytest.approx(1.0, abs=1e-6)
    assert stats["alpha"] == pytest.approx(0.0, abs=1e-6)
    assert stats["tracking_error"] == pytest.approx(0.0, abs=1e-9)
    assert stats["aligned_bars"] == 120


def test_benchmark_missing_is_unavailable_not_zero() -> None:
    stats = ba.benchmark_stats(_equity([1, 2, 3]), None, periods_per_year_=252)
    assert stats["status"] == "unavailable"
    assert stats["beta"] is None and stats["alpha"] is None


def test_null_baseline_is_seeded_and_reports_percentile() -> None:
    rng = np.random.default_rng(5)
    returns = rng.normal(0.0005, 0.01, 400)
    # Perfect-foresight exposure (long exactly when the next bar rises): a
    # real timing edge that random cyclic shifts should almost never match.
    # Exposure over bar t earns returns[t], so the edge is holding exactly the
    # bars whose own return is positive.
    pos = (returns > 0).astype(float)
    sharpe = ba.exposure_sharpe(returns, pos, periods_per_year_=252)
    a = ba.null_baseline(returns, pos, strategy_sharpe=sharpe, periods_per_year_=252)
    b = ba.null_baseline(returns, pos, strategy_sharpe=sharpe, periods_per_year_=252)
    assert a["status"] == "ok"
    assert a["runs"] == 200 and a["seed"] == ba.NULL_BASELINE_SEED
    assert a["samples"] == 200
    assert a["random_sharpes"] == b["random_sharpes"]  # deterministic
    assert 0.0 <= a["percentile"] <= 100.0
    assert a["percentile"] > 90.0  # a timing edge beats random shifts


def test_null_baseline_without_exposure_is_insufficient() -> None:
    out = ba.null_baseline(np.zeros(100), np.zeros(100), strategy_sharpe=1.0,
                           periods_per_year_=252)
    assert out["status"] == "insufficient"
    assert out["percentile"] is None


def test_periods_per_year_crypto_vs_equity() -> None:
    assert ba.periods_per_year("1d", crypto=True) == 365.0
    assert ba.periods_per_year("1d", crypto=False) == 252.0


def test_exposure_sharpe_pairs_each_position_with_its_own_bar_return() -> None:
    # Only bar 3 is held and it earns +1 %: the exposure-weighted series is
    # zero everywhere except bar 3, so a shifted pairing would look different.
    returns = np.array([0.0, -0.02, 0.03, 0.01, -0.01, 0.02, 0.0, -0.03] * 5)
    pos = np.zeros_like(returns)
    pos[3] = 1.0
    weighted = pos * returns
    expected_mean = weighted.mean()
    expected_sd = weighted.std(ddof=1)
    expected = expected_mean / expected_sd * np.sqrt(252)
    assert ba.exposure_sharpe(returns, pos, periods_per_year_=252) == pytest.approx(expected)


def test_rolling_drawdown_is_measured_from_the_running_peak() -> None:
    # Equity peaks at 200 on bar 2 then falls to 150 and stays flat. A window
    # that starts after the peak must still report the -25 % underwater value.
    values = [100.0, 150.0, 200.0] + [150.0] * 60
    eq = _equity(values)
    out = ba.rolling_metrics(eq, window=5)
    last = out["points"][-1]
    assert last["drawdown"] == pytest.approx(150.0 / 200.0 - 1.0, abs=1e-6)


# ── purged k-fold with embargo ─────────────────────────────────────────────

def test_purged_splits_remove_purge_and_embargo_bars_and_count_them() -> None:
    splits = purged_kfold_splits(200, 4, purge_len=5, embargo_pct=0.02)
    assert len(splits) == 4
    emb = embargo_bars(200, 0.02)
    assert emb == 4
    mid = splits[1]
    assert mid.purged == 5
    assert mid.embargoed == 4
    assert not np.intersect1d(mid.train_idx, np.arange(mid.test_lo, mid.test_hi)).size
    assert not np.intersect1d(mid.train_idx, np.arange(mid.test_lo - 5, mid.test_lo)).size
    assert not np.intersect1d(mid.train_idx, np.arange(mid.test_hi, mid.test_hi + 4)).size
    assert_no_leakage(splits, n=200)


def test_leakage_tripwire_rejects_training_inside_purge() -> None:
    splits = purged_kfold_splits(200, 4, purge_len=5, embargo_pct=0.0)
    f = splits[1]
    contaminated = PurgedFold(
        fold=f.fold, test_lo=f.test_lo, test_hi=f.test_hi,
        train_idx=np.union1d(f.train_idx, [f.test_lo - 1]),
        purged=f.purged, embargoed=f.embargoed,
    )
    with pytest.raises(LeakageError):
        assert_no_leakage([contaminated], n=200)


def test_leakage_error_is_shared_with_the_framework() -> None:
    assert FrameworkLeakageError is LeakageError


def test_purged_kfold_walk_forward_reports_purged_and_embargoed_bars() -> None:
    wf = WalkForwardBacktest(
        _frame(300, seed=2), "sma_crossover", n_splits=4, scheme="purged_kfold",
        purge_len=10, embargo_pct=0.02, warmup=30,
    )
    res = wf.run()
    assert res.summary["scheme"] == "purged_kfold"
    assert res.summary["purge_bars"] == 10
    assert res.summary["purged_bars_total"] > 0
    assert res.summary["embargoed_bars_total"] > 0
    assert all(d["purged"] >= 0 for d in res.summary["folds_detail"])
    assert res.oos_equity_curve.iloc[0] == pytest.approx(10_000.0)


def test_walk_forward_accepts_a_callable_strategy() -> None:
    def always_long(window, state):  # any StrategyFn, not a registry name
        return 1

    wf = WalkForwardBacktest(_frame(260, seed=4), strategy_fn=always_long,
                             n_splits=3, warmup=30, strategy_name="custom_long")
    res = wf.run()
    assert res.summary["strategy"] == "custom_long"
    assert res.oos_positions is not None
    assert float(res.oos_positions.iloc[-1]) == 1.0


def test_unknown_registry_name_is_still_rejected() -> None:
    with pytest.raises(ValueError):
        WalkForwardBacktest(_frame(120), "no_such_strategy")


# ── spec -> StrategyFn adapter ─────────────────────────────────────────────

def _rsi_spec():
    from showme.strategies.spec import StrategySpec
    return StrategySpec(
        name="rsi-test",
        indicators=[{"alias": "rsi14", "id": "rsi", "params": {"period": 14}}],
        entry_rules=[{"kind": "crosses_below", "left": "rsi14", "right": "literal:35"}],
        exit_rules=[{"kind": "crosses_above", "left": "rsi14", "right": "literal:65"}],
        exit_logic="any",
    )


def test_spec_strategy_fn_drives_walk_forward() -> None:
    from showme.strategies.walkforward_spec import spec_strategy_fn

    df = _frame(320, seed=7)
    fn = spec_strategy_fn(_rsi_spec(), df)
    wf = WalkForwardBacktest(df, strategy_name="rsi-test", strategy_fn=fn,
                             n_splits=4, warmup=30)
    res = wf.run()
    assert res.summary["n_splits"] == 4
    assert res.oos_equity_curve.iloc[0] == pytest.approx(10_000.0)


# ── BTFW: real by default ──────────────────────────────────────────────────

class _FakeYF:
    def __init__(self, frame: pd.DataFrame, fail_symbols: tuple[str, ...] = ()) -> None:
        self.frame = frame
        self.fail_symbols = fail_symbols
        self.requests: list[str] = []

    async def fetch(self, req):  # noqa: ANN001
        sym = req.instrument.symbol if req.instrument is not None else ""
        self.requests.append(sym)
        if sym in self.fail_symbols:
            raise RuntimeError("benchmark offline")
        return self.frame


def _btfw(deps_yf, **params):
    inst = Instrument(symbol="TEST", asset_class=AssetClass.EQUITY)
    fn = BTFWFunction(FunctionDeps(yfinance=deps_yf))
    return asyncio.run(fn.execute(instrument=inst, **params))


def test_btfw_runs_for_real_without_any_live_flag() -> None:
    res = _btfw(_FakeYF(_frame(420, seed=11)), strategy_id="sma_crossover")
    assert res.data["status"] == "ok"
    assert res.data["metrics"]["sample_sufficient"] is True
    assert res.data["null_baseline"]["runs"] == 200
    assert res.data["drawdown_curve"]
    assert isinstance(res.data["drawdown_episodes"], list)
    assert res.data["provenance"]["as_of"]


def test_btfw_explicit_live_false_keeps_the_placeholder_shape() -> None:
    res = _btfw(_FakeYF(_frame(200)), live=False, strategy="sma_crossover")
    assert res.data["status"] == "placeholder"


def test_btfw_benchmark_failure_is_a_named_gap_not_zero() -> None:
    frame = _frame(420, seed=11)
    res = _btfw(_FakeYF(frame, fail_symbols=("SPY",)), strategy_id="sma_crossover")
    bench = res.data["benchmark"]
    assert bench["status"] == "unavailable"
    assert bench["beta"] is None and bench["alpha"] is None
    assert "SPY" in bench["reason"]


def test_btfw_rejects_unknown_scheme_with_input_error() -> None:
    res = _btfw(_FakeYF(_frame(200)), scheme="kfold_magic")
    assert res.data["status"] == "input_error"


def test_btfw_purged_scheme_runs() -> None:
    res = _btfw(_FakeYF(_frame(420, seed=12)), strategy_id="sma_crossover",
                scheme="purged_kfold", purge_bars=8, embargo_pct=0.02)
    assert res.data["status"] == "ok"
    assert res.data["summary"]["scheme"] == "purged_kfold"
    assert res.data["summary"]["purged_bars_total"] > 0


# ── real-bars loader never fabricates ──────────────────────────────────────

def test_loader_returns_named_no_data_when_provider_is_empty(monkeypatch) -> None:
    from showme.server_routes import bars as bars_route
    from showme.strategies import bars_loader

    async def _empty(*args, **kwargs):
        return []

    monkeypatch.setattr(bars_route, "fetch_yahoo_bars", _empty)
    out = asyncio.run(bars_loader.load_ohlcv("AAPL", "1d", 200))
    assert out.ok is False
    assert out.df is None
    assert "yahoo" in out.reason


def test_loader_builds_utc_frame_from_provider_rows(monkeypatch) -> None:
    from showme.server_routes import bars as bars_route
    from showme.strategies import bars_loader

    rows = [{"t": 1_700_000_000_000 + i * 86_400_000, "o": 1.0 + i, "h": 2.0 + i,
             "l": 0.5 + i, "c": 1.5 + i, "v": 10.0} for i in range(80)]

    async def _rows(*args, **kwargs):
        return rows

    monkeypatch.setattr(bars_route, "fetch_yahoo_bars", _rows)
    out = asyncio.run(bars_loader.load_ohlcv("AAPL", "1d", 200))
    assert out.ok
    assert str(out.df.index.tz) == "UTC"
    assert list(out.df.columns) == ["open", "high", "low", "close", "volume"]
    assert len(out.df) == 80


# ── route ──────────────────────────────────────────────────────────────────

@pytest.fixture
def route_client(monkeypatch, tmp_path: Path):
    from fastapi.testclient import TestClient

    from showme.server import build_app

    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", "test-token")
    app = build_app(engine_root=None)
    return TestClient(app, headers={"X-ShowMe-Token": "test-token"})


_ROUTE_SPEC = {
    "name": "rsi-route",
    "indicators": [{"alias": "rsi14", "id": "rsi", "params": {"period": 14}}],
    "entry_rules": [{"kind": "crosses_below", "left": "rsi14", "right": "literal:35"}],
    "exit_rules": [{"kind": "crosses_above", "left": "rsi14", "right": "literal:65"}],
    "exit_logic": "any",
}


def _patch_loader(monkeypatch, *, ok: bool) -> None:
    from showme.strategies import bars_loader

    async def _fake(symbol, interval, limit=500):
        if not ok:
            return bars_loader.OhlcvLoad(None, symbol, interval, "yahoo",
                                         "2026-01-01T00:00:00+00:00",
                                         "yahoo fetch failed: offline (test)")
        frame = _frame(260, seed=21)
        return bars_loader.OhlcvLoad(frame, symbol, interval, "yahoo",
                                     "2026-01-01T00:00:00+00:00", None)

    monkeypatch.setattr(bars_loader, "load_ohlcv", _fake)


def test_backtest_route_returns_real_report(route_client, monkeypatch) -> None:
    _patch_loader(monkeypatch, ok=True)
    sid = route_client.post("/api/strategies", json=_ROUTE_SPEC).json()["id"]
    r = route_client.post(f"/api/strategies/{sid}/backtest?symbol=AAPL&interval=1d&limit=260")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["status"] == "ok"
    assert body["source"] == "yahoo"
    assert body["equity_curve"]
    assert body["metrics"]["observations"] > 0
    assert "null_baseline" in body and "monthly_returns" in body
    assert body["benchmark"]["status"] in ("unavailable", "ok", "insufficient")
    assert body["assumptions"]["fee_bps_per_side"] == 8.0


def test_backtest_route_no_data_is_explicit(route_client, monkeypatch) -> None:
    _patch_loader(monkeypatch, ok=False)
    sid = route_client.post("/api/strategies", json=_ROUTE_SPEC).json()["id"]
    r = route_client.post(f"/api/strategies/{sid}/backtest?symbol=AAPL&interval=1d")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["status"] == "no_data"
    assert body["metrics"] is None
    assert body["trades"] == []
    assert "offline" in body["reason"]


def test_backtest_route_unknown_strategy_is_404(route_client) -> None:
    r = route_client.post("/api/strategies/no-such-id/backtest?symbol=AAPL")
    assert r.status_code == 404
