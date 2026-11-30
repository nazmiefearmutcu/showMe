"""ML signal classifier — next-N-bar direction prediction with model selection.

Feature stack: returns lags, RSI, MACD, ATR, Bollinger %B, volume z-score,
day-of-week. Target: sign of the N-bar forward return (label horizon N).

Validation is purged walk-forward. The labelled rows are split into an initial
training block (``train_pct``) followed by ``folds`` expanding test blocks. Before
each test block the last ``horizon`` training rows are dropped (the purge), because
their labels look into that block. Every out-of-sample (OOS) number comes from
these blocks; nothing is scored in-sample.

Model zoo (pure NumPy first): logistic (IRLS, L2), ridge and lasso linear
probability models, kNN, a NumPy random forest and a NumPy gradient-boosting model.
When installed, scikit-learn's random forest is preferred, and the gradient-boosting
member uses LightGBM, then XGBoost, then sklearn GradientBoosting, before the NumPy
boosting backend. A package that is missing is skipped with its reason in the
report. Nothing is installed or faked.

Selection: ``oos_logloss`` (lowest mean OOS log-loss) or ``oos_sharpe`` (highest
OOS Sharpe of the model's positions). ``ensemble`` averages the top-k probabilities.
Tuning runs an inner validation on the training block that precedes the first OOS
block, so the tuned parameters never see OOS rows.

The backend that ran is always reported.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Callable

import numpy as np
import pandas as pd

from showme.analytical.forecast import _coordinate_descent
from showme.engine.quantlab.labels import purged_train_mask


_NON_FEATURE_COLUMNS = ("target", "fwd_ret_1")
_SIGNAL_BY_DIRECTION = {"up": "long_bias", "down": "short_bias", "flat": "neutral"}

MIN_LABELLED_ROWS = 100
MIN_TRAIN_ROWS = 60
MIN_BLOCK_ROWS = 20
RANDOM_SEED = 0  # same seed BTUNE uses for its random search

ZOO: tuple[str, ...] = ("logistic", "ridge", "lasso", "knn", "random_forest", "gbm")
ENSEMBLE_NAME = "ensemble_top_k"
SELECTION_RULES: tuple[str, ...] = ("oos_logloss", "oos_sharpe")
REQUESTABLE_FAMILIES: tuple[str, ...] = (
    "auto", "ensemble", "logistic_l2", "logistic", "ridge", "lasso", "knn",
    "random_forest", "lightgbm", "xgboost",
)
# Requested family -> zoo member. lightgbm and xgboost are preferred backends of the gbm member.
# The backend a request names. A different backend that runs instead is a substitution.
_REQUESTED_BACKEND: dict[str, str] = {
    "lightgbm": "lightgbm", "xgboost": "xgboost", "random_forest": "random_forest_sklearn",
}
_FAMILY_TO_ZOO: dict[str, str] = {
    "logistic_l2": "logistic", "logistic": "logistic", "ridge": "ridge", "lasso": "lasso",
    "knn": "knn", "random_forest": "random_forest", "lightgbm": "gbm", "xgboost": "gbm",
}
_DEFAULT_HP: dict[str, dict[str, Any]] = {
    "logistic": {"l2": 1.0},
    "ridge": {"alpha": 1.0},
    "lasso": {"alpha": 0.01},
    "knn": {"k": 15},
    "random_forest": {},
    "gbm": {},
}
# Tuning grids for the members that have a regularisation or neighbourhood knob.
# Tree members are tuned on their depth or leaf-size knob; the report says so per candidate.
ML_TUNE_GRIDS: dict[str, dict[str, list[float]]] = {
    "logistic": {"l2": [0.01, 0.1, 1.0, 10.0]},
    "ridge": {"alpha": [0.1, 1.0, 10.0, 100.0]},
    "lasso": {"alpha": [0.001, 0.01, 0.1]},
    "knn": {"k": [5, 15, 30, 60]},
    "random_forest": {"min_samples_leaf": [5, 20, 50]},
    "gbm": {"max_depth": [3, 5]},
}
_BACKEND_NAMES = {
    "logistic": "logistic_numpy",
    "ridge": "ridge_numpy",
    "lasso": "lasso_numpy",
    "knn": "knn_numpy",
    "random_forest": "random_forest_sklearn",
    "random_forest_numpy": "random_forest_numpy",
    "gbm_numpy": "gbm_numpy",
}
_GBM_CHAIN = ("lightgbm", "xgboost", "sklearn_gb", "gbm_numpy")


class _Unavailable(RuntimeError):
    """A model cannot run on this data or in this environment; the reason is the message."""


@dataclass
class _Fit:
    backend: str
    proba: Callable[[np.ndarray], np.ndarray]
    importance: dict[str, float] = field(default_factory=dict)


@dataclass
class _Candidate:
    family: str
    status: str = "not_run"
    reason: str | None = None
    backend: str | None = None
    hp: dict[str, Any] = field(default_factory=dict)
    tuned: bool = False
    tuning_trials: int = 0
    oos_prob: np.ndarray | None = None
    train_logloss: float | None = None
    train_accuracy: float | None = None
    latest_prob: float | None = None
    importance: dict[str, float] = field(default_factory=dict)
    metrics: dict[str, Any] = field(default_factory=dict)
    members: list[str] | None = None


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


LABEL_TYPES: tuple[str, ...] = (
    "binary_updown", "fixed_horizon", "mean_reversion", "trend_scanning", "bollinger",
)
MIN_CLASS_SHARE = 0.10  # a class under this share of labelled rows is flagged


def label_series(
    close: pd.Series,
    label_type: str,
    horizon: int,
    *,
    threshold: float = 0.0,
    k_sigma: float = 2.0,
) -> tuple[pd.Series, dict[str, Any]]:
    """Target series from a label generator in ``showme.engine.quantlab.labels``.

    Labels are +1, -1 or 0 per bar (None before the label's first full window, mapped to NaN).
    The returned info carries the generator's horizon and purge length, so the walk-forward
    purge is set from the label rather than assumed. Raises ``labels.LabelError`` on bad inputs.
    """
    from showme.engine.quantlab import labels as lab

    values = close.astype(float).tolist()
    if label_type == "fixed_horizon":
        res = lab.fixed_horizon_labels(values, horizon=horizon, threshold=threshold)
    elif label_type == "mean_reversion":
        res = lab.mean_reversion_labels(values, window=horizon, k_sigma=k_sigma)
    elif label_type == "trend_scanning":
        res = lab.trend_scanning_labels(values, window_min=min(5, horizon), window_max=horizon)
    elif label_type == "bollinger":
        res = lab.bollinger_labels(values, window=horizon, k_sigma=k_sigma)
    else:
        raise ValueError(f"unsupported label_type '{label_type}'")
    target = pd.Series([np.nan if v is None else float(v) for v in res.labels], index=close.index)
    if label_type == "bollinger":
        # The Bollinger generator labels the band position of bar t from bars up to t. Used as a
        # target for the next move it would be the current state, so the classifier would score
        # its own inputs. The target is moved to the band position `horizon` bars ahead, which is
        # the event the model forecasts and the event the purge of `horizon` rows covers.
        target = target.shift(-int(res.horizon))
    info = {
        "label_type": label_type,
        "method": res.method,
        "horizon": int(res.horizon),
        "purge_bars": int(res.purge_bars),
        "threshold": float(threshold) if label_type == "fixed_horizon" else None,
        "k_sigma": float(k_sigma) if label_type in ("mean_reversion", "bollinger") else None,
        "label_warnings": list(res.warnings),
    }
    return target, info


def class_balance(y01: np.ndarray) -> dict[str, Any]:
    """Share of the positive (up) class among labelled rows, and a warning when either class is under 10 percent."""
    n = int(len(y01))
    if n == 0:
        return {"rows": 0, "up_share": None, "not_up_share": None, "minority_share": None,
                "warning": "No labelled rows; class balance is unknown."}
    up = int(np.sum(y01 > 0.5))
    up_share = up / n
    minority = min(up_share, 1.0 - up_share)
    warning = None
    if minority < MIN_CLASS_SHARE:
        smaller = "up" if up_share < 0.5 else "not up"
        warning = (
            f"Class imbalance: the {smaller} class is {minority * 100:.1f}% of labelled rows "
            f"(under {int(MIN_CLASS_SHARE * 100)}%). Accuracy near that share is not skill."
        )
    return {"rows": n, "up_share": round(up_share, 6), "not_up_share": round(1.0 - up_share, 6),
            "minority_share": round(minority, 6), "warning": warning}


def make_features(
    df: pd.DataFrame,
    horizon: int = 1,
    *,
    label_type: str = "binary_updown",
    label_threshold: float = 0.0,
    label_k_sigma: float = 2.0,
) -> pd.DataFrame:
    """Feature matrix plus labels. The newest bars have no forward label yet
    (``target`` is NaN there) but are kept so the latest bar can be scored.

    ``label_type`` binary_updown keeps the sign of the N-bar forward return. The other
    types take their target from a label generator (see ``label_series``); the generator's
    info is stored on ``features.attrs["label"]``, including the purge length to use."""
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
    label_info: dict[str, Any] = {"label_type": "binary_updown", "method": "sign_forward_return",
                                  "horizon": int(horizon), "purge_bars": int(horizon),
                                  "threshold": None, "k_sigma": None, "label_warnings": []}
    if label_type == "binary_updown":
        # Target: sign of forward N-bar return
        fwd = df["close"].pct_change(horizon).shift(-horizon)
        f["target"] = np.sign(fwd)
    else:
        f["target"], label_info = label_series(
            df["close"], label_type, horizon, threshold=label_threshold, k_sigma=label_k_sigma,
        )
    # Realised return over the NEXT bar (t -> t+1): the P&L of a position
    # decided at the close of bar t. Kept out of the feature matrix.
    f["fwd_ret_1"] = df["close"].pct_change().shift(-1)
    feature_cols = [c for c in f.columns if c not in _NON_FEATURE_COLUMNS]
    out = f.dropna(subset=feature_cols)
    out.attrs["label"] = label_info
    return out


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


def _direction_label(value: float) -> str:
    if value > 0:
        return "up"
    if value < 0:
        return "down"
    return "flat"


def _finite(value: Any) -> float | None:
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def walk_forward_blocks(n: int, train_pct: float = 0.7, folds: int = 4) -> list[tuple[int, int]]:
    """Expanding walk-forward test blocks as (test_start, test_end) index pairs.

    The first test block starts after the initial training block of
    ``int(n * train_pct)`` rows; the blocks tile the rest of the sample.
    """
    if not 0.3 <= float(train_pct) <= 0.9:
        raise ValueError("train_pct must be between 0.3 and 0.9")
    folds = int(folds)
    if not 2 <= folds <= 8:
        raise ValueError("folds must be between 2 and 8")
    train0 = int(n * float(train_pct))
    block = (n - train0) // folds
    if train0 < MIN_TRAIN_ROWS or block < MIN_BLOCK_ROWS:
        raise ValueError(
            f"need at least {MIN_TRAIN_ROWS} training rows and {MIN_BLOCK_ROWS} rows per test block; "
            f"got {n} labelled rows with train_pct={train_pct} and folds={folds}"
        )
    blocks: list[tuple[int, int]] = []
    for k in range(folds):
        start = train0 + k * block
        end = n if k == folds - 1 else start + block
        blocks.append((start, end))
    return blocks


# ---------------------------------------------------------------------------
# Model zoo. Each fitter takes training rows (float design matrix, 0/1 labels),
# the feature names, hyperparameters and a preferred backend, and returns a _Fit
# whose ``proba`` gives P(next bar up) for new rows.
# ---------------------------------------------------------------------------

def _moments(X: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    mu = X.mean(axis=0)
    sd = X.std(axis=0)
    return mu, np.where(sd > 0, sd, 1.0)


def _design(X: np.ndarray, mu: np.ndarray, sd: np.ndarray) -> np.ndarray:
    return np.column_stack([np.ones(len(X)), (X - mu) / sd])


def _sigmoid(z: np.ndarray) -> np.ndarray:
    return 1.0 / (1.0 + np.exp(-np.clip(z, -35.0, 35.0)))


def _logloss_rows(p: np.ndarray, y01: np.ndarray) -> np.ndarray:
    p = np.clip(np.asarray(p, dtype=float), 1e-6, 1 - 1e-6)
    return -(y01 * np.log(p) + (1.0 - y01) * np.log(1.0 - p))


def _abs_importance(names: list[str], coef: np.ndarray) -> dict[str, float]:
    return {name: float(abs(c)) for name, c in zip(names, coef)}


def _fit_logistic(Xtr, ytr, names, hp, preferred=None) -> _Fit:
    mu, sd = _moments(Xtr)
    Z = _design(Xtr, mu, sd)
    l2 = float(hp.get("l2", 1.0))
    reg = l2 * np.eye(Z.shape[1])
    reg[0, 0] = 0.0
    w = np.zeros(Z.shape[1])
    for _ in range(50):  # Newton / IRLS on the penalised log-likelihood
        p = _sigmoid(Z @ w)
        grad = Z.T @ (p - ytr) + reg @ w
        hess = Z.T @ (Z * (p * (1 - p))[:, None]) + reg + 1e-9 * np.eye(Z.shape[1])
        step = np.linalg.solve(hess, grad)
        w = w - step
        if float(np.max(np.abs(step))) < 1e-8:
            break

    def proba(X: np.ndarray) -> np.ndarray:
        return _sigmoid(_design(X, mu, sd) @ w)

    return _Fit(_BACKEND_NAMES["logistic"], proba, _abs_importance(names, w[1:]))


def _fit_ridge(Xtr, ytr, names, hp, preferred=None) -> _Fit:
    mu, sd = _moments(Xtr)
    Z = _design(Xtr, mu, sd)
    alpha = float(hp.get("alpha", 1.0))
    reg = alpha * np.eye(Z.shape[1])
    reg[0, 0] = 0.0
    beta = np.linalg.solve(Z.T @ Z + reg + 1e-12 * np.eye(Z.shape[1]), Z.T @ ytr)

    def proba(X: np.ndarray) -> np.ndarray:
        return np.clip(_design(X, mu, sd) @ beta, 0.0, 1.0)

    return _Fit(_BACKEND_NAMES["ridge"], proba, _abs_importance(names, beta[1:]))


def _fit_lasso(Xtr, ytr, names, hp, preferred=None) -> _Fit:
    mu, sd = _moments(Xtr)
    Zs = (Xtr - mu) / sd
    ybar = float(ytr.mean())
    beta = _coordinate_descent(Zs, ytr - ybar, float(hp.get("alpha", 0.01)), 1.0)

    def proba(X: np.ndarray) -> np.ndarray:
        return np.clip(ybar + ((X - mu) / sd) @ beta, 0.0, 1.0)

    return _Fit(_BACKEND_NAMES["lasso"], proba, _abs_importance(names, beta))


def _fit_knn(Xtr, ytr, names, hp, preferred=None) -> _Fit:
    mu, sd = _moments(Xtr)
    Ztr = (Xtr - mu) / sd
    k = max(1, min(int(hp.get("k", 15)), len(Ztr)))
    sq_tr = (Ztr ** 2).sum(axis=1)

    def proba(X: np.ndarray) -> np.ndarray:
        Zq = (X - mu) / sd
        d2 = (Zq ** 2).sum(axis=1)[:, None] + sq_tr[None, :] - 2.0 * Zq @ Ztr.T
        nearest = np.argpartition(d2, k - 1, axis=1)[:, :k]
        return ytr[nearest].mean(axis=1)

    return _Fit(_BACKEND_NAMES["knn"], proba, {})


def _require_two_classes(ytr: np.ndarray) -> None:
    if len(np.unique(ytr)) < 2:
        raise _Unavailable("the training block has a single label class")


RF_NUMPY_TREES = 40
RF_NUMPY_MAX_DEPTH = 5


def _rf_grow(X: np.ndarray, y: np.ndarray, rng: np.random.Generator, max_depth: int,
             min_leaf: int, n_try: int, nodes: dict[str, list[Any]], gains: np.ndarray,
             idx: np.ndarray, depth: int) -> int:
    """Grow one CART node (Gini on 0/1 labels) into flat node lists; returns the node id."""
    node_id = len(nodes["value"])
    nodes["feat"].append(-1)
    nodes["thr"].append(0.0)
    nodes["left"].append(-1)
    nodes["right"].append(-1)
    nodes["value"].append(float(y[idx].mean()))
    n = len(idx)
    yy = y[idx]
    if depth >= max_depth or n < 2 * min_leaf or yy.min() == yy.max():
        return node_id
    best: tuple[float, int, float] | None = None
    parent_impurity = yy.sum() * (n - yy.sum()) / n
    for f in rng.choice(X.shape[1], size=min(n_try, X.shape[1]), replace=False):
        xf = X[idx, f]
        order = np.argsort(xf, kind="stable")
        xs = xf[order]
        ys = yy[order]
        csum = np.cumsum(ys)
        nl = np.arange(1, n + 1, dtype=float)[:-1]
        yl = csum[:-1]
        nr = n - nl
        yr = csum[-1] - yl
        valid = (xs[1:] > xs[:-1]) & (nl >= min_leaf) & (nr >= min_leaf)
        if not valid.any():
            continue
        impurity = np.where(valid, yl * (nl - yl) / nl + yr * (nr - yr) / nr, np.inf)
        j = int(np.argmin(impurity))
        gain = parent_impurity - impurity[j]
        if np.isfinite(impurity[j]) and (best is None or gain > best[0]):
            thr = float((xs[j] + xs[j + 1]) / 2.0)
            best = (float(gain), int(f), thr)
    if best is None or best[0] <= 0.0:
        return node_id
    gain, f, thr = best
    go_left = X[idx, f] <= thr
    left_idx, right_idx = idx[go_left], idx[~go_left]
    if len(left_idx) == 0 or len(right_idx) == 0:
        return node_id
    gains[f] += gain * n
    nodes["feat"][node_id] = f
    nodes["thr"][node_id] = thr
    nodes["left"][node_id] = _rf_grow(X, y, rng, max_depth, min_leaf, n_try, nodes, gains, left_idx, depth + 1)
    nodes["right"][node_id] = _rf_grow(X, y, rng, max_depth, min_leaf, n_try, nodes, gains, right_idx, depth + 1)
    return node_id


def _rf_predict_tree(tree: dict[str, np.ndarray], X: np.ndarray) -> np.ndarray:
    node = np.zeros(len(X), dtype=int)
    for _ in range(RF_NUMPY_MAX_DEPTH + 2):
        feat = tree["feat"][node]
        internal = feat >= 0
        if not internal.any():
            break
        col = np.where(internal, feat, 0)
        go_left = X[np.arange(len(X)), col] <= tree["thr"][node]
        nxt = np.where(go_left, tree["left"][node], tree["right"][node])
        node = np.where(internal, nxt, node)
    return tree["value"][node]


def _fit_random_forest_numpy(Xtr, ytr, names, hp) -> _Fit:
    """Bagged Gini trees with a random feature subset per split, seeded so reruns match.

    Used when scikit-learn is not installed, so the random forest member still runs with
    the NumPy stack the app already depends on. Same knob as the sklearn path: min_samples_leaf.
    """
    rng = np.random.default_rng(RANDOM_SEED)
    leaf = max(1, int(hp.get("min_samples_leaf", 5)))
    n, d = Xtr.shape
    n_try = max(1, int(math.sqrt(d)))
    y = ytr.astype(float)
    trees: list[dict[str, np.ndarray]] = []
    gains = np.zeros(d)
    for _ in range(RF_NUMPY_TREES):
        boot = rng.integers(0, n, size=n)
        nodes: dict[str, list[Any]] = {"feat": [], "thr": [], "left": [], "right": [], "value": []}
        _rf_grow(Xtr, y, rng, RF_NUMPY_MAX_DEPTH, leaf, n_try, nodes, gains, boot, 0)
        trees.append({
            "feat": np.asarray(nodes["feat"], dtype=int),
            "thr": np.asarray(nodes["thr"], dtype=float),
            "left": np.asarray(nodes["left"], dtype=int),
            "right": np.asarray(nodes["right"], dtype=int),
            "value": np.asarray(nodes["value"], dtype=float),
        })

    def proba(X: np.ndarray) -> np.ndarray:
        return np.mean([_rf_predict_tree(t, X) for t in trees], axis=0)

    total = gains.sum()
    importance = gains / total if total > 0 else gains
    return _Fit(_BACKEND_NAMES["random_forest_numpy"], proba, _abs_importance(names, importance))


def _fit_random_forest(Xtr, ytr, names, hp, preferred=None) -> _Fit:
    _require_two_classes(ytr)
    try:
        from sklearn.ensemble import RandomForestClassifier  # type: ignore
    except Exception:
        return _fit_random_forest_numpy(Xtr, ytr, names, hp)
    leaf = int(hp.get("min_samples_leaf", 5))
    m = RandomForestClassifier(n_estimators=200, min_samples_leaf=leaf, random_state=RANDOM_SEED, n_jobs=1)
    m.fit(Xtr, ytr.astype(int))

    def proba(X: np.ndarray) -> np.ndarray:
        return _positive_proba(m, X)

    return _Fit(_BACKEND_NAMES["random_forest"], proba, _abs_importance(names, m.feature_importances_))


def _positive_proba(model: Any, X: np.ndarray) -> np.ndarray:
    return np.asarray(model.predict_proba(X))[:, list(model.classes_).index(1)]


def _gbm_order(preferred: str | None) -> list[str]:
    if preferred in _GBM_CHAIN:
        return [preferred] + [b for b in _GBM_CHAIN if b != preferred]
    return list(_GBM_CHAIN)


def _fit_gbm_backend(backend: str, Xtr, ytr, names, hp) -> _Fit:
    depth = int(hp.get("max_depth", 5))
    if backend == "lightgbm":
        import lightgbm as lgb  # type: ignore
        m = lgb.LGBMClassifier(n_estimators=200, max_depth=depth, num_leaves=15,
                               learning_rate=0.05, verbose=-1)
        m.fit(Xtr, ytr.astype(int))
        imp = m.feature_importances_
    elif backend == "xgboost":
        import xgboost as xgb  # type: ignore
        m = xgb.XGBClassifier(n_estimators=200, max_depth=depth, learning_rate=0.05,
                              eval_metric="logloss")
        m.fit(Xtr, ytr.astype(int))
        imp = m.feature_importances_
    elif backend == "gbm_numpy":
        return _fit_gbm_numpy(Xtr, ytr, names, hp)
    else:
        from sklearn.ensemble import GradientBoostingClassifier  # type: ignore
        m = GradientBoostingClassifier(n_estimators=200, max_depth=int(hp.get("max_depth", 3)), learning_rate=0.05)
        m.fit(Xtr, ytr.astype(int))
        imp = m.feature_importances_

    def proba(X: np.ndarray) -> np.ndarray:
        return _positive_proba(m, X)

    return _Fit(backend, proba, _abs_importance(names, imp))


GBM_NUMPY_ROUNDS = 60
GBM_NUMPY_LR = 0.1
GBM_NUMPY_MIN_LEAF = 20
GBM_NUMPY_L2 = 1.0


def _gb_grow(X: np.ndarray, g: np.ndarray, h: np.ndarray, max_depth: int, min_leaf: int,
             nodes: dict[str, list[Any]], gains: np.ndarray, idx: np.ndarray, depth: int) -> int:
    """Grow one regression tree on the logistic-loss gradient g (Newton leaf values from h)."""
    node_id = len(nodes["value"])
    nodes["feat"].append(-1)
    nodes["thr"].append(0.0)
    nodes["left"].append(-1)
    nodes["right"].append(-1)
    nodes["value"].append(float(g[idx].sum() / (h[idx].sum() + GBM_NUMPY_L2)))
    n = len(idx)
    if depth >= max_depth or n < 2 * min_leaf:
        return node_id
    gi = g[idx]
    total = float(gi.sum())
    best: tuple[float, int, float] | None = None
    nl = np.arange(1, n, dtype=float)
    nr = n - nl
    for f in range(X.shape[1]):
        xf = X[idx, f]
        order = np.argsort(xf, kind="stable")
        xs = xf[order]
        left_sum = np.cumsum(gi[order])[:-1]
        right_sum = total - left_sum
        valid = (xs[1:] > xs[:-1]) & (nl >= min_leaf) & (nr >= min_leaf)
        if not valid.any():
            continue
        score = np.where(valid, left_sum ** 2 / nl + right_sum ** 2 / nr, -np.inf)
        j = int(np.argmax(score))
        gain = float(score[j] - total ** 2 / n)
        if np.isfinite(score[j]) and gain > 0.0 and (best is None or gain > best[0]):
            best = (gain, f, float((xs[j] + xs[j + 1]) / 2.0))
    if best is None:
        return node_id
    gain, f, thr = best
    go_left = X[idx, f] <= thr
    left_idx, right_idx = idx[go_left], idx[~go_left]
    if len(left_idx) == 0 or len(right_idx) == 0:
        return node_id
    gains[f] += gain
    nodes["feat"][node_id] = f
    nodes["thr"][node_id] = thr
    nodes["left"][node_id] = _gb_grow(X, g, h, max_depth, min_leaf, nodes, gains, left_idx, depth + 1)
    nodes["right"][node_id] = _gb_grow(X, g, h, max_depth, min_leaf, nodes, gains, right_idx, depth + 1)
    return node_id


def _fit_gbm_numpy(Xtr, ytr, names, hp) -> _Fit:
    """Logistic-loss gradient boosting with NumPy regression trees (Friedman-style, Newton leaves).

    The last link of the gradient-boosting chain: used when lightgbm, xgboost and scikit-learn
    are not installed, so the gbm member still runs with the NumPy stack the app already uses.
    Deterministic (no subsampling). Its one knob is max_depth, as in the packaged backends.
    """
    depth = max(1, min(int(hp.get("max_depth", 3)), 5))
    y = np.asarray(ytr, dtype=float)
    n, d = Xtr.shape
    base = float(np.clip(y.mean(), 1e-3, 1.0 - 1e-3))
    f0 = math.log(base / (1.0 - base))
    score = np.full(n, f0)
    trees: list[dict[str, np.ndarray]] = []
    gains = np.zeros(d)
    for _ in range(GBM_NUMPY_ROUNDS):
        p = 1.0 / (1.0 + np.exp(-score))
        nodes: dict[str, list[Any]] = {"feat": [], "thr": [], "left": [], "right": [], "value": []}
        _gb_grow(Xtr, y - p, p * (1.0 - p), depth, GBM_NUMPY_MIN_LEAF, nodes, gains, np.arange(n), 0)
        tree = {
            "feat": np.asarray(nodes["feat"], dtype=int),
            "thr": np.asarray(nodes["thr"], dtype=float),
            "left": np.asarray(nodes["left"], dtype=int),
            "right": np.asarray(nodes["right"], dtype=int),
            "value": np.asarray(nodes["value"], dtype=float),
        }
        trees.append(tree)
        score = score + GBM_NUMPY_LR * _rf_predict_tree(tree, Xtr)

    def proba(X: np.ndarray) -> np.ndarray:
        s = np.full(len(X), f0)
        for t in trees:
            s = s + GBM_NUMPY_LR * _rf_predict_tree(t, X)
        return 1.0 / (1.0 + np.exp(-np.clip(s, -30.0, 30.0)))

    total = gains.sum()
    importance = gains / total if total > 0 else gains
    return _Fit(_BACKEND_NAMES["gbm_numpy"], proba, _abs_importance(names, importance))


def _fit_gbm(Xtr, ytr, names, hp, preferred=None) -> _Fit:
    _require_two_classes(ytr)
    errors: list[str] = []
    for backend in _gbm_order(preferred):
        try:
            return _fit_gbm_backend(backend, Xtr, ytr, names, hp)
        except Exception as exc:  # missing package or fit failure: the next backend in the chain
            errors.append(f"{backend}: {type(exc).__name__}")
    raise _Unavailable("no gradient-boosting backend ran (" + "; ".join(errors) + ")")


_FITTERS: dict[str, Callable[..., _Fit]] = {
    "logistic": _fit_logistic,
    "ridge": _fit_ridge,
    "lasso": _fit_lasso,
    "knn": _fit_knn,
    "random_forest": _fit_random_forest,
    "gbm": _fit_gbm,
}


def _fit(family: str, Xtr, ytr, names, hp, preferred=None) -> _Fit:
    if len(Xtr) < MIN_TRAIN_ROWS:
        raise _Unavailable(f"training block has {len(Xtr)} rows; need {MIN_TRAIN_ROWS}")
    return _FITTERS[family](Xtr, ytr, names, hp, preferred)


# ---------------------------------------------------------------------------
# Walk-forward evaluation, tuning and scoring
# ---------------------------------------------------------------------------

def _configs(grid: dict[str, list[float]], search_mode: str, n_samples: int) -> list[dict[str, Any]]:
    """Full grid, or a seeded random sample of it (same mechanism as BTUNE)."""
    import itertools
    import random

    keys = list(grid)
    full = [dict(zip(keys, vals)) for vals in itertools.product(*[grid[k] for k in keys])]
    if search_mode == "random":
        return random.Random(RANDOM_SEED).sample(full, min(int(n_samples), len(full)))
    return full


def _tune(family: str, X, y01, train0: int, horizon: int, names, preferred, *,
          search_mode: str, n_samples: int) -> tuple[dict[str, Any], int, bool]:
    """Pick hyperparameters by log-loss on an inner validation slice of the first
    training block (the 25% before train0, purged by horizon). OOS rows never enter."""
    base = dict(_DEFAULT_HP[family])
    grid = ML_TUNE_GRIDS.get(family)
    if not grid:
        return base, 0, False
    v0 = int(train0 * 0.75)
    tr_idx = _known_rows(purged_train_mask(len(X), v0, horizon), y01)
    val_mask = np.isfinite(y01[v0:train0])
    if len(tr_idx) < MIN_TRAIN_ROWS or train0 - v0 < MIN_BLOCK_ROWS or not val_mask.any():
        return base, 0, False
    configs = _configs(grid, search_mode, n_samples)
    best: tuple[float, dict[str, Any]] | None = None
    for cfg in configs:
        hp = {**base, **cfg}
        fit = _fit(family, X[tr_idx], y01[tr_idx], names, hp, preferred)
        ll = float(_logloss_rows(fit.proba(X[v0:train0]), y01[v0:train0])[val_mask].mean())
        if math.isfinite(ll) and (best is None or ll < best[0]):
            best = (ll, hp)
    if best is None:
        return base, len(configs), False
    return best[1], len(configs), True


def _known_rows(mask: np.ndarray, y01: np.ndarray) -> np.ndarray:
    """Indices where ``mask`` is set and the label is a real up/down class (not a zero label)."""
    return np.flatnonzero(mask & np.isfinite(y01))


def _walk_forward(family: str, X, y01, blocks, horizon: int, names, hp, preferred) -> tuple[np.ndarray, list[float], list[float]]:
    """OOS probabilities over the test blocks, plus per-fold in-sample log-loss and accuracy."""
    n = len(X)
    oos = np.full(n, np.nan)
    train_ll: list[float] = []
    train_acc: list[float] = []
    for train_end, test_end in blocks:
        tr = _known_rows(purged_train_mask(n, train_end, horizon), y01)
        fit = _fit(family, X[tr], y01[tr], names, hp, preferred)
        oos[train_end:test_end] = fit.proba(X[train_end:test_end])
        p_tr = fit.proba(X[tr])
        train_ll.append(float(_logloss_rows(p_tr, y01[tr]).mean()))
        y_tr = y01[tr]
        train_acc.append(float(((p_tr > 0.5).astype(float) == y_tr).mean()))
    return oos, train_ll, train_acc


def _score(prob: np.ndarray, idx: np.ndarray, y: np.ndarray, y01: np.ndarray, fwd: np.ndarray) -> dict[str, Any]:
    p = prob[idx]
    yy = y[idx]
    # Log-loss only over rows with a real up/down label (zero labels have no class to score).
    labelled_mask = np.isfinite(y01[idx])
    ll_rows = _logloss_rows(p, np.nan_to_num(y01[idx]))[labelled_mask]
    positions = np.where(p > 0.5, 1.0, -1.0)
    scored_mask = yy != 0
    scored = int(scored_mask.sum())
    correct = int((positions[scored_mask] == yy[scored_mask]).sum())
    strat_rows = positions * fwd[idx]
    return {
        "oos_logloss": float(ll_rows.mean()) if ll_rows.size else None,
        "oos_accuracy": float(correct / scored) if scored else None,
        "oos_sharpe": _finite(_oos_sharpe(positions, pd.Series(fwd[idx]))),
        "oos_samples": int(len(idx)),
        "scored": scored,
        "correct": correct,
        "baseline_up": float((yy[scored_mask] > 0).mean()) if scored else None,
        "ll_rows": ll_rows,
        "strat_rows": strat_rows,
        "positions": positions,
    }


def _rank_key(rule: str) -> Callable[[_Candidate], float]:
    def key(c: _Candidate) -> float:
        value = c.metrics.get("oos_logloss") if rule == "oos_logloss" else c.metrics.get("oos_sharpe")
        if value is None or not math.isfinite(float(value)):
            return math.inf
        return float(value) if rule == "oos_logloss" else -float(value)

    return key


def _score_rows(c: _Candidate, rule: str) -> np.ndarray:
    """Per-row score, higher is better: negative log-loss, or the strategy return."""
    return -c.metrics["ll_rows"] if rule == "oos_logloss" else c.metrics["strat_rows"]


def _noise_warning(ranked: list[_Candidate], rule: str) -> dict[str, Any] | None:
    """Warn when the best single model is within one standard error of another, judged
    on the paired per-row difference of the selection score over the same OOS rows."""
    if len(ranked) < 2:
        return None
    best = ranked[0]
    base = _score_rows(best, rule)
    within: list[str] = []
    for other in ranked[1:]:
        diff = base - _score_rows(other, rule)
        if len(diff) < 2:
            continue
        se = float(np.std(diff, ddof=1) / math.sqrt(len(diff)))
        if abs(float(diff.mean())) <= se:
            within.append(other.family)
    if not within:
        return None
    metric = "log-loss" if rule == "oos_logloss" else "strategy return"
    return {
        "level": "noise",
        "best": best.family,
        "within_one_standard_error": within,
        # Rows are consecutive bars, so their errors are autocorrelated and this standard
        # error is a lower bound on the true one. The warning is a floor, not a clearance.
        "standard_error_basis": "paired per-row difference; not adjusted for autocorrelation",
        "message": (
            f"{best.family} is within one standard error of {', '.join(within)} on OOS {metric}. "
            "The ranking is not reliable at this sample size; prefer the ensemble or a longer history."
        ),
    }


def _clean(value: Any) -> Any:
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {k: _clean(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_clean(v) for v in value]
    return value


def _run_candidate(family: str, X, y, y01, fwd, names, blocks, horizon, X_latest, *,
                   tune: bool, search_mode: str, n_samples: int, preferred: str | None) -> _Candidate:
    cand = _Candidate(family=family, hp=dict(_DEFAULT_HP[family]))
    try:
        if tune:
            cand.hp, cand.tuning_trials, cand.tuned = _tune(
                family, X, y01, blocks[0][0], horizon, names, preferred,
                search_mode=search_mode, n_samples=n_samples,
            )
        oos, train_ll, train_acc = _walk_forward(family, X, y01, blocks, horizon, names, cand.hp, preferred)
        all_known = np.flatnonzero(np.isfinite(y01))
        full = _fit(family, X[all_known], y01[all_known], names, cand.hp, preferred)
        latest = float(np.asarray(full.proba(X_latest), dtype=float).reshape(-1)[0])
    except _Unavailable as exc:
        cand.reason = str(exc)
        return cand
    except Exception as exc:  # a fitter failure is that model's not-run state, never a crash of the run
        cand.reason = f"{family} failed on this data: {type(exc).__name__}"
        return cand
    cand.status = "ok"
    cand.backend = full.backend
    cand.oos_prob = oos
    cand.train_logloss = float(np.mean(train_ll))
    cand.train_accuracy = float(np.mean(train_acc))
    cand.latest_prob = latest
    cand.importance = full.importance
    return cand


def _ensemble_candidate(members: list[_Candidate]) -> _Candidate:
    prob = np.mean(np.vstack([m.oos_prob for m in members]), axis=0)
    latest = float(np.mean([m.latest_prob for m in members]))
    cand = _Candidate(family=ENSEMBLE_NAME, status="ok", backend="ensemble", oos_prob=prob,
                      latest_prob=latest, members=[m.family for m in members])
    cand.importance = _mean_importance_share([m.importance for m in members])
    return cand


def _mean_importance_share(importances: list[dict[str, float]]) -> dict[str, float]:
    """Average of each member's importances after scaling it to shares that sum to one.

    Members report different units (tree gain, |standardised coefficient|), so the
    shares are the only comparable basis. Members with no importances (kNN) are skipped.
    """
    rows = [imp for imp in importances if imp]
    if not rows:
        return {}
    names = list(rows[0])
    out: dict[str, float] = {}
    for name in names:
        shares = []
        for imp in rows:
            total = sum(float(v) for v in imp.values())
            shares.append(float(imp.get(name, 0.0)) / total if total > 0 else 0.0)
        out[name] = float(np.mean(shares))
    return out


def _candidate_row(c: _Candidate, *, rank: int | None, selected: bool, in_ensemble: bool) -> dict[str, Any]:
    m = c.metrics
    return _clean({
        "model": c.family,
        "backend": c.backend,
        "status": c.status,
        "reason": c.reason,
        "params": c.hp if c.status == "ok" else None,
        "tuned": c.tuned if c.status == "ok" else False,
        "tuning_trials": c.tuning_trials,
        "train_logloss": c.train_logloss,
        "train_accuracy": c.train_accuracy,
        "oos_logloss": m.get("oos_logloss"),
        "oos_accuracy": m.get("oos_accuracy"),
        "oos_sharpe": m.get("oos_sharpe"),
        "oos_samples": m.get("oos_samples"),
        "members": c.members,
        "rank": rank,
        "selected": selected,
        "in_ensemble": in_ensemble,
    })


def fit_predict(
    features: pd.DataFrame,
    *,
    model_family: str = "auto",
    horizon: int = 1,
    train_pct: float = 0.7,
    folds: int = 4,
    selection_rule: str = "oos_logloss",
    ensemble_k: int = 3,
    tune: bool = False,
    search_mode: str = "grid",
    n_samples: int = 8,
) -> dict[str, Any]:
    """Walk-forward model selection over the zoo and a report of every candidate.

    ``model_family`` is ``auto`` (run the zoo, select the best), ``ensemble`` (average the
    top ``ensemble_k`` probabilities), or one model family (only that model runs; if it
    cannot run, the zoo runs instead and the report says so). The signal comes only from
    the latest bar's prediction; OOS accuracy and Sharpe never set it.
    """
    labelled = features.loc[features["target"].notna()]
    n = len(labelled)
    if n < MIN_LABELLED_ROWS:
        return {"error": f"need at least {MIN_LABELLED_ROWS} rows"}
    family = str(model_family or "auto").strip().lower()
    if family not in REQUESTABLE_FAMILIES:
        return {"error": f"unsupported model_family '{model_family}'; choose one of {list(REQUESTABLE_FAMILIES)}"}
    rule = str(selection_rule or "oos_logloss").strip().lower()
    if rule not in SELECTION_RULES:
        return {"error": f"unsupported selection_rule '{selection_rule}'; choose one of {list(SELECTION_RULES)}"}
    try:
        blocks = walk_forward_blocks(n, train_pct=float(train_pct), folds=int(folds))
    except (TypeError, ValueError) as exc:
        return {"error": str(exc)}

    X_df = labelled.drop(columns=list(_NON_FEATURE_COLUMNS))
    names = [str(c) for c in X_df.columns]
    X = X_df.to_numpy(dtype=float)
    y = labelled["target"].to_numpy(dtype=float)
    # A zero label is "no move" or "no setup" (threshold, band or trend labels), not a down move.
    # Such rows are NaN in y01: they are never trained on and never enter the OOS log-loss.
    y01 = np.where(y == 0, np.nan, (y > 0).astype(float))
    known_rows = int(np.isfinite(y01).sum())
    if known_rows < MIN_LABELLED_ROWS:
        return {"error": (
            f"need at least {MIN_LABELLED_ROWS} labelled rows with an up or down class; got {known_rows} "
            f"of {n} labelled rows (zero labels are no move or no setup and are not trained on)"
        )}
    fwd = np.nan_to_num(labelled["fwd_ret_1"].to_numpy(dtype=float), nan=0.0)
    X_latest = features.drop(columns=list(_NON_FEATURE_COLUMNS)).iloc[[-1]].to_numpy(dtype=float)
    train0 = blocks[0][0]
    oos_idx = np.arange(train0, n)
    run_kwargs = dict(tune=bool(tune), search_mode=str(search_mode), n_samples=int(n_samples))

    cands: list[_Candidate] = []
    requested_row: dict[str, Any] | None = None
    if family in ("auto", "ensemble"):
        families = list(ZOO)
    else:
        zoo_member = _FAMILY_TO_ZOO[family]
        preferred = family if zoo_member == "gbm" else None
        first = _run_candidate(zoo_member, X, y, y01, fwd, names, blocks, horizon, X_latest,
                               preferred=preferred, **run_kwargs)
        cands.append(first)
        if first.status == "ok":
            families = []
            # A request names one package. When that package is absent the member runs on the next
            # backend in its chain, and the report says which one ran and why.
            wanted = _REQUESTED_BACKEND.get(family)
            substituted = wanted is not None and first.backend != wanted
            requested_row = {
                "requested": family, "ran": not substituted, "backend": first.backend,
                "reason": (f"{family} is not installed; {first.backend} ran in its place") if substituted else None,
            }
        else:
            families = [f for f in ZOO if f != zoo_member]
            requested_row = {
                "requested": family, "ran": False, "backend": None,
                "reason": first.reason,
                "fallback": "auto (zoo selection ran instead)",
            }
    for fam in families:
        cands.append(_run_candidate(fam, X, y, y01, fwd, names, blocks, horizon, X_latest,
                                    preferred=None, **run_kwargs))

    ok = [c for c in cands if c.status == "ok"]
    if not ok:
        return {"error": "no ML backend available", "candidates": [
            _candidate_row(c, rank=None, selected=False, in_ensemble=False) for c in cands]}
    for c in ok:
        c.metrics = _score(c.oos_prob, oos_idx, y, y01, fwd)

    single_ranked = sorted(ok, key=_rank_key(rule))
    ensemble: _Candidate | None = None
    top_k = max(1, min(int(ensemble_k), len(ok)))
    if len(ok) >= 2:
        ensemble = _ensemble_candidate(single_ranked[:top_k])
        ensemble.metrics = _score(ensemble.oos_prob, oos_idx, y, y01, fwd)

    if family == "ensemble" and ensemble is not None:
        selected = ensemble
    else:
        selected = single_ranked[0]
    member_names = set(ensemble.members or []) if ensemble is not None else set()

    rows: list[dict[str, Any]] = []
    rank_of = {c.family: i + 1 for i, c in enumerate(single_ranked)}
    for c in cands:
        if c.status != "ok":
            rows.append(_candidate_row(c, rank=None, selected=False, in_ensemble=False))
        else:
            rows.append(_candidate_row(c, rank=rank_of[c.family], selected=c is selected,
                                       in_ensemble=c.family in member_names))
    if ensemble is not None:
        rows.append(_candidate_row(ensemble, rank=None, selected=selected is ensemble, in_ensemble=False))

    noise = _noise_warning(single_ranked, rule)
    latest_value = 1 if selected.latest_prob > 0.5 else (-1 if selected.latest_prob < 0.5 else 0)
    direction = _direction_label(latest_value)
    m = selected.metrics
    scored = int(m["scored"])
    correct = int(m["correct"])
    index = labelled.index
    predictions = [
        {
            "time": _iso(index[i]),
            "prob_up": round(float(selected.oos_prob[i]), 6),
            "position": int(m["positions"][j]),
        }
        for j, i in enumerate(oos_idx)
    ]
    # Importances belong to the selected model only. A selected model that reports none (kNN)
    # gets an empty table, never another model's importances presented as its own.
    importance = selected.importance
    importance_model = selected.family if importance else None
    selected_backend = selected.backend
    return {
        "backend": selected_backend,
        "model_family": family,
        "selected_model": selected.family,
        "requested_model": requested_row,
        "selection": {
            "rule": rule,
            "description": (
                "Lowest mean out-of-sample log-loss across walk-forward folds."
                if rule == "oos_logloss"
                else "Highest out-of-sample Sharpe of model positions across walk-forward folds."
            ),
            "ensemble_k": top_k if ensemble is not None else None,
            # The winner is chosen on the same OOS blocks its numbers come from, so its OOS
            # figures are optimistic. The noise warning and the ensemble are the checks.
            "bias_note": (
                "The model is selected on the same out-of-sample blocks that report its OOS numbers, "
                "so the selected model's OOS figures are optimistic. Read the train and OOS columns "
                "together and treat a noise warning as a reason not to act on the winner."
            ),
        },
        "walk_forward": {
            "folds": len(blocks),
            "train_pct": float(train_pct),
            "initial_train_rows": int(train0),
            "oos_rows": int(len(oos_idx)),
            "purge_bars": int(horizon),
            "blocks": [{"test_start": s, "test_end": e} for s, e in blocks],
        },
        "tuning": {"enabled": bool(tune), "search_mode": str(search_mode),
                   "n_samples": int(n_samples) if str(search_mode) == "random" else None,
                   "tuned_models": [c.family for c in ok if c.tuned]},
        "candidates": rows,
        "noise_warning": noise,
        "test_accuracy": _finite(m["oos_accuracy"]),
        "test_samples": int(len(oos_idx)),
        "scored_samples": scored,
        "test_baseline_always_long_accuracy": _finite(m["baseline_up"]),
        "test_accuracy_ci95": _wilson_interval(correct, scored) if scored else None,
        "feature_importance": dict(sorted(importance.items(), key=lambda kv: -kv[1])[:15]),
        "importance_model": importance_model,
        "strategy_sharpe": _finite(m["oos_sharpe"]),
        "latest_prediction": direction,
        "latest_prediction_value": latest_value,
        "latest_prob_up": round(float(selected.latest_prob), 6),
        "latest_bar": _iso(features.index[-1]),
        "signal": _SIGNAL_BY_DIRECTION[direction],
        "labelled_samples": n,
        "class_balance": {
            **class_balance(y01[np.isfinite(y01)]),
            "neutral_rows": int(n - known_rows),
        },
        "predictions": predictions,
        "latest_score": _finite(2.0 * float(selected.latest_prob) - 1.0),
    }


def _iso(value: Any) -> str:
    return value.isoformat() if hasattr(value, "isoformat") else str(value)
