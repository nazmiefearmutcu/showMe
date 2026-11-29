"""Statistical tests in FCST: Bartlett ACF band, MacKinnon ADF p-value, and
interpolated KPSS p-value with truncation flags. Pure math, no network."""

from __future__ import annotations

import math

import numpy as np
import pytest

from showme.analytical import forecast as fc


def _ar1(n: int, phi: float, seed: int) -> np.ndarray:
    rng = np.random.default_rng(seed)
    e = rng.normal(0.0, 1.0, n)
    x = np.zeros(n)
    for t in range(1, n):
        x[t] = phi * x[t - 1] + e[t]
    return x


def test_bartlett_band_is_white_noise_bound_at_lag_one_and_grows_for_ar1() -> None:
    y = _ar1(400, 0.8, seed=21)
    res = fc.acf_pacf(y, nlags=12)
    band = np.asarray(res["acf_band"])
    assert band.shape == (12,)
    assert band[0] == pytest.approx(fc.Z95 / math.sqrt(res["n"]))
    # Persistent AR(1) autocorrelation widens the band at later lags.
    assert band[-1] > band[0] * 1.5
    # Each lag follows Bartlett's formula with the earlier squared autocorrelations.
    k = 5
    expected = fc.Z95 * math.sqrt((1.0 + 2.0 * float(np.sum(res["acf"][1:k] ** 2))) / res["n"])
    assert band[k - 1] == pytest.approx(expected)


def test_pacf_keeps_white_noise_bound() -> None:
    res = fc.acf_pacf(np.random.default_rng(5).normal(size=300), nlags=8)
    assert res["band"] == pytest.approx(fc.Z95 / math.sqrt(300))


def test_suggested_order_accepts_per_lag_acf_band_and_scalar_pacf_bound() -> None:
    y = _ar1(500, 0.6, seed=8)
    res = fc.acf_pacf(y, nlags=10)
    order = fc.suggested_order(res["acf"], res["pacf"], res["acf_band"], pacf_band=res["band"])
    assert order["p"] >= 1
    assert set(order) == {"p", "q"}
    with pytest.raises(ValueError):
        fc.suggested_order(res["acf"], res["pacf"], res["acf_band"])


def test_scalar_band_still_works_for_old_callers() -> None:
    res = fc.acf_pacf(_ar1(300, 0.5, seed=2), nlags=6)
    order = fc.suggested_order(res["acf"], res["pacf"], res["band"])
    assert order["p"] >= 0 and order["q"] >= 0


def test_mackinnon_p_value_is_monotone_and_near_the_published_5pct_point() -> None:
    grid = [-6.0, -4.0, -3.43, -2.86, -2.57, -1.5, -0.5, 0.5]
    values = [fc.mackinnon_p_value(t) for t in grid]
    assert all(a <= b for a, b in zip(values, values[1:]))
    assert fc.mackinnon_p_value(-2.86154) == pytest.approx(0.05, abs=0.015)
    assert fc.mackinnon_p_value(-30.0) == 0.0
    assert fc.mackinnon_p_value(float("nan")) != fc.mackinnon_p_value(float("nan"))  # NaN stays NaN


def test_adf_reports_p_value_and_rejects_a_stationary_series() -> None:
    res = fc.adf_test(np.random.default_rng(31).normal(0, 1, 500))
    assert res["p_value"] < 0.05
    assert res["reject_5pct"] is True
    assert res["p_method"].startswith("MacKinnon")


def test_kpss_p_value_interpolates_between_published_points() -> None:
    p, trunc = fc._kpss_p_value(0.463)
    assert p == pytest.approx(0.05)
    assert trunc is None
    p_mid, _ = fc._kpss_p_value(0.518)
    assert 0.025 < p_mid < 0.05


def test_kpss_p_value_outside_the_table_is_flagged_not_extrapolated() -> None:
    low, low_flag = fc._kpss_p_value(0.10)
    high, high_flag = fc._kpss_p_value(1.20)
    assert low == pytest.approx(0.10) and low_flag == "greater_than_0.10"
    assert high == pytest.approx(0.01) and high_flag == "less_than_0.01"


def test_kpss_result_carries_p_value_fields() -> None:
    res = fc.kpss_test(np.random.default_rng(17).normal(0, 1, 400))
    assert 0.0 < res["p_value"] <= 1.0
    assert "p_truncated" in res
