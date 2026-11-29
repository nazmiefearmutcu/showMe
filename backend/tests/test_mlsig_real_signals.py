"""MLSIG strategy-Sharpe honesty tests (MLSIG#1), updated for purged walk-forward.

The strategy Sharpe must be scored with out-of-sample positions times the
realised next-bar return. The pre-fix code used in-sample predictions times
the sign of an N-bar forward return, which manufactures an edge on pure noise.

No network: the ML packages are blocked so the NumPy zoo runs deterministically,
and xgboost is replaced by an inline fake where needed.
"""

from __future__ import annotations

import sys
import types
from typing import Any

import numpy as np
import pandas as pd
import pytest

from showme.engine.services.ml_signals import fit_predict, make_features, walk_forward_blocks


@pytest.fixture()
def no_ml_backends(monkeypatch: pytest.MonkeyPatch) -> None:
    """Block the optional tree packages so only the NumPy zoo runs."""
    for name in ("lightgbm", "xgboost", "sklearn", "sklearn.ensemble"):
        monkeypatch.setitem(sys.modules, name, None)


def _random_walk_ohlcv(n: int = 900, seed: int = 7) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100.0 * np.exp(np.cumsum(rng.normal(0.0002, 0.01, n)))
    high = close * (1 + np.abs(rng.normal(0, 0.004, n)))
    low = close * (1 - np.abs(rng.normal(0, 0.004, n)))
    volume = rng.integers(1_000, 5_000, n).astype(float)
    idx = pd.bdate_range("2021-01-01", periods=n)
    return pd.DataFrame(
        {"open": close, "high": high, "low": low, "close": close, "volume": volume},
        index=idx,
    )


def test_strategy_sharpe_uses_oos_positions_times_next_bar_returns(no_ml_backends: None) -> None:
    """The reported Sharpe equals the Sharpe of the walk-forward OOS positions times the
    realised t -> t+1 return. Pre-fix: in-sample fitted values times a forward return."""
    df = _random_walk_ohlcv()
    horizon = 5
    features = make_features(df, horizon=horizon)
    report = fit_predict(features, model_family="ridge", horizon=horizon)

    labelled = features.loc[features["target"].notna()]
    fwd1 = df["close"].pct_change().shift(-1).reindex(labelled.index).to_numpy(dtype=float)
    index_pos = {ts.isoformat(): i for i, ts in enumerate(labelled.index)}
    rows = report["predictions"]
    idx = np.array([index_pos[r["time"]] for r in rows])
    positions = np.array([r["position"] for r in rows], dtype=float)
    strat = pd.Series(positions * fwd1[idx])
    expected = float(strat.mean() / strat.std() * (252 ** 0.5))

    assert report["backend"] == "ridge_numpy"
    assert report["strategy_sharpe"] == pytest.approx(expected, rel=1e-9, abs=1e-9)
    # Every position is an OOS row: the first one starts at the first walk-forward block.
    assert idx.min() == walk_forward_blocks(len(labelled), 0.7, 4)[0][0]


def test_random_walk_has_no_manufactured_edge(no_ml_backends: None) -> None:
    """A pure random walk has no edge; the honest OOS Sharpe stays near zero."""
    df = _random_walk_ohlcv(n=1200, seed=11)
    report = fit_predict(make_features(df, horizon=5), horizon=5)
    assert report["strategy_sharpe"] is not None
    assert abs(report["strategy_sharpe"]) < 1.5, report["strategy_sharpe"]


def test_xgboost_positions_are_signed_not_zero_one(monkeypatch: pytest.MonkeyPatch) -> None:
    """xgboost predicts P(up) = 0 for every row; that must map to a short position,
    not to 'no position'. With every OOS prediction short, accuracy equals the share of
    down labels among non-zero OOS labels."""

    class _FakeXGBClassifier:
        def __init__(self, **_kwargs: Any) -> None:
            self.feature_importances_ = np.ones(1)
            self.classes_ = np.array([0, 1])

        def fit(self, X: Any, _y: Any) -> None:
            self.feature_importances_ = np.ones(X.shape[1])

        def predict_proba(self, X: Any) -> np.ndarray:
            return np.column_stack([np.ones(len(X)), np.zeros(len(X))])

    fake = types.ModuleType("xgboost")
    fake.XGBClassifier = _FakeXGBClassifier  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "lightgbm", None)
    monkeypatch.setitem(sys.modules, "xgboost", fake)

    features = make_features(_random_walk_ohlcv(n=600, seed=5), horizon=1)
    labelled = features.loc[features["target"].notna()]
    report = fit_predict(features, model_family="xgboost", horizon=1)

    assert report["backend"] == "xgboost"
    split = walk_forward_blocks(len(labelled), 0.7, 4)[0][0]
    y_oos = labelled["target"].iloc[split:]
    nonzero = y_oos[y_oos != 0]
    assert report["test_accuracy"] == pytest.approx(float((nonzero == -1).mean()))
