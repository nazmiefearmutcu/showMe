"""Adversarial review fixes for the quant02 wave-5 ML signal work. No network.

Covers: zero (no-move / no-setup) labels are not trained on as "down"; the Bollinger label is a
forward target; the universe signal table purges with its signal horizon; a labelled set with
only zero rows never produces a NaN log-loss.
"""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from showme.engine.quantlab import labels as lab
from showme.engine.quantlab import signals
from showme.engine.services import ml_signals as ms


def _price_frame(n: int = 420, seed: int = 7) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100.0 * np.exp(np.cumsum(rng.normal(0.0004, 0.01, size=n)))
    idx = pd.date_range("2022-01-03", periods=n, freq="D", tz="UTC")
    return pd.DataFrame({"open": close, "high": close * 1.01, "low": close * 0.99,
                         "close": close, "volume": np.full(n, 1e6)}, index=idx)


def test_zero_labels_are_excluded_from_training_and_balance() -> None:
    """A mean-reversion style label is mostly zero (no setup). Those rows must not count as 'down'."""
    rng = np.random.default_rng(3)
    n = 400
    target = np.zeros(n)
    active = rng.choice(n, size=200, replace=False)
    target[active] = np.where(rng.random(200) < 0.5, 1.0, -1.0)
    features = pd.DataFrame(
        {"ret_1": rng.normal(size=n), "target": target, "fwd_ret_1": rng.normal(size=n) * 0.01},
        index=pd.date_range("2020-01-01", periods=n, freq="D"),
    )
    report = ms.fit_predict(features, horizon=1)
    balance = report["class_balance"]
    # Only the 200 active rows are labelled up or down; zeros are not a class.
    assert balance["rows"] == 200
    assert balance["neutral_rows"] == n - 200
    up = int(np.sum(target[active] > 0))
    assert balance["up_share"] == pytest.approx(up / 200, abs=1e-6)


def test_logloss_ignores_zero_label_rows() -> None:
    n = 6
    prob = np.array([0.9, 0.9, 0.1, 0.1, 0.5, 0.5])
    y = np.array([1.0, 0.0, -1.0, 0.0, 0.0, 0.0])
    y01 = np.where(y == 0, np.nan, (y > 0).astype(float))
    fwd = np.zeros(n)
    metrics = ms._score(prob, np.arange(n), y, y01, fwd)
    # Only rows 0 and 2 have a class; both are predicted correctly at 0.9 / 0.1.
    expected = -(np.log(0.9) + np.log(0.9))  # row 0 is up (y01=1) and row 2 is down (y01=0)
    assert metrics["oos_logloss"] == pytest.approx(expected / 2, rel=1e-6)


def test_too_few_nonzero_labels_is_an_error_not_a_zero_model() -> None:
    rng = np.random.default_rng(5)
    n = 400
    target = np.zeros(n)
    target[:30] = 1.0
    features = pd.DataFrame(
        {"ret_1": rng.normal(size=n), "target": target, "fwd_ret_1": rng.normal(size=n) * 0.01},
        index=pd.date_range("2020-01-01", periods=n, freq="D"),
    )
    report = ms.fit_predict(features, horizon=1)
    assert "error" in report and "up or down class" in report["error"]


def test_logloss_is_none_when_no_row_has_a_class() -> None:
    n = 4
    y = np.zeros(n)
    y01 = np.full(n, np.nan)
    metrics = ms._score(np.full(n, 0.5), np.arange(n), y, y01, np.zeros(n))
    assert metrics["oos_logloss"] is None


def test_bollinger_target_is_the_band_position_ahead() -> None:
    df = _price_frame()
    target, info = ms.label_series(df["close"], "bollinger", 5, k_sigma=2.0)
    raw = lab.bollinger_labels(df["close"].astype(float).tolist(), window=5, k_sigma=2.0).labels
    raw_s = pd.Series([np.nan if v is None else float(v) for v in raw], index=df.index)
    expected = raw_s.shift(-5)
    pd.testing.assert_series_equal(target, expected, check_names=False)
    assert info["purge_bars"] == 5
    # The last `horizon` rows have no forward band position yet.
    assert target.tail(5).isna().all()


def test_universe_signal_row_purges_with_the_signal_horizon(monkeypatch: pytest.MonkeyPatch) -> None:
    """build_row must pass its signal horizon to fit_predict so the purge covers the label."""
    seen: dict[str, object] = {}
    real = signals.fit_predict

    def spy(features, **kwargs):
        seen.update(kwargs)
        return real(features, **kwargs)

    monkeypatch.setattr(signals, "fit_predict", spy)
    df = _price_frame()
    row = signals.build_row("TEST", df, horizon=5, interval="1d", now=df.index[-1].to_pydatetime())
    assert seen.get("horizon") == 5
    assert row["status"] in ("ok", "model_unavailable", "insufficient_history")


def test_random_forest_request_reports_numpy_substitution(monkeypatch: pytest.MonkeyPatch) -> None:
    """Without scikit-learn a random_forest request runs the NumPy forest, and the report must say so."""
    import sys

    monkeypatch.setitem(sys.modules, "sklearn", None)
    monkeypatch.setitem(sys.modules, "sklearn.ensemble", None)
    rng = np.random.default_rng(11)
    n = 300
    X = rng.normal(size=n)
    target = np.where(X + rng.normal(scale=0.8, size=n) > 0, 1.0, -1.0)
    features = pd.DataFrame(
        {"ret_1": X, "target": target, "fwd_ret_1": rng.normal(size=n) * 0.01},
        index=pd.date_range("2020-01-01", periods=n, freq="D"),
    )
    report = ms.fit_predict(features, model_family="random_forest", horizon=1)
    requested = report["requested_model"]
    assert requested["requested"] == "random_forest"
    assert requested["backend"] == "random_forest_numpy"
    assert requested["ran"] is False
    assert "random_forest_numpy" in requested["reason"]
