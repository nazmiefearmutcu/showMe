"""Forecast model zoo: lagged linear, ridge, lasso, elastic net and kNN regressors
are scored in the rolling-origin backtest; Holt-Winters is refused, not silently
downgraded, when history is shorter than 2*season+5. No network."""

from __future__ import annotations

import asyncio

import numpy as np
import pandas as pd
import pytest

from showme.analytical import forecast as fc
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.core.instrument import AssetClass, Instrument

ML = ("linear", "ridge", "lasso", "elastic_net", "knn")


def _seasonal(n: int = 240, seed: int = 3) -> np.ndarray:
    rng = np.random.default_rng(seed)
    t = np.arange(n)
    return 50.0 + 0.05 * t + 4.0 * np.sin(2 * np.pi * t / 5) + rng.normal(0, 0.5, n)


def test_regressors_are_in_the_model_zoo_and_scored() -> None:
    assert set(ML) <= set(fc.MODEL_NAMES)
    card = fc.backtest_scorecard(_seasonal(), horizon=5, n_origins=6, season=5, d=0, models=fc.MODEL_NAMES)
    by_name = {r["model"]: r for r in card["rows"]}
    for name in ML:
        assert by_name[name]["status"] == "ok", name
        assert by_name[name]["mae"] is not None and np.isfinite(by_name[name]["mae"])
        assert "beats_baseline" in by_name[name]


def test_linear_regressor_recovers_a_pure_ar2_process() -> None:
    rng = np.random.default_rng(12)
    y = np.zeros(400)
    e = rng.normal(0, 0.1, 400)
    for t in range(2, 400):
        y[t] = 0.6 * y[t - 1] - 0.3 * y[t - 2] + e[t]
    out = fc.forecast_with("linear", y, 3, season=2)["mean"]
    assert out.shape == (3,) and np.all(np.isfinite(out))
    # One-step AR(2) mean from the last two values, computed by hand.
    expected = 0.6 * y[-1] - 0.3 * y[-2]
    assert out[0] == pytest.approx(expected, abs=0.15)


def test_lasso_shrinks_irrelevant_lags_towards_zero() -> None:
    rng = np.random.default_rng(2)
    n = 300
    X = rng.normal(size=(n, 6))
    target = 2.0 * X[:, 0] + rng.normal(0, 0.1, n)
    Z = (X - X.mean(0)) / X.std(0)
    ts = (target - target.mean()) / target.std()
    beta = fc._coordinate_descent(Z, ts, alpha=0.05, l1_ratio=1.0)
    assert abs(beta[0]) > 0.5
    assert np.all(np.abs(beta[1:]) < 0.05)


def test_ml_forecasts_are_seeded_free_and_deterministic() -> None:
    y = _seasonal(seed=8)
    a = fc.forecast_with("knn", y, 4, season=5)["mean"]
    b = fc.forecast_with("knn", y, 4, season=5)["mean"]
    np.testing.assert_allclose(a, b)


def test_regressor_refuses_too_short_history_as_unfitted() -> None:
    with pytest.raises(ValueError):
        fc.forecast_with("ridge", np.arange(12.0), 3, season=5)


def test_holt_winters_fit_refuses_short_series_rather_than_dropping_season() -> None:
    # 2 * 5 + 5 = 15 observations are needed; 12 must raise, not fall back to season 1.
    with pytest.raises(ValueError):
        fc.fit_holt_winters(np.arange(12.0) + np.sin(np.arange(12.0)), season=5)


def test_fcst_forecast_refuses_holt_winters_on_short_history() -> None:
    import showme.engine.functions.analytics.fcst  # noqa: F401
    from showme.engine.functions.analytics.fcst import FCSTFunction

    idx = pd.bdate_range("2021-01-01", periods=30, tz="UTC")
    px = pd.DataFrame({"open": 100.0 + np.arange(30.0), "high": 0, "low": 0,
                       "close": 100.0 + np.arange(30.0), "volume": 1.0}, index=idx)

    class _YF:
        async def fetch(self, request: object) -> pd.DataFrame:
            return px.copy()

    fn = FCSTFunction()
    fn.deps = FunctionDeps(yfinance=_YF())
    inst = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)
    res = asyncio.run(fn.execute(instrument=inst, view="forecast", model="holt_winters", season=5, horizon=3))
    # The backtest guard (3 * season + 5 minimum training points) refuses first; the
    # result is an explicit insufficient_history state, never a non-seasonal fit.
    assert res.data["status"] == "insufficient_history"
    assert res.data.get("forecast") is None


def test_fcst_model_option_list_includes_regressors() -> None:
    import showme.engine.functions.analytics.fcst as fcst_mod
    from showme.manifest import REGISTRY, load_seeds

    load_seeds()
    assert FunctionRegistry.get("FCST") is not None
    assert set(ML) <= set(fcst_mod.MODELS)
    model = next(i for i in REGISTRY.get("FCST").inputs if i.name == "model")
    assert set(ML) <= set(model.options)
