"""EVALRPT delegation: the report bundles the shared quantile, drawdown and holdout items.

The report must not re-implement a shared number. These tests pin each section to the
shared helper it delegates to, and pin the one canonical bucket rule that quantile and
risk both use. Pure math on synthetic test panels; no provider or network calls.
"""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from showme.engine.services import backtest_analytics, eval_report as er, factor_lab


def _panel(dates: int = 40, names: int = 10, seed: int = 21):
    rng = np.random.default_rng(seed)
    idx = pd.date_range("2025-01-01", periods=dates, freq="D")
    cols = [f"S{i}" for i in range(names)]
    fwd = pd.DataFrame(rng.normal(0.0, 0.02, (dates, names)), index=idx, columns=cols)
    scores = fwd * 0.6 + pd.DataFrame(rng.normal(0.0, 0.02, (dates, names)), index=idx, columns=cols)
    close = (1.0 + fwd).cumprod()
    return scores, fwd, close


# ---------- the canonical bucket rule ----------

def test_assign_buckets_ranks_ties_by_position_not_by_average():
    # Ties at the bottom: rank "first" gives 1,2,3 (buckets 0,1,2); an average rank would
    # give 2,2,2 and put all three in bucket 1. The shared rule is the "first" one.
    scores = pd.Series([1.0, 1.0, 1.0, 2.0, 3.0], index=list("ABCDE"))
    buckets = factor_lab.assign_buckets(scores, 5)
    assert buckets.tolist() == [0, 1, 2, 3, 4]
    assert buckets.index.tolist() == list("ABCDE")


def test_assign_buckets_drops_missing_scores_without_zero_filling():
    scores = pd.Series([np.nan, 3.0, 1.0, 2.0], index=list("ABCD"))
    buckets = factor_lab.assign_buckets(scores, 3)
    assert "A" not in buckets.index
    assert sorted(buckets.index) == ["B", "C", "D"]


def test_risk_top_bucket_is_the_quantile_top_bucket():
    scores, fwd, close = _panel()
    for dt in scores.index[:10]:
        from_risk = er._bucket_of(scores.loc[dt], 5)
        shared = factor_lab.assign_buckets(scores.loc[dt].dropna(), 5) + 1
        assert from_risk.equals(shared)


# ---------- quantile section delegates to factor_lab.quantile_returns ----------

def test_quantile_section_numbers_equal_the_shared_quantile_item():
    scores, fwd, _close = _panel()
    section = er.quantile_section(scores, fwd, q=5)
    shared = factor_lab.quantile_returns(scores, fwd, buckets=5, min_names=5)
    assert section["status"] == "ok"
    for row, shared_row in zip(section["series"], shared["bucket_rows"]):
        assert row["value"] == pytest.approx(shared_row["mean_return"])
        assert row["n"] == shared_row["periods"]
    spread = next(m for m in section["metrics"] if m["name"] == "quantile_spread")
    assert spread["value"] == pytest.approx(shared["spread"]["mean"])
    assert spread["n"] == shared["spread"]["n"]
    mono = next(m for m in section["metrics"] if m["name"] == "monotonicity")
    assert mono["value"] == pytest.approx(shared["monotonicity"])


def test_quantile_section_skips_with_the_shared_count_when_thin():
    scores, fwd, _close = _panel(dates=3)
    section = er.quantile_section(scores, fwd, q=5)
    assert section["status"] == "skipped"
    assert "got 3" in section["reason"]


# ---------- risk section delegates the drawdown to backtest_analytics.drawdown_series ----------

def test_risk_max_drawdown_equals_the_shared_drawdown_helper():
    scores, _fwd, close = _panel(dates=80, names=12, seed=7)
    section = er.risk_section(scores, close, q=5, cost_bps=5)
    assert section["status"] == "ok"
    equity = [1.0] + [point["equity"] for point in section["series"]]
    shared = backtest_analytics.drawdown_series(pd.Series(equity))
    max_dd = next(m for m in section["metrics"] if m["name"] == "max_drawdown")
    assert max_dd["value"] == pytest.approx(float(shared.min()), abs=1e-5)
    drawdown_points = [point["drawdown"] for point in section["series"]]
    assert drawdown_points == pytest.approx(shared.iloc[1:].tolist(), abs=1e-5)


# ---------- oos section delegates to factor_lab.holdout_ic_split ----------

def test_oos_section_equals_the_shared_holdout_split():
    scores, fwd, _close = _panel(dates=60)
    ic = er.per_date_ic(scores, fwd)
    section = er.oos_section(ic, oos_fraction=0.25)
    split = factor_lab.holdout_ic_split(ic, 0.25, min_each=er.MIN_DATES)
    assert split is not None
    by_name = {m["name"]: m for m in section["metrics"]}
    assert by_name["in_sample_mean_ic"]["value"] == pytest.approx(split["in_sample"]["mean"])
    assert by_name["holdout_mean_ic"]["value"] == pytest.approx(split["holdout"]["mean"])
    assert by_name["holdout_mean_ic"]["n"] == split["holdout"]["n"]
    assert section["split_date"] == str(split["split_date"].date())


def test_holdout_ic_split_is_none_when_a_side_is_thin():
    ic = pd.Series(np.linspace(-0.1, 0.1, 12), index=pd.date_range("2025-01-01", periods=12))
    # 12 dates at 50% holdout: 6 and 6. A minimum of 7 on each side is not met.
    assert factor_lab.holdout_ic_split(ic, 0.5, min_each=7) is None
    assert factor_lab.holdout_ic_split(ic, 0.5, min_each=6) is not None
    # 25% holdout leaves 3 holdout dates, which is below a minimum of 5.
    assert factor_lab.holdout_ic_split(ic, 0.25, min_each=5) is None


def test_oos_skip_reports_the_real_in_sample_and_holdout_counts():
    ic = pd.Series(np.linspace(-0.1, 0.1, 8), index=pd.date_range("2025-01-01", periods=8))
    section = er.oos_section(ic, oos_fraction=0.3)
    assert section["status"] == "skipped"
    assert "got 6 in-sample and 2 holdout dates" in section["reason"]


# ---------- review fixes: sample sizes and horizon labels ----------

def test_monotonicity_n_counts_buckets_not_dates():
    scores, fwd, _close = _panel(dates=30, names=20, seed=3)
    section = er.quantile_section(scores, fwd, q=5)
    mono = next(m for m in section["metrics"] if m["name"] == "monotonicity")
    # Spearman is taken over the five bucket means, so n is the bucket count, not the date count.
    assert mono["n"] == 5


def test_risk_var_label_states_the_bar_interval():
    scores, _fwd, close = _panel(dates=80, names=12, seed=7)
    daily = er.risk_section(scores, close, q=5, cost_bps=0)
    labels = {m["name"]: m["label"] for m in daily["metrics"]}
    assert labels["var95"].startswith("1-day VaR")
    hourly = er.risk_section(scores, close, q=5, cost_bps=0, interval="1h")
    labels = {m["name"]: m["label"] for m in hourly["metrics"]}
    assert labels["var95"].startswith("1-bar (1h) VaR")
    assert labels["cvar95"].startswith("1-bar (1h) CVaR")
    # The figures themselves do not depend on the label.
    assert {m["name"]: m["value"] for m in hourly["metrics"]} == {m["name"]: m["value"] for m in daily["metrics"]}


def test_build_sections_passes_the_interval_to_risk():
    scores, fwd, close = _panel(dates=80, names=12, seed=7)
    sections = er.build_sections(scores, close, fwd, quantiles=5, cost_bps=0, oos_fraction=0.3, interval="4h")
    risk = next(s for s in sections if s["id"] == "risk")
    assert any(m["label"].startswith("1-bar (4h) VaR") for m in risk["metrics"])


# ---------- oos is labelled as a different measure from the walk-forward strategy OOS ----------

def test_oos_section_states_it_is_a_rank_ic_stability_measure_not_walk_forward():
    scores, fwd, _close = _panel(dates=60)
    ic = er.per_date_ic(scores, fwd)
    section = er.oos_section(ic, oos_fraction=0.25)
    assert section["measure"] == er.OOS_MEASURE
    assert "rank-IC stability" in section["measure"]
    assert "WalkForwardBacktest" in section["note"]
    assert "quantlab.topk.walk_forward_windows" in section["note"]
    assert "not a walk-forward backtest" in section["note"]


def test_oos_section_does_not_claim_a_walk_forward_backtest_was_run():
    from showme.engine.services import backtest_framework

    scores, fwd, _close = _panel(dates=60)
    ic = er.per_date_ic(scores, fwd)
    section = er.oos_section(ic, oos_fraction=0.25)
    # The holdout numbers come from the IC series alone, never from a strategy backtest.
    assert backtest_framework.WalkForwardBacktest is not None
    assert {m["name"] for m in section["metrics"]} == {"in_sample_mean_ic", "holdout_mean_ic"}
    assert "walk_forward" not in section


def test_quantile_spread_keeps_its_t_stat_in_the_payload():
    scores, fwd, _close = _panel(dates=40, names=20, seed=3)
    section = er.quantile_section(scores, fwd, q=5)
    spread = next(m for m in section["metrics"] if m["name"] == "quantile_spread")
    assert spread["t_stat"] is not None


def test_oos_note_names_existing_walk_forward_callables():
    # The note points readers at the portfolio-level OOS results; each named callable must exist,
    # so a rename cannot leave the note pointing at nothing.
    from showme.engine.quantlab import topk
    from showme.engine.services import backtest_framework

    scores, fwd, _close = _panel(dates=60)
    section = er.oos_section(er.per_date_ic(scores, fwd), oos_fraction=0.25)
    assert hasattr(backtest_framework, "WalkForwardBacktest")
    assert callable(topk.walk_forward_windows)
    assert "WalkForwardBacktest needs a strategy" in section["note"]
    assert "walk_forward_windows needs a rotation result" in section["note"]
