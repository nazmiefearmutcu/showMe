"""Unit tests for the quant lab primitives: labels, factor expressions, rotation, CFA, book walk, AS quotes."""
from __future__ import annotations

import math
import random

import numpy as np
import pandas as pd
import pytest

from showme.engine.quantlab import cfa, factor_expr, labels, microstructure, topk


# ---- labels -----------------------------------------------------------------

def test_fixed_horizon_labels_sign_and_gap_at_tail():
    close = [100, 101, 99, 105, 104, 103]
    res = labels.fixed_horizon_labels(close, horizon=2, threshold=0.0)
    assert res.labels[0] == -1  # 100 -> 99 over two bars
    assert res.labels[-1] is None and res.labels[-2] is None
    assert res.purge_bars == 2 and res.horizon == 2


def test_fixed_horizon_exact_signs():
    close = [100.0, 110.0, 90.0, 90.0]
    res = labels.fixed_horizon_labels(close, horizon=1)
    assert res.labels == [1, -1, 0, None]


def test_triple_barrier_hits_profit_on_strong_rally():
    rng = random.Random(1)
    base = [100.0]
    for _ in range(60):
        base.append(base[-1] * math.exp(rng.gauss(0, 0.01)))
    # force a large rally after bar 40 so the profit barrier is touched inside the horizon
    for i in range(41, 61):
        base[i] = base[i] * (1.5 if i > 40 else 1.0)
    res = labels.triple_barrier_labels(base, horizon=5, profit_mult=1.0, stop_mult=1.0, vol_window=10)
    assert res.labels[40] == 1
    assert res.purge_bars == 5


def test_triple_barrier_warnings_and_gaps_without_volatility_window():
    res = labels.triple_barrier_labels([100.0] * 30, horizon=3, vol_window=5)
    # zero volatility means no defined barrier: labels stay null, never zero
    assert all(v is None for v in res.labels)
    assert res.class_counts == {}


def test_trend_scanning_detects_monotone_uptrend():
    close = [100 * math.exp(0.01 * i) for i in range(60)]
    res = labels.trend_scanning_labels(close, window_min=5, window_max=10, t_threshold=2.0)
    assert res.labels[0] == 1
    assert res.purge_bars == 10


def test_class_balance_warning_when_minority_under_ten_percent():
    close = [100.0 * (1.001 ** i) for i in range(50)]
    close[-1] = 90.0
    res = labels.fixed_horizon_labels(close, horizon=1, threshold=0.0)
    assert res.class_counts.get("1", 0) > 0
    assert any("smallest class" in w or "one label class" in w for w in res.warnings)


def test_invalid_label_parameters_raise():
    with pytest.raises(labels.LabelError):
        labels.fixed_horizon_labels([1.0, 2.0, 3.0], horizon=0)
    with pytest.raises(labels.LabelError):
        labels.triple_barrier_labels([1.0, -2.0, 3.0], horizon=2)
    with pytest.raises(labels.LabelError):
        labels.trend_scanning_labels([1.0, 2.0, 3.0, 4.0], window_min=2, window_max=5)


def test_purged_train_mask_removes_overlapping_tail():
    mask = labels.purged_train_mask(n=100, train_end=60, purge_bars=5)
    assert mask[:55].all()
    assert not mask[55:].any()


# ---- factor expressions -----------------------------------------------------

def _panel(n: int = 40, seed: int = 3):
    rng = np.random.default_rng(seed)
    idx = pd.date_range("2024-01-01", periods=n, freq="D")
    cols = ["AAA", "BBB", "CCC", "DDD", "EEE"]
    close = pd.DataFrame(100 * np.exp(np.cumsum(rng.normal(0, 0.01, (n, 5)), axis=0)), index=idx, columns=cols)
    return {
        "close": close,
        "open": close * 0.999,
        "high": close * 1.01,
        "low": close * 0.99,
        "volume": pd.DataFrame(rng.integers(1_000, 5_000, (n, 5)).astype(float), index=idx, columns=cols),
    }


def test_factor_matches_pandas_rolling_mean_ratio():
    panel = _panel()
    out = factor_expr.evaluate("ts_mean(close, 5) / close", panel)
    expected = panel["close"].rolling(5, min_periods=5).mean() / panel["close"]
    pd.testing.assert_frame_equal(out, expected)


def test_factor_rank_is_cross_sectional_percentile():
    panel = _panel()
    out = factor_expr.evaluate("rank(close)", panel)
    last = out.iloc[-1].sort_values()
    assert last.iloc[0] == pytest.approx(0.2)
    assert last.iloc[-1] == pytest.approx(1.0)


def test_factor_aliases_and_delay():
    panel = _panel()
    a = factor_expr.evaluate("Ref(close, 3)", panel)
    b = factor_expr.evaluate("delay(close, 3)", panel)
    pd.testing.assert_frame_equal(a, b)


@pytest.mark.parametrize(
    "expr",
    [
        "__import__('os').system('echo hi')",
        "close.__class__",
        "close[0]",
        "(lambda: close)()",
        "open('x')",
        "unknown_field * 2",
        "ts_mean(close, 0)",
        "ts_mean(close, 2.5)",
        "close ** 2",
        "close and close",
        "'text'",
        "rank(close, close)",
    ],
)
def test_factor_rejects_non_whitelisted_syntax(expr):
    with pytest.raises(factor_expr.FactorExprError):
        factor_expr.evaluate(expr, _panel())


def test_factor_division_by_zero_becomes_gap():
    panel = _panel()
    panel["volume"] = panel["volume"] * 0.0
    out = factor_expr.evaluate("close / volume", panel)
    assert out.isna().all().all()


def test_processors_zscore_and_winsorize_apply_in_order():
    panel = _panel()
    raw = factor_expr.evaluate("close / delay(close, 1) - 1", panel)
    out = factor_expr.apply_processors(raw, ["winsorize", "zscore"])
    row = out.iloc[-1].dropna()
    assert abs(row.mean()) < 1e-9
    with pytest.raises(factor_expr.FactorExprError):
        factor_expr.apply_processors(raw, ["unknown"])


def test_describe_frame_reports_missing_not_zero():
    df = pd.DataFrame({"a": [1.0, None], "b": [3.0, 5.0]})
    stats = factor_expr.describe_frame(df)
    assert stats["missing"] == 1 and stats["count"] == 3
    empty = factor_expr.describe_frame(pd.DataFrame({"a": [None]}))
    assert empty["mean"] is None


def test_cross_sectional_ic_perfect_rank_agreement():
    idx = pd.date_range("2024-01-01", periods=8, freq="D")
    cols = list("ABCDEFG")
    scores = pd.DataFrame([list(range(7))] * 8, index=idx, columns=cols, dtype=float)
    fwd = scores * 0.01 + 0.0
    res = factor_expr.cross_sectional_ic(scores, fwd, min_names=5)
    assert res["mean_ic"] == pytest.approx(1.0)
    assert res["dates"] == 8


# ---- TopK-Dropout -----------------------------------------------------------

def test_topk_holds_top_names_and_rebalances_with_dropout():
    idx = pd.date_range("2024-01-01", periods=12, freq="D")
    cols = ["A", "B", "C", "D"]
    prices = pd.DataFrame(100.0, index=idx, columns=cols)
    scores = pd.DataFrame(0.0, index=idx, columns=cols)
    scores["A"] = 4.0
    scores["B"] = 3.0
    scores["C"] = 2.0
    scores["D"] = 1.0
    res = topk.topk_dropout(scores, prices, k=2, n_drop=1, rebalance_every=4, cost_bps=0)
    assert res.holdings[0]["holdings"] == ["A", "B"]
    # flat prices: equity stays at 1.0 and turnover is measured
    assert all(v == pytest.approx(1.0) for v in res.equity if v is not None)


def test_topk_missing_prices_are_counted_not_zero_returns():
    idx = pd.date_range("2024-01-01", periods=6, freq="D")
    prices = pd.DataFrame({"A": [100, 110, 110, 110, 110, 110], "B": [np.nan] * 6, "C": [100.0] * 6}, index=idx)
    scores = pd.DataFrame({"A": [3.0] * 6, "B": [2.0] * 6, "C": [1.0] * 6}, index=idx)
    res = topk.topk_dropout(scores, prices, k=2, n_drop=0, rebalance_every=3, cost_bps=0)
    assert res.missing_name_periods >= 1
    summary = topk.summarise_rotation(res)
    assert summary["missing_name_periods"] == res.missing_name_periods


def test_topk_invalid_parameters():
    idx = pd.date_range("2024-01-01", periods=3, freq="D")
    df = pd.DataFrame(1.0, index=idx, columns=["A", "B"])
    with pytest.raises(topk.TopKError):
        topk.topk_dropout(df, df, k=0)
    with pytest.raises(topk.TopKError):
        topk.topk_dropout(df, df, k=2, n_drop=3)


# ---- CFA --------------------------------------------------------------------

def test_t_two_sided_p_matches_known_values():
    # t = 0 gives p = 1; large |t| gives tiny p; t=2.262, dof=9 gives p ~ 0.05
    assert cfa.t_two_sided_p(0.0, 10) == pytest.approx(1.0, abs=1e-9)
    assert cfa.t_two_sided_p(2.262157, 9) == pytest.approx(0.05, abs=1e-4)
    assert cfa.t_two_sided_p(50.0, 30) < 1e-20


def test_linear_trend_slope_and_significance():
    y = [2.0 * i + 1.0 for i in range(30)]
    res = cfa.linear_trend(y)
    assert res["slope"] == pytest.approx(2.0)
    assert res["p_value"] == pytest.approx(0.0, abs=1e-12)
    assert res["r_squared"] == pytest.approx(1.0)


def test_linear_trend_flat_series_is_not_significant():
    rng = np.random.default_rng(0)
    y = rng.normal(0, 1, 200)
    res = cfa.linear_trend(y)
    assert res["p_value"] is not None and res["p_value"] > 0.01


def test_quadratic_trend_detects_curvature():
    t = np.arange(40, dtype=float)
    noise = np.random.default_rng(2).normal(0, 0.5, 40)
    y = 0.5 * t * t - 3 * t + 2 + noise
    res = cfa.quadratic_trend(y)
    assert res["quadratic_coef"] > 0
    assert res["p_value"] < 1e-6


def test_bootstrap_interval_is_deterministic_and_brackets_estimate():
    x = np.linspace(-1, 1, 101)
    a = cfa.bootstrap_interval(x, n_boot=500, seed=11)
    b = cfa.bootstrap_interval(x, n_boot=500, seed=11)
    assert a == b
    assert a["lower"] <= a["estimate"] <= a["upper"]


def test_permutation_and_t_test_agree_on_obvious_mean():
    x = [0.5] * 20 + [0.6] * 20
    t = cfa.one_sample_t_test([v + 0.0 for v in x], mu0=0.0)
    assert t["p_value"] < 1e-6
    perm = cfa.permutation_mean_test(x, n_perm=500, seed=5)
    assert perm["p_value"] < 0.01


def test_required_sample_size_closed_form():
    # z(0.975) ~ 1.95996; sigma=1, margin=0.1 -> (1.95996/0.1)^2 = 384.15 -> 385
    res = cfa.required_sample_size(sigma=1.0, margin=0.1, confidence=0.95)
    assert res["n"] == 385


def test_cfa_refuses_too_few_observations():
    with pytest.raises(cfa.CFAError):
        cfa.linear_trend([1.0, 2.0])
    with pytest.raises(cfa.CFAError):
        cfa.required_sample_size(sigma=0.0, margin=0.1)


# ---- order book walk and quotes --------------------------------------------

ASKS = [(101.0, 2.0), (102.0, 3.0), (105.0, 10.0)]
BIDS = [(99.0, 1.5), (98.0, 4.0)]


def test_walk_book_buy_average_fill_and_slippage():
    res = microstructure.walk_book(ASKS, BIDS, "buy", 4.0)
    # 2 @ 101 + 2 @ 102 = 406 / 4 = 101.5 ; best 101
    assert res["avg_fill"] == pytest.approx(101.5)
    assert res["slippage_bps"] == pytest.approx((101.5 - 101.0) / 101.0 * 10_000)
    assert res["levels_used"] == 2
    assert res["status"] == "full"


def test_walk_book_sell_uses_bids_descending():
    res = microstructure.walk_book(ASKS, BIDS, "sell", 2.0)
    # 1.5 @ 99 + 0.5 @ 98 = 197.5 / 2 = 98.75 ; a worse sell fill is positive slippage
    assert res["avg_fill"] == pytest.approx(98.75)
    assert res["slippage_bps"] == pytest.approx((99.0 - 98.75) / 99.0 * 10_000)


def test_walk_book_reports_depth_exceeded_without_extrapolating():
    res = microstructure.walk_book(ASKS, BIDS, "buy", 100.0)
    assert res["status"] == "exceeds_displayed_depth"
    assert res["filled"] == pytest.approx(15.0)
    assert res["unfilled"] == pytest.approx(85.0)


def test_walk_book_empty_side_is_no_depth_not_zero():
    res = microstructure.walk_book([], BIDS, "buy", 1.0)
    assert res["status"] == "no_depth"
    assert res["avg_fill"] is None and res["slippage_bps"] is None


def test_walk_book_invalid_inputs():
    with pytest.raises(microstructure.BookError):
        microstructure.walk_book(ASKS, BIDS, "hold", 1.0)
    with pytest.raises(microstructure.BookError):
        microstructure.walk_book(ASKS, BIDS, "buy", 0.0)


def test_avellaneda_stoikov_inventory_skews_reservation_price():
    flat = microstructure.avellaneda_stoikov(mid=100, inventory=0, gamma=0.1, sigma=0.02, time_left=1.0, k=1.5)
    long = microstructure.avellaneda_stoikov(mid=100, inventory=5, gamma=0.1, sigma=0.02, time_left=1.0, k=1.5)
    assert flat["reservation_price"] == pytest.approx(100.0)
    assert long["reservation_price"] < flat["reservation_price"]
    assert long["bid"] < long["ask"]
    assert flat["spread"] == pytest.approx(long["spread"])
    assert flat["k_is_assumption"] is True


def test_avellaneda_stoikov_rejects_bad_inputs():
    with pytest.raises(microstructure.BookError):
        microstructure.avellaneda_stoikov(mid=100, inventory=0, gamma=0.0, sigma=0.1, time_left=1.0)
    with pytest.raises(microstructure.BookError):
        microstructure.avellaneda_stoikov(mid=0, inventory=0, gamma=0.1, sigma=0.1, time_left=1.0)


# ---- review fixes -------------------------------------------------------------


def test_trend_scanning_tail_labels_are_null_not_truncated_windows():
    # The last window_max bars cannot see a full window, so they carry no label
    # (a truncated window would follow a different rule than the purge length).
    close = [100 * math.exp(0.01 * i) for i in range(40)]
    res = labels.trend_scanning_labels(close, window_min=5, window_max=10, t_threshold=2.0)
    assert all(v is None for v in res.labels[-10:])
    assert res.labels[0] == 1


def test_topk_average_turnover_excludes_initial_build_and_drawdown_starts_at_one():
    idx = pd.date_range("2024-01-01", periods=4, freq="D")
    # first period loses 10%; the drawdown must count from starting capital 1.0
    prices = pd.DataFrame({"A": [100.0, 90.0, 90.0, 90.0], "B": [100.0, 90.0, 90.0, 90.0]}, index=idx)
    scores = pd.DataFrame({"A": [2.0] * 4, "B": [1.0] * 4}, index=idx)
    res = topk.topk_dropout(scores, prices, k=2, n_drop=0, rebalance_every=1, cost_bps=0)
    summary = topk.summarise_rotation(res)
    assert res.turnover[0] == pytest.approx(1.0)  # the initial build is still recorded
    assert summary["avg_turnover"] == pytest.approx(0.0)  # but not counted as a rebalance
    assert summary["max_drawdown"] == pytest.approx(-0.1)


# ---- quant01: mean-reversion, Bollinger and label-to-signal ----------------

def _calm_then_dip_then_recover() -> list[float]:
    """Flat near 100, a sharp dip at index 20, then back to 100 from index 21 on."""
    close = [100.0 + (0.1 if i % 2 else 0.0) for i in range(30)]
    close[20] = 90.0
    return close


def test_mean_reversion_label_marks_dip_that_reverts():
    close = _calm_then_dip_then_recover()
    res = labels.mean_reversion_labels(close, window=5, k_sigma=1.0)
    assert res.method == "mean_reversion"
    assert res.horizon == 5 and res.purge_bars == 5
    assert res.labels[20] == 1  # stretched low, reverted to the mean within 5 bars
    # the tail cannot see its full reversion span: null, never zero
    assert res.labels[-1] is None and res.labels[-5] is None


def test_mean_reversion_label_zero_when_not_stretched():
    close = [100.0 + (0.1 if i % 2 else 0.0) for i in range(30)]
    res = labels.mean_reversion_labels(close, window=5, k_sigma=2.0)
    observed = [v for v in res.labels if v is not None]
    assert observed and all(v == 0 for v in observed)


def test_mean_reversion_rejects_bad_parameters():
    with pytest.raises(labels.LabelError):
        labels.mean_reversion_labels([100.0, 101.0, 99.0], window=1)
    with pytest.raises(labels.LabelError):
        labels.mean_reversion_labels([100.0, 101.0, 99.0], window=3, k_sigma=0.0)


def test_bollinger_label_flags_spike_above_upper_band():
    close = [100.0 + (0.1 if i % 2 else 0.0) for i in range(40)]
    close[25] = 150.0  # far above the trailing band
    res = labels.bollinger_labels(close, window=10, k_sigma=2.0)
    assert res.method == "bollinger"
    assert res.labels[25] == 1
    assert res.labels[:9] == [None] * 9  # no full window before bar window-1
    assert res.horizon == 10


def test_bollinger_label_minority_class_warning_fires_on_rare_spikes():
    close = [100.0 + (0.1 if i % 2 else 0.0) for i in range(60)]
    close[30] = 150.0
    res = labels.bollinger_labels(close, window=10, k_sigma=2.0)
    assert any("under 10" in w or "smallest class" in w for w in res.warnings)


def test_label_to_signal_maps_entry_and_exit_events():
    sig = labels.label_to_signal([1, 0, -1, None, 1], entry_label=1, exit_label=0)
    assert sig == [1, -1, 0, None, 1]


def test_label_to_signal_rejects_equal_entry_and_exit():
    with pytest.raises(labels.LabelError):
        labels.label_to_signal([1, 0], entry_label=1, exit_label=1)


def test_balance_warning_flags_a_class_that_never_occurs():
    # Mean reversion with only up-reversions and no down-stretch: class -1 is 0% and must be named.
    from showme.engine.quantlab import labels as lab

    summary = lab._summarise("mean_reversion", [1] * 9 + [0] * 91, 5)
    assert any("class -1" in w and "under 10" in w for w in summary.warnings), summary.warnings
    balanced = lab._summarise("mean_reversion", [1] * 40 + [0] * 40 + [-1] * 40, 5)
    assert balanced.warnings == []


# --- Data validation and bootstrap statistic choice -------------------------

def test_data_validation_counts_missing_infinite_and_dates():
    from showme.engine.quantlab import cfa as cfa_mod

    values = [1.0, None, float("nan"), float("inf"), 2.0, 3.0]
    dates = ["2026-01-01", "2026-01-02", "2026-01-02", "2026-01-03", "2026-01-05", "2026-01-04"]
    res = cfa_mod.data_validation(values, dates=dates, min_n=10)
    assert res["n_total"] == 6
    assert res["n_missing"] == 2
    assert res["n_non_finite"] == 1
    assert res["n_finite"] == 3
    assert res["n_duplicate_dates"] == 1
    assert res["dates_sorted"] is False
    assert res["short_sample"] is True
    assert res["passed"] is False
    joined = " ".join(res["warnings"])
    assert "missing" in joined and "duplicate" in joined and "ascending" in joined and "Only 3" in joined


def test_data_validation_passes_a_clean_long_series():
    from showme.engine.quantlab import cfa as cfa_mod

    values = [float(i) for i in range(40)]
    dates = [f"2026-01-{i + 1:02d}" if i < 31 else f"2026-02-{i - 30:02d}" for i in range(40)]
    res = cfa_mod.data_validation(values, dates=dates, min_n=30)
    assert res["n_missing"] == 0 and res["n_non_finite"] == 0
    assert res["n_duplicate_dates"] == 0
    assert res["dates_sorted"] is True
    assert res["short_sample"] is False
    assert res["passed"] is True
    assert res["warnings"] == []


def test_data_validation_rejects_mismatched_dates():
    from showme.engine.quantlab import cfa as cfa_mod

    with pytest.raises(cfa_mod.CFAError):
        cfa_mod.data_validation([1.0, 2.0, 3.0], dates=["2026-01-01"], min_n=3)


def test_bootstrap_statistic_choice_mean_or_median_and_refuses_others():
    from showme.engine.quantlab import cfa as cfa_mod

    rng = np.random.default_rng(5)
    x = list(rng.standard_t(df=3, size=300))
    mean_res = cfa_mod.bootstrap_interval(x, stat=cfa_mod.statistic_fn("mean"), n_boot=400)
    median_res = cfa_mod.bootstrap_interval(x, stat=cfa_mod.statistic_fn("median"), n_boot=400)
    assert mean_res["estimate"] == pytest.approx(float(np.mean(x)))
    assert median_res["estimate"] == pytest.approx(float(np.median(x)))
    assert median_res["lower"] <= median_res["estimate"] <= median_res["upper"]
    assert cfa_mod.statistic_fn(None)(np.array([1.0, 2.0, 9.0])) == pytest.approx(4.0)
    with pytest.raises(cfa_mod.CFAError):
        cfa_mod.statistic_fn("mode")


def test_qlab_routes_data_validation_and_bootstrap_statistic():
    import asyncio
    from datetime import datetime, timezone

    import pandas as pd

    from showme.engine.core.base_function import FunctionRegistry
    from showme.engine.functions.quant import qlab

    idx = pd.bdate_range(end=datetime(2026, 10, 30, tzinfo=timezone.utc).date(), periods=120)
    close = pd.Series(100.0 + np.cumsum(np.full(120, 0.1)), index=idx)
    close.iloc[5] = np.nan

    async def _ohlcv(symbol, days, interval):
        return pd.DataFrame({"close": close.to_numpy()}, index=idx)

    qlab.RUNTIME.ohlcv = _ohlcv
    try:
        cls = FunctionRegistry.get("QLAB")
        validation = asyncio.run(cls().execute(mode="cfa", symbol="AAA", analysis="data_validation", min_n=30)).data
        assert validation["status"] == "ok"
        assert validation["result"]["n_missing"] == 1
        assert any("missing" in w for w in validation["result"]["warnings"])
        median = asyncio.run(cls().execute(mode="cfa", symbol="AAA", analysis="bootstrap", statistic="median")).data
        assert median["result"]["statistic"] == "median"
        legacy = asyncio.run(cls().execute(mode="cfa", symbol="AAA", analysis="bootstrap_mean")).data
        assert legacy["result"]["statistic"] == "mean"
        bad = asyncio.run(cls().execute(mode="cfa", symbol="AAA", analysis="bootstrap", statistic="mode")).data
        assert bad["status"] == "invalid_input"
    finally:
        qlab.RUNTIME.ohlcv = None
