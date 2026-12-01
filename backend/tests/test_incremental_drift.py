"""Incremental model and ADWIN drift monitor. Pure numpy on seeded synthetic
series; no network."""

from __future__ import annotations

import numpy as np
import pandas as pd

from showme.engine.services import incremental_model as im


def _ar1_prices(n: int, phi_fn, seed: int) -> pd.Series:
    rng = np.random.default_rng(seed)
    e = rng.normal(0.0, 1.0, n)
    x = np.zeros(n)
    for t in range(1, n):
        x[t] = phi_fn(t) * x[t - 1] + e[t]
    px = 100.0 * np.exp(np.cumsum(x * 0.01))
    return pd.Series(px, index=pd.bdate_range("2020-01-01", periods=n))


def test_adwin_detects_a_known_change_point_near_the_change() -> None:
    rng = np.random.default_rng(5)
    stream = np.r_[rng.binomial(1, 0.1, 400), rng.binomial(1, 0.6, 400)]
    det = im.ADWIN(delta=0.002)
    hits = [i for i, v in enumerate(stream) if det.add(float(v))[0]]
    assert hits, "ADWIN should flag the shift from 10% to 60% errors"
    assert 400 <= hits[0] <= 460


def test_adwin_is_quiet_on_a_stationary_stream() -> None:
    rng = np.random.default_rng(6)
    det = im.ADWIN(delta=0.002)
    alarms = sum(det.add(float(v))[0] for v in rng.binomial(1, 0.3, 800))
    assert alarms == 0


def test_adwin_reports_before_and_after_error_rates() -> None:
    rng = np.random.default_rng(7)
    det = im.ADWIN(delta=0.002)
    seen = None
    for v in np.r_[rng.binomial(1, 0.05, 300), rng.binomial(1, 0.7, 300)]:
        drift, before, after = det.add(float(v))
        if drift:
            seen = (before, after)
            break
    assert seen is not None
    before, after = seen
    assert before < after
    assert after > 0.4


def test_lag_features_use_only_past_returns() -> None:
    values = np.arange(1.0, 11.0)
    feats = im._lag_matrix(values, 3)
    # Row 0 is the target at index 3: features are values at 2, 1, 0 (in that order), no index >= 3.
    assert np.allclose(feats[0], [1.0, values[2], values[1], values[0]])
    assert feats.shape == (values.size - 3, 4)


def test_rls_recovers_a_known_ar_coefficient() -> None:
    rng = np.random.default_rng(8)
    n = 2000
    y = np.zeros(n)
    e = rng.normal(0.0, 1.0, n)
    for t in range(1, n):
        y[t] = 0.6 * y[t - 1] + e[t]
    model = im.RecursiveLeastSquares(2, lam=0.999)
    for t in range(1, n):
        model.update(np.array([1.0, y[t - 1]]), y[t])
    assert abs(float(model.theta[1]) - 0.6) < 0.05


def test_random_walk_prequential_hit_rate_is_near_a_coin() -> None:
    rng = np.random.default_rng(9)
    px = pd.Series(100.0 * np.exp(np.cumsum(rng.normal(0.0, 0.01, 900))),
                   index=pd.bdate_range("2021-01-01", periods=900))
    out = im.run_incremental(px)
    assert out["status"] == "ok"
    assert out["prequential_hit_rate"] is not None
    assert 0.4 < out["prequential_hit_rate"] < 0.6


def test_predictable_series_beats_coin_and_is_prequential() -> None:
    px = _ar1_prices(900, lambda t: 0.7, seed=10)
    out = im.run_incremental(px)
    assert out["status"] == "ok"
    assert out["prequential_hit_rate"] > 0.6
    assert out["model"]["protocol"].startswith("prequential")
    assert out["coefficients"]["ret_lag_1"] > 0.2


def test_regime_change_to_noise_is_flagged_with_a_bar_date_after_the_change() -> None:
    n = 1200
    change = 600
    px = _ar1_prices(n, lambda t: 0.7 if t < change else 0.0, seed=11)
    out = im.run_incremental(px)
    assert out["status"] == "ok"
    assert out["drift_count"] >= 1
    first = out["drift_events"][0]
    assert first["index"] >= change - 60
    assert first["date"] in set(str(d.date()) for d in px.index)
    assert out["last_drift_date"] == out["drift_events"][-1]["date"]


def test_stationary_series_produces_few_or_no_drift_events() -> None:
    rng = np.random.default_rng(12)
    px = pd.Series(100.0 * np.exp(np.cumsum(rng.normal(0.0, 0.01, 1000))),
                   index=pd.bdate_range("2019-01-01", periods=1000))
    out = im.run_incremental(px)
    assert out["drift_count"] <= 3


def test_short_or_bad_series_is_named_not_guessed() -> None:
    out = im.run_incremental(pd.Series([1.0, 2.0, 3.0]))
    assert out["status"] == "insufficient_history"
    assert out["measured"] is False
    assert "reason" in out


def test_nan_and_nonpositive_closes_are_dropped_not_zero_filled() -> None:
    px = _ar1_prices(300, lambda t: 0.5, seed=13)
    px.iloc[40] = np.nan
    px.iloc[80] = -1.0
    out = im.run_incremental(px)
    assert out["status"] == "ok"
    assert out["n_returns"] < 300


def test_run_is_deterministic() -> None:
    px = _ar1_prices(700, lambda t: 0.4, seed=14)
    a = im.run_incremental(px)
    b = im.run_incremental(px)
    assert a["drift_events"] == b["drift_events"]
    assert a["prequential_hit_rate"] == b["prequential_hit_rate"]


def test_rolling_hit_rate_points_are_dated_and_bounded() -> None:
    px = _ar1_prices(500, lambda t: 0.5, seed=15)
    out = im.run_incremental(px)
    assert out["rolling_hit_rate"]
    for point in out["rolling_hit_rate"]:
        assert 0.0 <= point["value"] <= 1.0
        assert len(point["date"]) == 10
