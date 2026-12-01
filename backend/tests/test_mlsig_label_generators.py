"""MLSIG label generators (quant-ml-label-generators, wave 5).

Fixed-horizon, mean-reversion, trend-scanning and Bollinger labels feed the classifier.
Each sets the purge length to its own horizon, and the class balance is reported with a
warning when either class is under 10 percent. No network: the NumPy zoo only.
"""

from __future__ import annotations

import sys

import numpy as np
import pandas as pd
import pytest

from showme.engine.functions.portfolio import mlsig
from showme.engine.services.ml_signals import (
    LABEL_TYPES,
    class_balance,
    fit_predict,
    label_series,
    make_features,
)


@pytest.fixture()
def no_ml_backends(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("lightgbm", "xgboost", "sklearn", "sklearn.ensemble"):
        monkeypatch.setitem(sys.modules, name, None)


def _ohlcv(n: int = 400, seed: int = 3) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100.0 * np.exp(np.cumsum(rng.normal(0.0001, 0.012, n)))
    idx = pd.bdate_range("2020-01-01", periods=n)
    return pd.DataFrame(
        {"open": close, "high": close * 1.005, "low": close * 0.995, "close": close,
         "volume": rng.integers(1_000, 5_000, n).astype(float)},
        index=idx,
    )


@pytest.mark.parametrize("label_type", ["fixed_horizon", "mean_reversion", "trend_scanning", "bollinger"])
def test_label_series_values_and_purge(label_type: str) -> None:
    df = _ohlcv()
    target, info = label_series(df["close"], label_type, 10, threshold=0.001, k_sigma=2.0)
    assert len(target) == len(df)
    observed = set(target.dropna().unique().tolist())
    assert observed <= {-1.0, 0.0, 1.0}
    assert info["label_type"] == label_type
    # The purge length comes from the generator: the horizon for forward labels and the window for
    # Bollinger, so the purge can never be shorter than the label overlap.
    assert info["purge_bars"] == info["horizon"] == 10


def test_fixed_horizon_threshold_creates_flat_labels() -> None:
    df = _ohlcv()
    target, _ = label_series(df["close"], "fixed_horizon", 5, threshold=0.05)
    assert (target.dropna() == 0).any(), "a wide threshold must label some bars flat"
    zero_threshold, _ = label_series(df["close"], "fixed_horizon", 5, threshold=0.0)
    assert not (zero_threshold.dropna() == 0).any()


def test_label_series_rejects_unknown_type() -> None:
    with pytest.raises(ValueError):
        label_series(_ohlcv()["close"], "regression_return", 5)


def test_label_types_declared_and_built() -> None:
    assert LABEL_TYPES[0] == "binary_updown"
    assert set(LABEL_TYPES) == {"binary_updown", "fixed_horizon", "mean_reversion", "trend_scanning", "bollinger"}
    assert set(mlsig.IMPLEMENTED_LABELS) == set(LABEL_TYPES)


@pytest.mark.parametrize("label_type", list(LABEL_TYPES))
def test_make_features_builds_each_label(label_type: str) -> None:
    df = _ohlcv()
    feats = make_features(df, horizon=10, label_type=label_type, label_threshold=0.001, label_k_sigma=2.0)
    info = feats.attrs["label"]
    assert info["label_type"] == label_type
    assert info["purge_bars"] >= 1
    assert feats["target"].notna().sum() > 50
    assert "fwd_ret_1" in feats.columns and "target" in feats.columns


def test_binary_updown_keeps_sign_of_forward_return() -> None:
    df = _ohlcv()
    feats = make_features(df, horizon=5)
    fwd = df["close"].pct_change(5).shift(-5)
    expected = np.sign(fwd).reindex(feats.index)
    pd.testing.assert_series_equal(feats["target"], expected, check_names=False)
    assert feats.attrs["label"]["purge_bars"] == 5


def test_class_balance_warns_under_ten_percent() -> None:
    y = np.array([1.0] * 5 + [0.0] * 95)
    balance = class_balance(y)
    assert balance["minority_share"] == pytest.approx(0.05)
    assert balance["warning"] and "Class imbalance" in balance["warning"]


def test_class_balance_no_warning_when_balanced() -> None:
    y = np.array([1.0] * 50 + [0.0] * 50)
    balance = class_balance(y)
    assert balance["warning"] is None
    assert balance["up_share"] == pytest.approx(0.5)


def test_class_balance_unknown_when_empty() -> None:
    balance = class_balance(np.array([]))
    assert balance["up_share"] is None and balance["rows"] == 0


def test_fit_predict_reports_class_balance(no_ml_backends: None) -> None:
    df = _ohlcv(n=500)
    feats = make_features(df, horizon=5, label_type="fixed_horizon", label_threshold=0.0)
    report = fit_predict(feats, model_family="ridge", horizon=feats.attrs["label"]["purge_bars"])
    assert "class_balance" in report
    assert report["class_balance"]["rows"] == report["labelled_samples"]


def test_ignored_options_reports_unbuilt_label() -> None:
    rows = mlsig._ignored_options({"label_type": "regression_return"}, {}, "1d")
    label_rows = [r for r in rows if r["option"] == "label_type"]
    assert label_rows and label_rows[0]["used"] == "binary_updown"


def test_built_label_is_not_reported_as_ignored() -> None:
    rows = mlsig._ignored_options({"label_type": "bollinger"}, {}, "1d")
    assert not [r for r in rows if r["option"] == "label_type"]


def test_label_options_read_declared_inputs() -> None:
    opts = mlsig._label_options({"label_threshold": "0.02", "label_k_sigma": "1.5"})
    assert opts == {"label_threshold": 0.02, "label_k_sigma": 1.5}
    assert mlsig._label_type({}) == "binary_updown"


class _FakeYfinance:
    def __init__(self, df: pd.DataFrame) -> None:
        self.df = df

    async def fetch(self, request) -> pd.DataFrame:  # noqa: ANN001 - matches the provider call shape
        return self.df


@pytest.mark.parametrize("label_type", ["fixed_horizon", "mean_reversion", "trend_scanning", "bollinger"])
def test_execute_reports_label_purge_and_class_balance(no_ml_backends: None, label_type: str) -> None:
    import asyncio

    from showme.engine.core.base_function import FunctionDeps

    # Sigma bands are set so each label has both up and down classes on this series. At 2 sigma the
    # mean-reversion and Bollinger labels are zero on every bar here, and the run now reports that.
    k_sigma = {"mean_reversion": 0.8, "bollinger": 1.0}.get(label_type, 2.0)
    deps = FunctionDeps(yfinance=_FakeYfinance(_ohlcv(600)))
    out = asyncio.run(mlsig.MLSIGFunction(deps).execute(
        symbol="AAPL", asset_class="EQUITY", live=True, label_type=label_type,
        label_horizon=5, model_family="ridge", label_threshold=0.0, label_k_sigma=k_sigma,
    ))
    assert out.data["status"] == "ok", out.data.get("reason")
    assert out.data["label"]["label_type"] == label_type
    assert out.data["label"]["purge_bars"] == 5
    # Zero labels are neither class: they are counted apart and never shown as "down".
    balance = out.data["class_balance"]
    assert balance["rows"] + balance["neutral_rows"] == out.data["labelled_samples"]
    assert out.data["latest_bar"]


def test_execute_unbuilt_label_falls_back_to_sign_label(no_ml_backends: None) -> None:
    import asyncio

    from showme.engine.core.base_function import FunctionDeps

    deps = FunctionDeps(yfinance=_FakeYfinance(_ohlcv(600)))
    out = asyncio.run(mlsig.MLSIGFunction(deps).execute(
        symbol="AAPL", asset_class="EQUITY", live=True, label_type="regression_return",
        label_horizon=5, model_family="ridge",
    ))
    assert out.data["status"] == "ok"
    assert out.data["label"]["label_type"] == "binary_updown"
    rows = [r for r in out.data["ignored_options"] if r["option"] == "label_type"]
    assert rows and rows[0]["used"] == "binary_updown"


def test_label_class_warning_is_carried_in_the_label_info_the_report_uses(no_ml_backends: None) -> None:
    """The label generator's all-class warning (neutral class included) is in the label info MLSIG reports.

    The MLSIG handler copies ``features.attrs["label"]`` into the report as ``report["label"]``, and the UI
    reads ``label.label_warnings`` from there, so the under-10-percent warning must be in that dict. A 20-bar
    window lets a 2-sigma band fire on a random walk, so the two tail classes are each a few percent.
    """
    rng = np.random.default_rng(3)
    n = 500
    close = 100 * np.exp(np.cumsum(rng.normal(0.0, 0.01, n)))
    idx = pd.bdate_range("2020-01-01", periods=n)
    df = pd.DataFrame(
        {"open": close, "high": close * 1.005, "low": close * 0.995, "close": close,
         "volume": np.full(n, 1_000.0)},
        index=idx,
    )
    feats = make_features(df, horizon=20, label_type="bollinger", label_k_sigma=2.0)
    label_info = feats.attrs["label"]
    warnings = label_info["label_warnings"]
    assert any("under 10%" in w for w in warnings), warnings
