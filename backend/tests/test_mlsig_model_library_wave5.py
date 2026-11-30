"""MLSIG model library honesty when the gradient-boosting packages are absent (wave 5).

lightgbm, xgboost and scikit-learn are not installed in this environment and may not be added.
The gbm member then runs on its NumPy booster (continuation round 3) and reports that backend,
never a package it did not use. A request for a package that is missing says what ran instead.
No network: the NumPy zoo only.
"""

from __future__ import annotations

import sys

import numpy as np
import pandas as pd
import pytest

from showme.engine.services.ml_signals import ZOO, fit_predict, make_features


@pytest.fixture()
def no_gbm_packages(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("lightgbm", "xgboost", "sklearn", "sklearn.ensemble"):
        monkeypatch.setitem(sys.modules, name, None)


def _ohlcv(n: int = 500, seed: int = 5) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100.0 * np.exp(np.cumsum(rng.normal(0.0002, 0.011, n)))
    idx = pd.bdate_range("2020-01-01", periods=n)
    return pd.DataFrame({"open": close, "high": close * 1.005, "low": close * 0.995, "close": close,
                         "volume": rng.integers(1_000, 5_000, n).astype(float)}, index=idx)


def test_gbm_reports_not_run_with_reason_and_zoo_still_runs(no_gbm_packages: None) -> None:
    feats = make_features(_ohlcv(), horizon=5)
    report = fit_predict(feats, model_family="auto", horizon=5)
    rows = {c["model"]: c for c in report["candidates"]}
    gbm_rows = [c for c in report["candidates"] if c["model"] in ("gbm", "lightgbm", "xgboost")]
    assert gbm_rows, "the gradient-boosting member must still appear in the library"
    for row in gbm_rows:
        assert row["backend"] in (None, "gbm_numpy")  # never a package that did not import
    assert rows["gbm"]["status"] == "ok" and rows["gbm"]["backend"] == "gbm_numpy"
    assert "logistic" in rows and rows["logistic"]["status"] == "ok"
    assert report["selected_model"] in ZOO


def test_explicit_lightgbm_request_falls_back_and_says_so(no_gbm_packages: None) -> None:
    feats = make_features(_ohlcv(), horizon=5)
    report = fit_predict(feats, model_family="lightgbm", horizon=5)
    requested = report.get("requested_model") or {}
    assert requested.get("ran") is False
    assert requested.get("reason")
    # The zoo ran instead, and the selected model is one that actually ran.
    assert report["selected_model"] in ZOO
