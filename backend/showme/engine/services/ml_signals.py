"""ML signal classifier — next-N-day direction prediction.

Feature stack: returns lags, RSI, MACD, ATR, Bollinger %B, volume z-score,
day-of-week one-hot. Target: sign of N-day forward return.

Backend chain: LightGBM → XGBoost → sklearn GradientBoosting → NumPy linear
probability model (lstsq, thresholded at 0.5). Falls through gracefully so the
function works on any environment; the backend that ran is always reported.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd


_NON_FEATURE_COLUMNS = ("target", "fwd_ret_1")
_SIGNAL_BY_DIRECTION = {"up": "long_bias", "down": "short_bias", "flat": "neutral"}


def _rsi(close: pd.Series, period: int = 14) -> pd.Series:
    delta = close.diff()
    gain = delta.clip(lower=0).ewm(alpha=1/period, adjust=False).mean()
    loss = -delta.clip(upper=0).ewm(alpha=1/period, adjust=False).mean()
    rs = gain / loss.replace(0, np.nan)
    rsi = 100 - (100 / (1 + rs))
    return rsi.where(
        ~(loss == 0.0),
        np.where(gain > 0.0, 100.0, 50.0)
    )


def _macd(close: pd.Series) -> pd.DataFrame:
    fast = close.ewm(span=12, adjust=False).mean()
    slow = close.ewm(span=26, adjust=False).mean()
    line = fast - slow
    sig = line.ewm(span=9, adjust=False).mean()
    return pd.DataFrame({"macd_line": line, "macd_signal": sig,
                          "macd_hist": line - sig})


def _atr(df: pd.DataFrame, period: int = 14) -> pd.Series:
    h, l, c = df["high"], df["low"], df["close"]
    tr = pd.concat([(h - l), (h - c.shift()).abs(), (l - c.shift()).abs()], axis=1).max(axis=1)
    return tr.ewm(alpha=1/period, adjust=False).mean()


def _bb_pct(close: pd.Series, period: int = 20, std: float = 2.0) -> pd.Series:
    mid = close.rolling(period).mean()
    sd = close.rolling(period).std(ddof=0)
    upper = mid + std * sd
    lower = mid - std * sd
    return (close - lower) / (upper - lower)


def make_features(df: pd.DataFrame, horizon: int = 1) -> pd.DataFrame:
    """Feature matrix plus labels. The newest bars have no forward label yet
    (``target`` is NaN there) but are kept so the latest bar can be scored."""
    f = pd.DataFrame(index=df.index)
    f["ret_1"] = df["close"].pct_change(1)
    f["ret_3"] = df["close"].pct_change(3)
    f["ret_5"] = df["close"].pct_change(5)
    f["ret_10"] = df["close"].pct_change(10)
    f["rsi_14"] = _rsi(df["close"], 14)
    macd = _macd(df["close"])
    f = pd.concat([f, macd], axis=1)
    f["atr_14"] = _atr(df, 14)
    f["bb_pct"] = _bb_pct(df["close"])
    if "volume" in df.columns:
        vol = df["volume"]
        f["vol_z"] = (vol - vol.rolling(20).mean()) / (vol.rolling(20).std(ddof=0) + 1e-9)
    if hasattr(df.index, "dayofweek"):
        f["dow"] = df.index.dayofweek
    # Target: sign of forward N-bar return
    fwd = df["close"].pct_change(horizon).shift(-horizon)
    f["target"] = np.sign(fwd)
    # Realised return over the NEXT bar (t -> t+1): the P&L of a position
    # decided at the close of bar t. Kept out of the feature matrix.
    f["fwd_ret_1"] = df["close"].pct_change().shift(-1)
    feature_cols = [c for c in f.columns if c not in _NON_FEATURE_COLUMNS]
    return f.dropna(subset=feature_cols)


def _oos_sharpe(positions: np.ndarray, realised_next: pd.Series) -> float:
    """Annualised Sharpe of out-of-sample positions times next-bar returns."""
    strat = pd.Series(np.asarray(positions, dtype=float) * realised_next.to_numpy(dtype=float))
    if len(strat) < 2:
        return float("nan")
    sd = float(strat.std())
    if not np.isfinite(sd) or sd == 0.0:
        return float("nan")
    return float(strat.mean() / sd * (252 ** 0.5))


def _wilson_interval(successes: int, n: int, z: float = 1.959963984540054) -> list[float] | None:
    """Wilson score interval for a proportion, clipped to [0, 1]. None when n is 0."""
    if n <= 0:
        return None
    p = successes / n
    denom = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / denom
    half = z * ((p * (1 - p) / n + z * z / (4 * n * n)) ** 0.5) / denom
    return [float(max(0.0, centre - half)), float(min(1.0, centre + half))]


def _proba_score(model: Any, X_latest: pd.DataFrame) -> float | None:
    """Signed directional score in [-1, 1] from a fitted classifier's probabilities.

    Three-class models (-1, 0, +1) score P(up) - P(down). Binary models (0/1 labels)
    score 2 * P(up) - 1. Returns None when the backend exposes no probabilities.
    """
    try:
        proba = np.asarray(model.predict_proba(X_latest), dtype=float)[0]
        classes = [float(c) for c in np.asarray(model.classes_).reshape(-1)]
    except Exception:
        return None
    if 1.0 in classes and -1.0 in classes:
        p_up = float(proba[classes.index(1.0)])
        p_down = float(proba[classes.index(-1.0)])
        return p_up - p_down
    if 1.0 in classes and 0.0 in classes:
        return 2.0 * float(proba[classes.index(1.0)]) - 1.0
    return None


def _finite_or_none(value: float | None) -> float | None:
    if value is None or not np.isfinite(value):
        return None
    return float(value)


def _direction_label(value: float) -> str:
    if value > 0:
        return "up"
    if value < 0:
        return "down"
    return "flat"


def fit_predict(features: pd.DataFrame) -> dict[str, Any]:
    """Train a classifier on the labelled rows (first 70%) and report metrics.

    The latest prediction is made from the newest bar with the same model.
    The signal is derived from that prediction; accuracy is reported separately.
    """
    labelled = features.loc[features["target"].notna()]
    n = len(labelled)
    if n < 100:
        return {"error": "need at least 100 rows"}
    y = labelled["target"]
    X = labelled.drop(columns=list(_NON_FEATURE_COLUMNS))
    X_latest = features.drop(columns=list(_NON_FEATURE_COLUMNS)).iloc[[-1]]
    split = int(n * 0.7)
    X_train, X_test = X.iloc[:split], X.iloc[split:]
    y_train, y_test = y.iloc[:split], y.iloc[split:]

    pred_test = None
    pred_latest = None
    latest_score: float | None = None
    feat_imp: dict[str, float] = {}
    backend = "logistic"
    try:
        import lightgbm as lgb  # type: ignore
        m = lgb.LGBMClassifier(n_estimators=200, max_depth=5, num_leaves=15,
                                 learning_rate=0.05, verbose=-1)
        m.fit(X_train, y_train)
        pred_test = m.predict(X_test)
        pred_latest = m.predict(X_latest)
        latest_score = _proba_score(m, X_latest)
        feat_imp = dict(zip(X.columns, m.feature_importances_.tolist()))
        backend = "lightgbm"
    except Exception:
        pass
    if pred_test is None:
        try:
            import xgboost as xgb  # type: ignore
            m = xgb.XGBClassifier(n_estimators=200, max_depth=5, learning_rate=0.05,
                                    use_label_encoder=False, eval_metric="logloss")
            # Binary fallbacks train on non-flat labels only: a flat bar is neither up nor down,
            # so folding it into one class would bias every score in that direction.
            nz = y_train.to_numpy() != 0
            m.fit(X_train[nz], (y_train.to_numpy()[nz] > 0).astype(int))
            # xgboost labels were 0/1 (down vs up): map to a signed position.
            pred_test = np.where(np.asarray(m.predict(X_test), dtype=float) > 0.5, 1, -1)
            pred_latest = np.where(np.asarray(m.predict(X_latest), dtype=float) > 0.5, 1, -1)
            latest_score = _proba_score(m, X_latest)
            feat_imp = dict(zip(X.columns, m.feature_importances_.tolist()))
            backend = "xgboost"
        except Exception:
            pass
    if pred_test is None:
        try:
            from sklearn.ensemble import GradientBoostingClassifier  # type: ignore
            m = GradientBoostingClassifier(n_estimators=200, max_depth=3, learning_rate=0.05)
            nz = y_train.to_numpy() != 0
            m.fit(X_train[nz], y_train.to_numpy()[nz])
            pred_test = m.predict(X_test)
            pred_latest = m.predict(X_latest)
            latest_score = _proba_score(m, X_latest)
            feat_imp = dict(zip(X.columns, m.feature_importances_.tolist()))
            backend = "sklearn_gb"
        except Exception:
            pass
    if pred_test is None:
        # Linear probability baseline (pure NumPy). Features are standardised on
        # the training slice so |coefficient| is comparable across units; the
        # affine change leaves OLS predictions unchanged.
        mu = X_train.mean()
        sd = X_train.std(ddof=0).replace(0.0, 1.0).fillna(1.0)

        def _standardise(frame: pd.DataFrame) -> np.ndarray:
            return ((frame - mu) / sd).to_numpy(dtype=float)

        nz = y_train.to_numpy() != 0
        Z_train = _standardise(X_train)[nz]
        yt = (y_train.to_numpy()[nz] > 0).astype(float)
        Zt = np.column_stack([np.ones(len(Z_train)), Z_train])
        try:
            beta, *_ = np.linalg.lstsq(Zt, yt, rcond=None)
            Ztest_aug = np.column_stack([np.ones(len(X_test)), _standardise(X_test)])
            pred_test = np.where(Ztest_aug @ beta > 0.5, 1, -1)
            latest_aug = np.column_stack([np.ones(len(X_latest)), _standardise(X_latest)])
            pred_latest = np.where(latest_aug @ beta > 0.5, 1, -1)
            # Linear probability output mapped to (-1, 1) without changing its order.
            latest_score = float(np.tanh(2.0 * (float((latest_aug @ beta).reshape(-1)[0]) - 0.5)))
            feat_imp = dict(zip(X.columns, np.abs(beta[1:]).tolist()))
            backend = "lstsq_linear_probability"
        except Exception:
            return {"error": "no ML backend available"}

    pred_test = np.asarray(pred_test).astype(int)
    actual = y_test.values
    # Accuracy ignoring zeros
    mask = actual != 0
    scored = int(mask.sum())
    correct = int((pred_test[mask] == actual[mask]).sum())
    acc = float(correct / scored) if scored else float("nan")
    # Reference points for reading the accuracy: always-long share of up labels
    # among the scored rows, and a 95% interval (test set is small).
    baseline_long = float((actual[mask] == 1).mean()) if scored else float("nan")
    ci95 = _wilson_interval(correct, scored) if scored else None
    # Strategy: out-of-sample position decided at bar t's close, earning the
    # realised t -> t+1 return. In-sample fitted values are never used.
    sharpe = _oos_sharpe(pred_test, labelled["fwd_ret_1"].iloc[split:])
    latest_value = int(np.sign(float(np.asarray(pred_latest, dtype=float).reshape(-1)[0])))
    direction = _direction_label(latest_value)
    last_index = features.index[-1]
    return {
        "backend": backend,
        "test_accuracy": acc,
        "test_samples": int(len(actual)),
        "scored_samples": scored,
        "test_baseline_always_long_accuracy": baseline_long,
        "test_accuracy_ci95": ci95,
        "feature_importance": dict(sorted(feat_imp.items(), key=lambda kv: -kv[1])[:15]),
        "strategy_sharpe": sharpe,
        "latest_prediction": direction,
        "latest_prediction_value": latest_value,
        "latest_bar": last_index.isoformat() if hasattr(last_index, "isoformat") else str(last_index),
        "signal": _SIGNAL_BY_DIRECTION[direction],
        "labelled_samples": n,
        "latest_score": _finite_or_none(latest_score),
    }
