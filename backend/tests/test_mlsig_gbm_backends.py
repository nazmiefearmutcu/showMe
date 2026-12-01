"""MLSIG gradient-boosting backends execute their fit and predict paths (quant-ml-model-library-selection, wave 6).

The lightgbm, xgboost and scikit-learn GradientBoosting branches of ``_fit_gbm_backend`` were only ever
exercised for their missing-package substitution. These tests install fake modules that implement the
fit / predict_proba / classes_ / feature_importances_ surface the code uses, record what each fit received
and check the probabilities and importances that come back. No network, no real packages.
"""

from __future__ import annotations

import sys
import types

import numpy as np
import pandas as pd
import pytest

from showme.engine.services import ml_signals
from showme.engine.services.ml_signals import fit_predict, make_features

NAMES = ["ret_1", "ret_5", "vol_10"]


def _xy(n: int = 300, seed: int = 4) -> tuple[np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    X = rng.normal(size=(n, len(NAMES)))
    y = (X[:, 0] + 0.2 * rng.normal(size=n) > 0).astype(float)
    return X, y


class _FakeBooster:
    """Learns the sign of the first feature; probabilities move with it so a wrong column is visible."""

    instances: list["_FakeBooster"] = []

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.fit_X: np.ndarray | None = None
        self.fit_y: np.ndarray | None = None
        _FakeBooster.instances.append(self)

    def fit(self, X, y):
        self.fit_X = np.asarray(X)
        self.fit_y = np.asarray(y)
        self.classes_ = np.array([0, 1])
        self.feature_importances_ = np.array([3.0, 1.0, 0.0])
        return self

    def predict_proba(self, X):
        p = np.where(np.asarray(X)[:, 0] > 0, 0.8, 0.2)
        return np.column_stack([1.0 - p, p])


def _install(monkeypatch: pytest.MonkeyPatch, module: str, cls_name: str, cls: type) -> None:
    mod = types.ModuleType(module)
    setattr(mod, cls_name, cls)
    monkeypatch.setitem(sys.modules, module, mod)


def _sklearn_gb(monkeypatch: pytest.MonkeyPatch, cls: type) -> None:
    ensemble = types.ModuleType("sklearn.ensemble")
    ensemble.GradientBoostingClassifier = cls
    root = types.ModuleType("sklearn")
    monkeypatch.setitem(sys.modules, "sklearn", root)
    monkeypatch.setitem(sys.modules, "sklearn.ensemble", ensemble)


class _FakeLGBM(_FakeBooster):
    instances: list["_FakeLGBM"] = []

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        _FakeLGBM.instances.append(self)


class _FakeXGB(_FakeBooster):
    instances: list["_FakeXGB"] = []

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        _FakeXGB.instances.append(self)


class _FakeSkGB(_FakeBooster):
    instances: list["_FakeSkGB"] = []

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        _FakeSkGB.instances.append(self)


@pytest.fixture(autouse=True)
def _reset_instances():
    for cls in (_FakeLGBM, _FakeXGB, _FakeSkGB):
        cls.instances = []
    yield


def _assert_fitted(fit, X, y, expected_backend: str) -> None:
    assert fit.backend == expected_backend
    p = fit.proba(X)
    assert p.shape == (len(X),)
    assert np.all((p >= 0) & (p <= 1))
    # The fake learned the sign of feature 0, so the probabilities must follow it.
    assert np.array_equal(p > 0.5, X[:, 0] > 0)
    assert set(fit.importance) == set(NAMES)
    assert fit.importance["ret_1"] > fit.importance["vol_10"]


def test_lightgbm_fit_and_predict_path_runs(monkeypatch: pytest.MonkeyPatch) -> None:
    _install(monkeypatch, "lightgbm", "LGBMClassifier", _FakeLGBM)
    X, y = _xy()
    fit = ml_signals._fit_gbm(X, y, NAMES, {}, preferred="lightgbm")
    _assert_fitted(fit, X, y, "lightgbm")
    model = _FakeLGBM.instances[-1]
    assert model.kwargs == {"n_estimators": 200, "max_depth": 5, "num_leaves": 15, "learning_rate": 0.05, "verbose": -1}
    assert np.array_equal(model.fit_y, y.astype(int))
    assert np.array_equal(model.fit_X, X)


def test_xgboost_fit_and_predict_path_runs(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(sys.modules, "lightgbm", None)  # lightgbm absent: xgboost is the first real backend
    _install(monkeypatch, "xgboost", "XGBClassifier", _FakeXGB)
    X, y = _xy()
    fit = ml_signals._fit_gbm(X, y, NAMES, {"max_depth": 4}, preferred="xgboost")
    _assert_fitted(fit, X, y, "xgboost")
    model = _FakeXGB.instances[-1]
    assert model.kwargs == {"n_estimators": 200, "max_depth": 4, "learning_rate": 0.05, "eval_metric": "logloss"}


def test_sklearn_gradient_boosting_fit_and_predict_path_runs(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(sys.modules, "lightgbm", None)
    monkeypatch.setitem(sys.modules, "xgboost", None)
    _sklearn_gb(monkeypatch, _FakeSkGB)
    X, y = _xy()
    fit = ml_signals._fit_gbm(X, y, NAMES, {}, preferred="sklearn_gb")
    _assert_fitted(fit, X, y, "sklearn_gb")
    model = _FakeSkGB.instances[-1]
    assert model.kwargs == {"n_estimators": 200, "max_depth": 3, "learning_rate": 0.05}
    assert np.array_equal(model.fit_y, y.astype(int))


def test_chain_falls_back_from_a_missing_lightgbm_to_xgboost(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(sys.modules, "lightgbm", None)
    _install(monkeypatch, "xgboost", "XGBClassifier", _FakeXGB)
    X, y = _xy()
    fit = ml_signals._fit_gbm(X, y, NAMES, {}, preferred="lightgbm")
    _assert_fitted(fit, X, y, "xgboost")


def test_chain_reaches_sklearn_then_numpy_when_no_package_is_installed(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("lightgbm", "xgboost", "sklearn", "sklearn.ensemble"):
        monkeypatch.setitem(sys.modules, name, None)
    X, y = _xy()
    fit = ml_signals._fit_gbm(X, y, NAMES, {}, preferred="lightgbm")
    assert fit.backend == "gbm_numpy"
    assert fit.proba(X).shape == (len(X),)


def test_a_fit_that_raises_moves_to_the_next_backend(monkeypatch: pytest.MonkeyPatch) -> None:
    class Broken(_FakeLGBM):
        def fit(self, X, y):
            raise RuntimeError("boom")

    _install(monkeypatch, "lightgbm", "LGBMClassifier", Broken)
    _install(monkeypatch, "xgboost", "XGBClassifier", _FakeXGB)
    X, y = _xy()
    fit = ml_signals._fit_gbm(X, y, NAMES, {}, preferred="lightgbm")
    assert fit.backend == "xgboost"


def _walk(n: int = 420, seed: int = 9) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100 * np.exp(np.cumsum(rng.normal(0.0, 0.01, n)))
    idx = pd.bdate_range("2021-01-04", periods=n)
    return pd.DataFrame(
        {"open": close, "high": close * 1.005, "low": close * 0.995, "close": close,
         "volume": rng.integers(1_000, 5_000, n).astype(float)},
        index=idx,
    )


def test_fit_predict_runs_the_requested_lightgbm_model_and_reports_it_ran(monkeypatch: pytest.MonkeyPatch) -> None:
    _install(monkeypatch, "lightgbm", "LGBMClassifier", _FakeLGBM)
    monkeypatch.setitem(sys.modules, "xgboost", None)
    feats = make_features(_walk(), horizon=1)
    report = fit_predict(feats, model_family="lightgbm", horizon=1)
    assert "error" not in report
    requested = report["requested_model"]
    assert requested["requested"] == "lightgbm"
    assert requested["ran"] is True
    assert requested["backend"] == "lightgbm"
    assert requested["reason"] is None
    assert _FakeLGBM.instances, "the lightgbm fit path must have run in the walk-forward folds"
