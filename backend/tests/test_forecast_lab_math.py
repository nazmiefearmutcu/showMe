"""Forecast Lab maths: special-function reference values and model behaviour on
seeded simulated series. No network; every series is generated in the test."""

from __future__ import annotations

import math

import numpy as np
import pytest

from showme.analytical import forecast as fc


def _ar1(n: int, phi: float, seed: int, sigma: float = 1.0) -> np.ndarray:
    rng = np.random.default_rng(seed)
    e = rng.normal(0.0, sigma, n + 50)
    x = np.zeros(n + 50)
    for t in range(1, n + 50):
        x[t] = phi * x[t - 1] + e[t]
    return x[50:]


def _random_walk(n: int, seed: int) -> np.ndarray:
    rng = np.random.default_rng(seed)
    return 100.0 + np.cumsum(rng.normal(0.0, 1.0, n))


# ---------------------------------------------------------------- special functions


def test_norm_ppf_matches_reference_quantiles() -> None:
    assert fc.norm_ppf(0.975) == pytest.approx(1.959964, abs=1e-5)
    assert fc.norm_ppf(0.5) == pytest.approx(0.0, abs=1e-9)
    assert fc.norm_ppf(0.10) == pytest.approx(-1.2815516, abs=1e-5)


def test_regularised_beta_reference_values() -> None:
    assert fc.betainc(2.0, 3.0, 0.5) == pytest.approx(0.6875, abs=1e-10)
    assert fc.betainc(1.0, 1.0, 0.3) == pytest.approx(0.3, abs=1e-12)
    assert fc.betainc(2.0, 2.0, 0.0) == 0.0
    assert fc.betainc(2.0, 2.0, 1.0) == 1.0


def test_f_distribution_survival_reference() -> None:
    # F(1,1): P(F > 1) = 0.5 exactly.
    assert fc.f_sf(1.0, 1.0, 1.0) == pytest.approx(0.5, abs=1e-10)
    # F(2, 10) at the 5% critical value 4.1028.
    assert fc.f_sf(4.1028, 2.0, 10.0) == pytest.approx(0.05, abs=2e-4)
    assert fc.f_sf(0.0, 3.0, 9.0) == 1.0


def test_student_t_cdf_reference() -> None:
    assert fc.t_cdf(0.0, 5.0) == pytest.approx(0.5, abs=1e-12)
    # Cauchy: P(T <= 1) = 0.75.
    assert fc.t_cdf(1.0, 1.0) == pytest.approx(0.75, abs=1e-9)
    # Symmetry.
    assert fc.t_cdf(-1.3, 7.0) == pytest.approx(1.0 - fc.t_cdf(1.3, 7.0), abs=1e-12)


def test_chi2_survival_reference() -> None:
    assert fc.chi2_sf(3.841458820694124, 1.0) == pytest.approx(0.05, abs=1e-6)
    # Chi-square with 2 df is exponential(1/2): sf(x) = exp(-x/2).
    assert fc.chi2_sf(4.0, 2.0) == pytest.approx(math.exp(-2.0), abs=1e-9)
    assert fc.gammainc_q(1.0, 2.0) == pytest.approx(math.exp(-2.0), abs=1e-12)


def test_ks_pvalue_bounds() -> None:
    assert fc.ks_pvalue(0.0, 100) == 1.0
    assert 0.0 <= fc.ks_pvalue(0.5, 100) <= 1e-6 or fc.ks_pvalue(0.5, 100) < 1e-6
    assert 0.0 < fc.ks_pvalue(0.05, 200) <= 1.0


# ---------------------------------------------------------------- ARIMA


def test_ar1_coefficient_recovered() -> None:
    y = _ar1(2000, 0.7, seed=1)
    fit = fc.fit_arima(y, 1, 0, 0)
    assert fit.phi[0] == pytest.approx(0.7, abs=0.05)
    assert fit.sigma2 == pytest.approx(1.0, abs=0.1)


def test_ar1_forecast_reverts_toward_mean() -> None:
    y = _ar1(1500, 0.8, seed=2)
    fit = fc.fit_arima(y, 1, 0, 0)
    f = fc.forecast_arima(fit, 40)
    mean_level = fit.const / (1 - fit.phi[0])
    assert abs(f["mean"][-1] - mean_level) < abs(f["mean"][0] - mean_level) + 0.2
    # Interval widths grow with horizon and are ordered.
    widths = f["hi80"] - f["lo80"]
    assert np.all(np.diff(widths) >= -1e-12)
    assert np.all(f["hi95"] >= f["hi80"]) and np.all(f["lo95"] <= f["lo80"])


def test_ma1_fit_uses_hannan_rissanen() -> None:
    rng = np.random.default_rng(3)
    e = rng.normal(0.0, 1.0, 2001)
    y = e[1:] + 0.6 * e[:-1]
    fit = fc.fit_arima(y, 0, 0, 1)
    assert fit.theta[0] == pytest.approx(0.6, abs=0.1)


def test_random_walk_differenced_forecast_is_flat_with_widening_band() -> None:
    y = _random_walk(400, seed=4)
    fit = fc.fit_arima(y, 0, 1, 0)
    f = fc.forecast_arima(fit, 10)
    assert np.allclose(f["mean"], y[-1], atol=1e-6) or abs(f["mean"][0] - y[-1]) < 3 * math.sqrt(fit.sigma2)
    widths = f["hi80"] - f["lo80"]
    assert widths[-1] > widths[0]


def test_select_arima_prefers_ar2_for_ar2_data() -> None:
    rng = np.random.default_rng(5)
    e = rng.normal(0.0, 1.0, 1500)
    y = np.zeros(1500)
    for t in range(2, 1500):
        y[t] = 0.5 * y[t - 1] - 0.3 * y[t - 2] + e[t]
    best, table = fc.select_arima(y, d=0, max_p=3, max_q=2)
    assert best.p >= 2
    assert best.order[1] == 0
    assert len(table) == 12


def test_fit_rejects_short_sample() -> None:
    with pytest.raises(ValueError):
        fc.fit_arima(np.arange(8, dtype=float), 2, 1, 1)


def test_nonfinite_input_is_rejected_not_zeroed() -> None:
    y = _ar1(100, 0.5, seed=6)
    y[10] = np.nan
    with pytest.raises(ValueError):
        fc.fit_arima(y, 1, 0, 0)


def test_interval_calibration_reports_empirical_share() -> None:
    y = _ar1(800, 0.6, seed=7)
    fit = fc.fit_arima(y, 1, 0, 0)
    cal = fc.interval_calibration(fit, last_n=200)
    assert cal["status"] == "ok"
    assert cal["nominal"] == 0.8
    assert 0.6 < cal["empirical"] <= 1.0


def test_fan_chart_is_seeded_and_ordered() -> None:
    y = _ar1(600, 0.5, seed=8)
    fit = fc.fit_arima(y, 1, 0, 0)
    a = fc.fan_chart(fit, 12, n_paths=300, seed=11)
    b = fc.fan_chart(fit, 12, n_paths=300, seed=11)
    c = fc.fan_chart(fit, 12, n_paths=300, seed=12)
    q, qb = a["quantiles"], b["quantiles"]
    assert np.allclose(q["p50"], qb["p50"])
    assert not np.allclose(q["p50"], c["quantiles"]["p50"])
    assert np.all(q["p10"] <= q["p25"]) and np.all(q["p25"] <= q["p50"])
    assert np.all(q["p50"] <= q["p75"]) and np.all(q["p75"] <= q["p90"])


# ---------------------------------------------------------------- Holt-Winters and baselines


def _seasonal(n: int, m: int, seed: int) -> np.ndarray:
    rng = np.random.default_rng(seed)
    t = np.arange(n)
    return 50.0 + 0.05 * t + 4.0 * np.sin(2 * math.pi * t / m) + rng.normal(0, 0.3, n)


def test_holt_winters_additive_detects_season() -> None:
    y = _seasonal(200, 7, seed=9)
    fit = fc.fit_holt_winters(y, season=7, seasonal="additive")
    assert fit.seasonal == "additive"
    pred = fc.forecast_holt_winters(fit, len(y), 14)
    truth = 50.0 + 0.05 * np.arange(200, 214) + 4.0 * np.sin(2 * math.pi * np.arange(200, 214) / 7)
    assert float(np.mean(np.abs(pred - truth))) < 1.0


def test_multiplicative_season_needs_positive_data() -> None:
    y = _seasonal(120, 6, seed=10)
    with pytest.raises(ValueError):
        fc.fit_holt_winters(y - 100.0, season=6, seasonal="multiplicative")
    auto = fc.fit_holt_winters(y - 100.0, season=6, seasonal="auto")
    assert auto.seasonal == "additive"


def test_seasonal_naive_and_drift_baselines() -> None:
    y = np.arange(1.0, 21.0)
    assert list(fc.seasonal_naive_forecast(y, 4, 5)) == [16.0, 17.0, 18.0, 19.0]
    assert fc.drift_forecast(np.array([1.0, 2.0, 3.0]), 2).tolist() == [4.0, 5.0]
    assert fc.naive_forecast(y, 3).tolist() == [20.0, 20.0, 20.0]


# ---------------------------------------------------------------- backtest scorecard


def test_backtest_scorecard_ranks_and_marks_baseline() -> None:
    y = _seasonal(260, 5, seed=12)
    card = fc.backtest_scorecard(y, horizon=5, n_origins=8, season=5, d=0)
    rows = {r["model"]: r for r in card["rows"]}
    assert card["baseline"] == "seasonal_naive"
    assert rows["naive"]["beats_baseline"] in (True, False)
    assert rows["seasonal_naive"]["beats_baseline"] is None
    assert rows["naive"]["coverage80"] is None
    assert rows["arima"]["coverage80"] is not None
    assert card["best_model"] is not None
    ranks = sorted(r["rank"] for r in card["rows"] if r.get("status") == "ok")
    assert ranks == list(range(1, len(ranks) + 1))
    assert rows["naive"]["rmse"] >= rows["naive"]["mae"]


def test_backtest_rejects_short_series() -> None:
    with pytest.raises(ValueError):
        fc.backtest_scorecard(np.arange(20.0), horizon=5, season=5)


# ---------------------------------------------------------------- decomposition and anomalies


def test_classical_decomposition_recovers_season_and_sums_to_zero() -> None:
    m = 7
    y = _seasonal(210, m, seed=13)
    out = fc.classical_decompose(y, m)
    assert abs(float(np.sum(out["seasonal_index"]))) < 1e-9
    assert np.isfinite(out["trend"][m]) and np.isnan(out["trend"][0])
    resid = out["resid"][~np.isnan(out["resid"])]
    assert float(np.std(resid)) < 0.6


def test_decomposition_rejects_short_series() -> None:
    with pytest.raises(ValueError):
        fc.classical_decompose(np.arange(10.0), 7)


def test_stl_recovers_known_seasonal_and_sums_to_zero() -> None:
    m = 7
    n = 280
    t = np.arange(n, dtype=float)
    pattern = np.sin(2 * np.pi * np.arange(m) / m) * 3.0
    true_season = np.array([pattern[i % m] for i in range(n)])
    rng = np.random.default_rng(21)
    y = 50.0 + 0.05 * t + true_season + rng.normal(0.0, 0.3, n)
    out = fc.stl_decompose(y, m)
    assert abs(float(np.sum(out["seasonal_index"]))) < 1e-9
    one_cycle = out["seasonal"][:m]
    assert abs(float(np.sum(one_cycle))) < 1e-9
    corr = float(np.corrcoef(out["seasonal"], true_season)[0, 1])
    assert corr > 0.98
    assert float(np.std(out["resid"])) < 0.6
    assert np.all(np.isfinite(out["trend"]))


def test_stl_identity_holds_exactly() -> None:
    m = 5
    y = _seasonal(120, m, seed=31)
    out = fc.stl_decompose(y, m)
    recon = out["trend"] + out["seasonal"] + out["resid"]
    assert float(np.max(np.abs(recon - y))) < 1e-9


def test_stl_robust_keeps_spike_in_residual_and_trend_steady() -> None:
    m = 7
    n = 210
    rng = np.random.default_rng(22)
    t = np.arange(n, dtype=float)
    clean = 100.0 + 0.02 * t + 2.0 * np.sin(2 * np.pi * t / m) + rng.normal(0.0, 0.2, n)
    spiked = clean.copy()
    spiked[120] += 40.0
    base = fc.stl_decompose(clean, m)
    out = fc.stl_decompose(spiked, m)
    assert float(out["resid"][120]) > 25.0
    assert abs(float(out["trend"][120]) - float(base["trend"][120])) < 1.0
    assert float(out["robust_weights"][120]) < 0.05


def test_stl_rejects_short_series_and_small_period() -> None:
    with pytest.raises(ValueError):
        fc.stl_decompose(np.arange(10.0), 7)
    with pytest.raises(ValueError):
        fc.stl_decompose(np.arange(100.0), 1)


def test_anomaly_flags_injected_outlier_and_counts() -> None:
    rng = np.random.default_rng(14)
    x = rng.normal(0, 1, 300)
    x[150] = 25.0
    for method in ("residual_mad", "zscore", "iqr"):
        out = fc.detect_anomalies(x, method=method)
        assert out["flags"][150]
        assert out["count"] == int(out["flags"].sum())
        assert out["count"] < 15


def test_anomaly_nan_is_never_flagged() -> None:
    x = np.array([0.1, -0.2, 0.05, 0.3, np.nan, -0.1, 0.2, 0.0, 9.0, 0.1])
    out = fc.detect_anomalies(x, method="zscore", threshold=2.0)
    assert not out["flags"][4]


def test_anomaly_rejects_zero_mad() -> None:
    with pytest.raises(ValueError):
        fc.detect_anomalies(np.zeros(20), method="residual_mad")


# ---------------------------------------------------------------- stationarity and tests


def test_adf_flags_random_walk_as_unit_root_and_noise_as_stationary() -> None:
    walk = fc.adf_test(_random_walk(500, seed=15))
    noise = fc.adf_test(np.random.default_rng(16).normal(0, 1, 500))
    assert walk["reject_5pct"] is False
    assert noise["reject_5pct"] is True
    assert noise["critical"]["5%"] == pytest.approx(-2.86, abs=0.02)


def test_kpss_on_noise_does_not_reject() -> None:
    res = fc.kpss_test(np.random.default_rng(17).normal(0, 1, 400))
    assert res["reject_5pct"] is False
    walk = fc.kpss_test(_random_walk(400, seed=18))
    assert walk["reject_5pct"] is True


def test_stationarity_verdict_and_recommended_differencing() -> None:
    walk = _random_walk(600, seed=19)
    assert fc.stationarity_verdict(walk)["verdict"] in ("unit_root", "conflicting", "inconclusive")
    rec = fc.recommended_differencing(walk, max_d=2)
    assert rec["d"] == 1
    assert rec["steps"][0]["d"] == 0


def test_acf_pacf_shape_and_ar1_cutoff() -> None:
    y = _ar1(1200, 0.6, seed=20)
    res = fc.acf_pacf(y, nlags=10)
    assert res["acf"][0] == pytest.approx(1.0)
    assert res["acf"][1] == pytest.approx(0.6, abs=0.06)
    assert res["pacf"][1] == pytest.approx(0.6, abs=0.06)
    assert abs(res["pacf"][2]) < res["band"] * 1.5
    order = fc.suggested_order(res["acf"], res["pacf"], res["band"])
    assert order["p"] >= 1


def test_ljung_box_white_noise_not_rejected() -> None:
    res = fc.ljung_box(np.random.default_rng(21).normal(0, 1, 500), lags=10)
    assert res["dof"] == 10
    assert res["p_value"] > 0.01


def test_jarque_bera_normal_vs_heavy_tails() -> None:
    normal = fc.jarque_bera(np.random.default_rng(22).normal(0, 1, 2000))
    heavy = fc.jarque_bera(np.random.default_rng(23).standard_t(3, 2000))
    assert normal["p_value"] > 0.01
    assert heavy["reject_5pct"] is True
    assert heavy["excess_kurtosis"] > 1.0


def test_granger_detects_true_causality_and_not_noise() -> None:
    rng = np.random.default_rng(24)
    x = rng.normal(0, 1, 600)
    y = np.zeros(600)
    for t in range(1, 600):
        y[t] = 0.5 * x[t - 1] + rng.normal(0, 0.5)
    causal = fc.granger_causality(y, x, lag=2)
    null = fc.granger_causality(rng.normal(0, 1, 600), rng.normal(0, 1, 600), lag=2)
    assert causal["p_value"] < 0.01
    assert causal["reject_5pct"] is True
    assert null["p_value"] > 0.01


def test_granger_rejects_short_sample() -> None:
    with pytest.raises(ValueError):
        fc.granger_causality(np.arange(12.0), np.arange(12.0), lag=3)


# ---------------------------------------------------------------- distributions and VaR


def test_distribution_fits_rank_student_t_first_for_fat_tails() -> None:
    sample = np.random.default_rng(25).standard_t(3, 1500)
    res = fc.distribution_fits(sample)
    by_name = {f["name"]: f for f in res["fits"]}
    assert by_name["student_t"]["aic"] < by_name["normal"]["aic"]
    assert res["best_aic"] in ("student_t", "laplace")
    assert all(0.0 <= f["ks_statistic"] <= 1.0 for f in res["fits"])


def test_distribution_fits_normal_sample_prefers_normal_over_t_bic() -> None:
    sample = np.random.default_rng(26).normal(0, 1, 1200)
    res = fc.distribution_fits(sample)
    assert res["best_bic"] == "normal"


def test_return_moments_percentiles_ordered() -> None:
    res = fc.return_moments(np.random.default_rng(27).normal(0.001, 0.01, 500))
    p = res["percentiles"]
    assert p["p5"] < p["p25"] < p["p50"] < p["p75"] < p["p95"]
    assert abs(res["excess_kurtosis"]) < 0.5


def test_var_four_ways_ordering_and_seed() -> None:
    r = np.random.default_rng(28).standard_t(4, 1000) * 0.01
    a = fc.var_four_ways(r, confidence=0.99, horizon=1, n_sims=5000, seed=7)
    b = fc.var_four_ways(r, confidence=0.99, horizon=1, n_sims=5000, seed=7)
    assert a["monte_carlo_var"] == b["monte_carlo_var"]
    assert a["historical_cvar"] >= a["historical_var"]
    assert a["parametric_var"] > 0 and a["monte_carlo_var"] > 0
    assert a["n"] == 1000 and a["seed"] == 7
    assert a["disagreement_ratio"] >= 1.0


def test_var_horizon_scales_parametric_with_sqrt_time() -> None:
    r = np.random.default_rng(29).normal(0.0, 0.01, 2000)
    one = fc.var_four_ways(r, horizon=1, n_sims=2000)
    ten = fc.var_four_ways(r, horizon=10, n_sims=2000)
    assert ten["parametric_var"] / one["parametric_var"] == pytest.approx(math.sqrt(10), rel=0.05)


def test_var_rejects_invalid_confidence_and_short_sample() -> None:
    with pytest.raises(ValueError):
        fc.var_four_ways(np.random.default_rng(30).normal(0, 0.01, 500), confidence=1.2)
    with pytest.raises(ValueError):
        fc.var_four_ways(np.random.default_rng(31).normal(0, 0.01, 30))


# ---------------------------------------------------------------- dated windows


def test_window_returns_ok_gap_and_drawdown() -> None:
    import pandas as pd

    idx = pd.bdate_range("2007-09-01", "2009-06-30")
    prices = np.linspace(100.0, 60.0, len(idx))
    rows = {r["id"]: r for r in fc.window_returns(prices, idx)}
    gfc = rows["gfc_2008"]
    assert gfc["status"] == "ok"
    assert gfc["return"] < 0
    assert gfc["max_drawdown"] <= 0
    assert rows["covid_2020"]["status"] == "no_history"
    assert rows["covid_2020"]["return"] is None


def test_dated_windows_are_nine_and_well_formed() -> None:
    import datetime as dt

    assert len(fc.DATED_WINDOWS) == 9
    for w in fc.DATED_WINDOWS:
        assert dt.date.fromisoformat(w["start"]) < dt.date.fromisoformat(w["end"])
        assert w["basis"]


# ---------------------------------------------------------------- review fixes

def test_backtest_compares_models_only_on_origins_every_model_fitted(monkeypatch: pytest.MonkeyPatch) -> None:
    real = fc._forecast_by_name

    def flaky(name, train, h, season, d):  # ARIMA refuses the shortest training windows
        if name == "arima" and len(train) < 125:
            raise ValueError("sample too short")
        return real(name, train, h, season, d)

    monkeypatch.setattr(fc, "_forecast_by_name", flaky)
    y = 100 + np.cumsum(np.random.default_rng(3).normal(0, 1, 160))
    card = fc.backtest_scorecard(y, horizon=5, n_origins=8, season=5, d=0)
    rows = {r["model"]: r for r in card["rows"]}
    assert card["comparable"] is True
    assert rows["arima"]["own_origins"] < rows["naive"]["own_origins"]
    assert rows["naive"]["origins"] == rows["arima"]["origins"] == card["origins"]
    assert card["origins_total"] > card["origins"]


def test_backtest_without_a_common_origin_names_no_winner(monkeypatch: pytest.MonkeyPatch) -> None:
    real = fc._forecast_by_name

    def never_arima(name, train, h, season, d):
        if name == "arima":
            raise ValueError("cannot fit")
        return real(name, train, h, season, d)

    monkeypatch.setattr(fc, "_forecast_by_name", never_arima)
    y = 100 + np.cumsum(np.random.default_rng(4).normal(0, 1, 160))
    card = fc.backtest_scorecard(y, horizon=5, n_origins=8, season=5, d=0)
    assert card["comparable"] is False
    assert card["best_model"] is None
    assert all("rank" not in r for r in card["rows"])
    assert all(r["beats_baseline"] is None for r in card["rows"])


def test_mase_is_not_computed_when_the_seasonal_scale_is_zero() -> None:
    # An exactly repeating season has zero in-sample seasonal-naive error, so
    # MASE is undefined: the scorecard must say None, not infinity or zero.
    pattern = np.array([1.0, 3.0, 2.0, 5.0, 4.0])
    y = np.tile(pattern, 30)
    card = fc.backtest_scorecard(y, horizon=5, n_origins=6, season=5, d=0)
    rows = {r["model"]: r for r in card["rows"]}
    assert rows["seasonal_naive"]["mae"] == pytest.approx(0.0, abs=1e-12)
    assert rows["seasonal_naive"]["mase"] is None


def test_mase_scales_by_seasonal_naive_error_for_seasonal_season() -> None:
    rng = np.random.default_rng(9)
    y = np.tile(np.array([1.0, 3.0, 2.0, 5.0, 4.0]), 30) + rng.normal(0, 0.3, 150)
    card = fc.backtest_scorecard(y, horizon=5, n_origins=6, season=5, d=0)
    row = next(r for r in card["rows"] if r["model"] == "naive")
    assert row["mase"] is not None and row["mase"] > 0


def test_arima_search_bound_is_shared_between_score_and_forecast() -> None:
    assert fc.ARIMA_MAX_ORDER == 3


def test_dotcom_window_starts_on_the_nasdaq_peak() -> None:
    win = next(w for w in fc.DATED_WINDOWS if w["id"] == "dotcom_2000")
    assert win["start"] == "2000-03-10"
    assert "10 Mar 2000" in win["basis"]


# ---------------------------------------------------------------- skew-normal fit (MLE, numpy only)


def _skew_normal_sample(alpha: float, n: int, seed: int, xi: float = 0.01, omega: float = 0.02) -> np.ndarray:
    rng = np.random.default_rng(seed)
    delta = alpha / math.sqrt(1.0 + alpha * alpha)
    z = delta * np.abs(rng.standard_normal(n)) + math.sqrt(1.0 - delta * delta) * rng.standard_normal(n)
    return xi + omega * z


def test_skew_normal_mle_recovers_a_known_skew() -> None:
    x = _skew_normal_sample(alpha=4.0, n=3000, seed=31)
    fit = fc.fit_skew_normal(x)
    assert abs(fit["shape"] - 4.0) < 1.0
    assert abs(fit["location"] - 0.01) < 0.003
    assert abs(fit["scale"] - 0.02) < 0.003


def test_skew_normal_density_and_cdf_are_consistent() -> None:
    grid = np.linspace(-6.0, 6.0, 4001)
    pdf = np.exp(fc._skew_normal_logpdf(grid, 0.0, 1.0, 2.0))
    assert float(np.trapezoid(pdf, grid)) == pytest.approx(1.0, abs=1e-4)
    cdf = fc._skew_normal_cdf(np.array([-1.0, 0.0, 1.0]), 0.0, 1.0, 2.0)
    assert np.all(np.diff(cdf) > 0)
    # Closed form at the location for shape 2: F(0) = 1/2 - atan(2) / pi (Owen T at zero).
    assert float(cdf[1]) == pytest.approx(0.5 - math.atan(2.0) / math.pi, abs=0.005)


def test_distribution_fits_rank_four_candidates_and_skew_normal_beats_normal_on_skewed_data() -> None:
    x = _skew_normal_sample(alpha=4.0, n=2000, seed=32)
    res = fc.distribution_fits(x)
    names = [f["name"] for f in res["fits"]]
    assert sorted(names) == ["laplace", "normal", "skew_normal", "student_t"]
    by_name = {f["name"]: f for f in res["fits"]}
    assert by_name["skew_normal"]["aic"] < by_name["normal"]["aic"]
    assert sorted(f["rank_aic"] for f in res["fits"]) == [1, 2, 3, 4]
    assert sorted(f["rank_bic"] for f in res["fits"]) == [1, 2, 3, 4]
    assert res["best_aic"] in names
    assert all(0.0 <= f["ks_statistic"] <= 1.0 for f in res["fits"])
