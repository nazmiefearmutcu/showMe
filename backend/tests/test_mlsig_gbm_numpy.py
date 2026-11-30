"""NumPy gradient boosting for the MLSIG gbm member (wave 5, continuation round 3).

lightgbm, xgboost and scikit-learn are not installed in the backend venv and may not be added.
The gbm member therefore falls back to a seeded NumPy logistic-loss booster as the last link of
the chain. These tests block the packages and check that the member fits, learns the informative
feature, is deterministic, is tuned on max_depth, and reports the substitution honestly. No network.
"""

from __future__ import annotations

import sys

import numpy as np
import pandas as pd
import pytest

from showme.engine.services import ml_signals as ms
from showme.engine.services.ml_signals import fit_predict, make_features


@pytest.fixture()
def no_gbm_packages(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("lightgbm", "xgboost", "sklearn", "sklearn.ensemble"):
        monkeypatch.setitem(sys.modules, name, None)


def _signal_data(n: int = 800, seed: int = 21) -> tuple[np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    X = rng.normal(size=(n, 8))
    y = ((1.6 * X[:, 0] * X[:, 1] + X[:, 2] + rng.normal(scale=0.8, size=n)) > 0).astype(float)
    return X, y


def _ohlcv(n: int = 500, seed: int = 5) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100.0 * np.exp(np.cumsum(rng.normal(0.0002, 0.011, n)))
    idx = pd.bdate_range("2020-01-01", periods=n)
    return pd.DataFrame({"open": close, "high": close * 1.005, "low": close * 0.995, "close": close,
                         "volume": rng.integers(1_000, 5_000, n).astype(float)}, index=idx)


def test_gbm_chain_falls_through_to_numpy_when_packages_are_absent(no_gbm_packages: None) -> None:
    X, y = _signal_data()
    names = [f"f{i}" for i in range(X.shape[1])]
    fit = ms._fit_gbm(X[:600], y[:600], names, {"max_depth": 3})
    assert fit.backend == "gbm_numpy"


def test_numpy_boosting_learns_the_interaction_and_beats_chance(no_gbm_packages: None) -> None:
    X, y = _signal_data()
    names = [f"f{i}" for i in range(X.shape[1])]
    fit = ms._fit_gbm(X[:600], y[:600], names, {"max_depth": 3})
    p = fit.proba(X[600:])
    assert ((p > 0.5) == y[600:]).mean() > 0.6
    assert p.min() >= 0.0 and p.max() <= 1.0
    top = max(fit.importance, key=fit.importance.get)
    assert top in {"f0", "f1", "f2"}  # the three columns that carry the signal
    assert abs(sum(fit.importance.values()) - 1.0) < 1e-9


def test_numpy_boosting_is_deterministic(no_gbm_packages: None) -> None:
    X, y = _signal_data(n=400)
    names = [f"f{i}" for i in range(X.shape[1])]
    a = ms._fit_gbm(X[:250], y[:250], names, {"max_depth": 3}).proba(X[250:])
    b = ms._fit_gbm(X[:250], y[:250], names, {"max_depth": 3}).proba(X[250:])
    assert np.array_equal(a, b)


def test_max_depth_changes_the_model(no_gbm_packages: None) -> None:
    X, y = _signal_data(n=500)
    names = [f"f{i}" for i in range(X.shape[1])]
    shallow = ms._fit_gbm(X[:300], y[:300], names, {"max_depth": 1}).proba(X[300:])
    deep = ms._fit_gbm(X[:300], y[:300], names, {"max_depth": 4}).proba(X[300:])
    assert not np.allclose(shallow, deep)


def test_gbm_member_runs_in_the_library_and_is_not_a_stub(no_gbm_packages: None) -> None:
    feats = make_features(_ohlcv(), horizon=5)
    report = fit_predict(feats, model_family="auto", horizon=5)
    rows = {c["model"]: c for c in report["candidates"]}
    assert rows["gbm"]["status"] == "ok"
    assert rows["gbm"]["backend"] == "gbm_numpy"


def test_explicit_lightgbm_request_reports_the_substitute(no_gbm_packages: None) -> None:
    feats = make_features(_ohlcv(), horizon=5)
    report = fit_predict(feats, model_family="lightgbm", horizon=5)
    requested = report["requested_model"]
    assert requested["requested"] == "lightgbm"
    assert requested["ran"] is False
    assert requested["backend"] == "gbm_numpy"
    assert "lightgbm is not installed" in requested["reason"]
    assert report["selected_model"] == "gbm"
