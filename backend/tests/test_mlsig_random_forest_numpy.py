"""NumPy random forest for the MLSIG model library (wave 5 finish).

scikit-learn is not installed in the backend venv and may not be added, so the random forest
member falls back to a seeded NumPy forest. These tests run with scikit-learn blocked and check
that the member actually fits, is deterministic, reports its importances, and is tuned on its
min_samples_leaf knob. No network.
"""

from __future__ import annotations

import sys

import numpy as np
import pandas as pd
import pytest

from showme.engine.services import ml_signals as ms


@pytest.fixture()
def no_sklearn(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("sklearn", "sklearn.ensemble"):
        monkeypatch.setitem(sys.modules, name, None)


def _signal_data(n: int = 800, seed: int = 11) -> tuple[np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    X = rng.normal(size=(n, 10))
    y = ((1.5 * X[:, 0] - X[:, 3] + rng.normal(scale=1.0, size=n)) > 0).astype(float)
    return X, y


def test_numpy_forest_learns_the_informative_feature_and_beats_chance(no_sklearn: None) -> None:
    X, y = _signal_data()
    names = [f"f{i}" for i in range(X.shape[1])]
    fit = ms._fit_random_forest_numpy(X[:600], y[:600], names, {"min_samples_leaf": 5})
    p = fit.proba(X[600:])
    assert fit.backend == "random_forest_numpy"
    assert ((p > 0.5) == y[600:]).mean() > 0.65
    top = max(fit.importance, key=fit.importance.get)
    assert top == "f0"
    assert abs(sum(fit.importance.values()) - 1.0) < 1e-9


def test_numpy_forest_probabilities_are_bounded_and_deterministic(no_sklearn: None) -> None:
    X, y = _signal_data(n=300)
    names = [f"f{i}" for i in range(X.shape[1])]
    a = ms._fit_random_forest_numpy(X[:200], y[:200], names, {"min_samples_leaf": 20}).proba(X[200:])
    b = ms._fit_random_forest_numpy(X[:200], y[:200], names, {"min_samples_leaf": 20}).proba(X[200:])
    assert np.array_equal(a, b)
    assert a.min() >= 0.0 and a.max() <= 1.0


def test_leaf_size_controls_tree_depth(no_sklearn: None) -> None:
    """A leaf size of half the training block or more allows no split, so every tree is a single
    leaf and the forest predicts one constant; a small leaf size yields a spread of probabilities."""
    X, y = _signal_data(n=500)
    names = [f"f{i}" for i in range(X.shape[1])]
    small = ms._fit_random_forest_numpy(X[:300], y[:300], names, {"min_samples_leaf": 2}).proba(X[300:])
    stump_only = ms._fit_random_forest_numpy(X[:300], y[:300], names, {"min_samples_leaf": 151}).proba(X[300:])
    assert np.ptp(stump_only) < 1e-12
    assert np.ptp(small) > 0.2


def test_random_forest_fitter_falls_back_to_numpy_without_sklearn(no_sklearn: None) -> None:
    X, y = _signal_data(n=200)
    fit = ms._fit_random_forest(X, y, [f"f{i}" for i in range(X.shape[1])], {})
    assert fit.backend == "random_forest_numpy"


def test_single_class_block_is_still_reported_unavailable(no_sklearn: None) -> None:
    X, _ = _signal_data(n=100)
    with pytest.raises(ms._Unavailable):
        ms._fit_random_forest(X, np.ones(len(X)), [f"f{i}" for i in range(X.shape[1])], {})


def _ohlcv(n: int = 500, seed: int = 5) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100.0 * np.exp(np.cumsum(rng.normal(0.0002, 0.011, n)))
    idx = pd.bdate_range("2020-01-01", periods=n)
    return pd.DataFrame({"open": close, "high": close * 1.005, "low": close * 0.995, "close": close,
                         "volume": rng.integers(1_000, 5_000, n).astype(float)}, index=idx)


def test_random_forest_runs_through_fit_predict_and_is_tuned_on_leaf_size(no_sklearn: None) -> None:
    feats = ms.make_features(_ohlcv(), horizon=5)
    report = ms.fit_predict(feats, model_family="random_forest", horizon=5, tune=True,
                            search_mode="random", n_samples=2)
    rows = [c for c in report["candidates"] if c["status"] == "ok"]
    assert rows, report["candidates"]
    row = rows[0]
    assert row["backend"] == "random_forest_numpy"
    assert row["tuned"] is True
    assert row["params"]["min_samples_leaf"] in {5, 20, 50}
    assert row["oos_logloss"] is not None and row["train_logloss"] is not None
