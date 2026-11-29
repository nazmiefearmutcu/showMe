"""Incremental (online) research model with a concept-drift monitor.

The model is a recursive least-squares (RLS) linear regression with a
forgetting factor. It is fitted bar by bar, never on the whole sample at once:

* At bar t the model predicts the next return from lagged returns that were
  already known at t (no look-ahead), the prediction is scored, and only then
  is the model updated with the realised return. This is the prequential
  (test-then-train) protocol, so every reported hit rate is out of sample.
* The error stream is the direction miss indicator (1 when the predicted sign
  differs from the realised sign, else 0). ADWIN (Bifet and Gavalda 2007) is
  run on that stream: it keeps an adaptive window, tests every split into an
  older and a newer part, and when the two means differ by more than the
  Hoeffding-style bound it declares drift, drops the older part, and resets
  the model's covariance so it re-adapts quickly. Each drift is returned with
  the bar date it was detected on.

Everything is numpy and pure Python; no optional dependency. Returns are
measured in percent so the regression is well scaled. The model is a research
diagnostic, not a trading signal.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np
import pandas as pd

DEFAULT_LAGS = 5
DEFAULT_FORGETTING = 0.99
DEFAULT_ADWIN_DELTA = 0.002
DEFAULT_MAX_WINDOW = 512
DEFAULT_MIN_SUB = 10
ROLLING_HIT_WINDOW = 63
MAX_DRIFT_EVENTS = 200
MIN_BARS = 60


class RecursiveLeastSquares:
    """Linear regression updated one observation at a time with forgetting.

    ``lam`` in (0, 1] weights recent observations more; the covariance is reset
    to a large value on drift so the coefficients can move quickly."""

    def __init__(self, dim: int, lam: float = DEFAULT_FORGETTING, init_scale: float = 100.0) -> None:
        if not 0.0 < lam <= 1.0:
            raise ValueError("forgetting factor must be in (0, 1]")
        self.dim = int(dim)
        self.lam = float(lam)
        self.init_scale = float(init_scale)
        self.theta = np.zeros(self.dim)
        self.P = np.eye(self.dim) * self.init_scale
        self.updates = 0

    def predict(self, x: np.ndarray) -> float:
        return float(self.theta @ x)

    def update(self, x: np.ndarray, y: float) -> float:
        """Fold one (features, target) pair in; returns the a-priori error."""
        px = self.P @ x
        denom = self.lam + float(x @ px)
        gain = px / denom
        err = float(y) - float(self.theta @ x)
        self.theta = self.theta + gain * err
        self.P = (self.P - np.outer(gain, px)) / self.lam
        self.P = 0.5 * (self.P + self.P.T)
        self.updates += 1
        return err

    def reset_covariance(self) -> None:
        self.P = np.eye(self.dim) * self.init_scale


class ADWIN:
    """ADWIN change detector on a stream of values in [0, 1].

    The window is capped at ``max_window`` items (older items are dropped) so
    the per-bar cost is bounded. Splits are checked on a stride of at most 64
    candidate cut points, which keeps each update O(max_window / stride)."""

    def __init__(self, delta: float = DEFAULT_ADWIN_DELTA, max_window: int = DEFAULT_MAX_WINDOW,
                 min_sub: int = DEFAULT_MIN_SUB) -> None:
        if not 0.0 < delta < 1.0:
            raise ValueError("ADWIN delta must be in (0, 1)")
        self.delta = float(delta)
        self.max_window = int(max_window)
        self.min_sub = int(min_sub)
        self.window: list[float] = []

    def add(self, value: float) -> tuple[bool, float, float]:
        """Add one value. Returns (drift, mean_before, mean_after): the means of
        the dropped older part and the kept newer part when drift is declared,
        else (False, nan, nan)."""
        self.window.append(float(value))
        if len(self.window) > self.max_window:
            del self.window[0]
        n = len(self.window)
        if n < 2 * self.min_sub:
            return False, math.nan, math.nan
        arr = np.asarray(self.window, dtype=float)
        csum = np.cumsum(arr)
        total = float(csum[-1])
        var = float(arr.var())
        stride = max(1, n // 64)
        cuts = np.arange(self.min_sub, n - self.min_sub + 1, stride)
        n0 = cuts.astype(float)
        n1 = (n - cuts).astype(float)
        head = csum[cuts - 1]
        mean0 = head / n0
        mean1 = (total - head) / n1
        m = 1.0 / (1.0 / n0 + 1.0 / n1)
        dd = math.log(2.0 * math.log(max(n, 3)) / self.delta)
        eps = np.sqrt(2.0 / m * var * dd) + 2.0 / (3.0 * m) * dd
        hits = np.nonzero(np.abs(mean0 - mean1) > eps)[0]
        if hits.size == 0:
            return False, math.nan, math.nan
        cut = int(cuts[int(hits[0])])
        before = float(mean0[int(hits[0])])
        after = float(mean1[int(hits[0])])
        del self.window[:cut]
        return True, before, after


def _lag_matrix(values: np.ndarray, lags: int) -> np.ndarray:
    """Row t holds [1, r_{t-1}, ..., r_{t-lags}] for every t >= lags."""
    n = values.size
    rows = np.ones((n - lags, lags + 1))
    for k in range(1, lags + 1):
        rows[:, k] = values[lags - k: n - k]
    return rows


def run_incremental(
    closes: Any,
    *,
    lags: int = DEFAULT_LAGS,
    forgetting: float = DEFAULT_FORGETTING,
    adwin_delta: float = DEFAULT_ADWIN_DELTA,
    max_window: int = DEFAULT_MAX_WINDOW,
    as_of: str | None = None,
) -> dict[str, Any]:
    """Run the incremental model and drift monitor over a close-price series.

    ``closes`` is a pandas Series indexed by bar time. Missing closes are
    dropped (never zero-filled); a series with fewer than ``MIN_BARS`` usable
    returns is reported as ``insufficient_history``."""
    if not isinstance(closes, pd.Series):
        closes = pd.Series(closes)
    px = pd.to_numeric(closes, errors="coerce").dropna()
    px = px[np.isfinite(px.to_numpy(dtype=float)) & (px.to_numpy(dtype=float) > 0)]
    if len(px) < MIN_BARS + lags:
        return {
            "status": "insufficient_history",
            "reason": f"Incremental model needs at least {MIN_BARS + lags} usable closes; got {len(px)}.",
            "measured": False,
        }
    rets = px.pct_change().dropna() * 100.0
    values = rets.to_numpy(dtype=float)
    dates = [str(pd.Timestamp(ts).date()) for ts in rets.index]

    feats = _lag_matrix(values, lags)
    targets = values[lags:]
    target_dates = dates[lags:]
    model = RecursiveLeastSquares(lags + 1, lam=forgetting)
    detector = ADWIN(delta=adwin_delta, max_window=max_window)

    scored = 0
    hit_total = 0
    momentum_hits = 0
    momentum_scored = 0
    rolling: list[dict[str, Any]] = []
    events: list[dict[str, Any]] = []
    recent: list[int] = []
    prev_sign = 0.0
    for i in range(targets.size):
        x = feats[i]
        y = float(targets[i])
        pred = model.predict(x)
        if pred != 0.0 and y != 0.0:
            miss = 0 if (pred > 0) == (y > 0) else 1
            scored += 1
            hit_total += 1 - miss
            recent.append(1 - miss)
            if len(recent) > ROLLING_HIT_WINDOW:
                del recent[0]
            if len(recent) >= ROLLING_HIT_WINDOW // 2:
                rolling.append({"date": target_dates[i],
                                "value": round(sum(recent) / len(recent), 6)})
            drift, before, after = detector.add(float(miss))
            if drift:
                events.append({
                    "date": target_dates[i],
                    "index": i,
                    "error_rate_before": round(before, 6) if math.isfinite(before) else None,
                    "error_rate_after": round(after, 6) if math.isfinite(after) else None,
                    "window_after": len(detector.window),
                })
                model.reset_covariance()
        if prev_sign != 0.0 and y != 0.0:
            momentum_scored += 1
            if (y > 0) == (prev_sign > 0):
                momentum_hits += 1
        if y != 0.0:
            prev_sign = y
        model.update(x, y)

    hit_rate = (hit_total / scored) if scored else None
    momentum_rate = (momentum_hits / momentum_scored) if momentum_scored else None
    coef = {"bias": float(model.theta[0])}
    for k in range(1, lags + 1):
        coef[f"ret_lag_{k}"] = float(model.theta[k])
    if as_of is None:
        as_of = dates[-1] if dates else None
    return {
        "status": "ok",
        "measured": True,
        "model": {
            "type": "recursive_least_squares",
            "features": ["bias"] + [f"ret_lag_{k}" for k in range(1, lags + 1)],
            "target": "next simple return, percent",
            "lags": lags,
            "forgetting": forgetting,
            "protocol": "prequential (predict, score, then update)",
        },
        "detector": {
            "type": "adwin",
            "stream": "direction_miss (1 when predicted sign differs from realised sign)",
            "delta": adwin_delta,
            "max_window": max_window,
            "min_sub_window": DEFAULT_MIN_SUB,
        },
        "n_returns": int(values.size),
        "n_scored": int(scored),
        "prequential_hit_rate": None if hit_rate is None else round(hit_rate, 6),
        "momentum_baseline_hit_rate": None if momentum_rate is None else round(momentum_rate, 6),
        "rolling_hit_rate": rolling[-600:],
        "rolling_window": ROLLING_HIT_WINDOW,
        "drift_events": events[-MAX_DRIFT_EVENTS:],
        "drift_count": len(events),
        "last_drift_date": events[-1]["date"] if events else None,
        "coefficients": {k: round(v, 6) for k, v in coef.items()},
        "first_bar": dates[0] if dates else None,
        "last_bar": dates[-1] if dates else None,
        "as_of": as_of,
        "caption": (
            "Incremental model and drift monitor: a research diagnostic. Hit rates are "
            "prequential (each bar is predicted before the model sees it). Not a trading signal."
        ),
    }
