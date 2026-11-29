"""Supervised label generators with purging-aware outputs.

Three families: fixed horizon (sign of the forward return), triple barrier
(first touch of volatility-scaled profit or stop barriers within a horizon)
and trend scanning (a t-stat search over forward windows). Each result carries
its label horizon: a label built from bars t+1..t+H overlaps the following
H-1 samples, so cross-validation must purge that many rows before a test block.

Labels are None where the future is not yet observed. They are never zero as
a placeholder.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Sequence

import numpy as np

MIN_CLASS_SHARE = 0.10


class LabelError(ValueError):
    """Raised for invalid label parameters or too little data."""


@dataclass
class LabelResult:
    method: str
    labels: list[int | None]
    horizon: int
    purge_bars: int
    class_counts: dict[str, int]
    class_share: dict[str, float]
    warnings: list[str] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {
            "method": self.method,
            "labels": self.labels,
            "horizon": self.horizon,
            "purge_bars": self.purge_bars,
            "class_counts": self.class_counts,
            "class_share": self.class_share,
            "warnings": self.warnings,
        }


def _clean_close(close: Sequence[float]) -> np.ndarray:
    arr = np.asarray(list(close), dtype=float)
    if arr.ndim != 1 or arr.size < 3:
        raise LabelError("at least three closing prices are required")
    if not np.all(np.isfinite(arr)) or np.any(arr <= 0):
        raise LabelError("closing prices must be finite and positive")
    return arr


def _summarise(method: str, labels: list[int | None], horizon: int) -> LabelResult:
    observed = [v for v in labels if v is not None]
    counts: dict[str, int] = {}
    for v in observed:
        counts[str(v)] = counts.get(str(v), 0) + 1
    total = len(observed)
    share = {k: (c / total if total else 0.0) for k, c in counts.items()}
    warnings: list[str] = []
    if total:
        if len(counts) < 2:
            warnings.append("only one label class observed; a classifier cannot learn from it")
        else:
            smallest = min(share.values())
            if smallest < MIN_CLASS_SHARE:
                warnings.append(
                    f"smallest class is {smallest * 100:.1f}% of labels (under {int(MIN_CLASS_SHARE * 100)}%)"
                )
    return LabelResult(
        method=method,
        labels=labels,
        horizon=int(horizon),
        purge_bars=int(horizon),
        class_counts=counts,
        class_share=share,
        warnings=warnings,
    )


def fixed_horizon_labels(close: Sequence[float], horizon: int = 5, threshold: float = 0.0) -> LabelResult:
    """Sign of the forward return over `horizon` bars; 0 inside +/- threshold."""
    if horizon < 1:
        raise LabelError("horizon must be at least 1")
    if threshold < 0:
        raise LabelError("threshold must be non-negative")
    p = _clean_close(close)
    n = p.size
    labels: list[int | None] = []
    for t in range(n):
        if t + horizon >= n:
            labels.append(None)
            continue
        r = p[t + horizon] / p[t] - 1.0
        if r > threshold:
            labels.append(1)
        elif r < -threshold:
            labels.append(-1)
        else:
            labels.append(0)
    return _summarise("fixed_horizon", labels, horizon)


def triple_barrier_labels(
    close: Sequence[float],
    horizon: int = 10,
    profit_mult: float = 1.0,
    stop_mult: float = 1.0,
    vol_window: int = 20,
) -> LabelResult:
    """Label +1 / -1 / 0 by the first barrier touched within `horizon` bars.

    Barriers sit at log-price offsets of profit_mult and stop_mult times the
    rolling standard deviation of log returns. If neither is touched by the
    horizon (vertical barrier) the label is 0. Touches are checked on closes.
    """
    if horizon < 1:
        raise LabelError("horizon must be at least 1")
    if profit_mult <= 0 or stop_mult <= 0:
        raise LabelError("barrier multipliers must be positive")
    if vol_window < 2:
        raise LabelError("vol_window must be at least 2")
    p = _clean_close(close)
    n = p.size
    rets = np.diff(np.log(p), prepend=np.nan)
    vol = np.full(n, np.nan)
    for t in range(vol_window, n):
        window = rets[t - vol_window + 1 : t + 1]
        if np.all(np.isfinite(window)):
            vol[t] = float(np.std(window, ddof=1))
    logp = np.log(p)
    labels: list[int | None] = []
    for t in range(n):
        sigma = vol[t]
        if not np.isfinite(sigma) or sigma <= 0 or t + horizon >= n:
            labels.append(None)
            continue
        upper = logp[t] + profit_mult * sigma
        lower = logp[t] - stop_mult * sigma
        label = 0
        for k in range(1, horizon + 1):
            if logp[t + k] >= upper:
                label = 1
                break
            if logp[t + k] <= lower:
                label = -1
                break
        labels.append(label)
    return _summarise("triple_barrier", labels, horizon)


def _t_stat_slope(y: np.ndarray) -> float:
    """t-statistic of the OLS slope of y against the time index (0 when undefined)."""
    m = y.size
    if m < 3:
        return 0.0
    x = np.arange(m, dtype=float)
    xm = x - x.mean()
    sxx = float(np.dot(xm, xm))
    if sxx == 0.0:
        return 0.0
    yc = y - y.mean()
    slope = float(np.dot(xm, yc) / sxx)
    resid = yc - slope * xm
    s2 = float(np.dot(resid, resid)) / (m - 2)
    if s2 <= 0.0:
        if slope == 0.0:
            return 0.0
        return math.copysign(math.inf, slope)
    return slope / math.sqrt(s2 / sxx)


def trend_scanning_labels(
    close: Sequence[float],
    window_min: int = 5,
    window_max: int = 20,
    t_threshold: float = 2.0,
) -> LabelResult:
    """For each bar take the forward window with the largest |t| of the log-price slope.

    Label is sign(t) when |t| exceeds t_threshold, otherwise 0. The reported
    horizon is window_max, the length the purge must cover.
    """
    if window_min < 3 or window_max < window_min:
        raise LabelError("windows must satisfy 3 <= window_min <= window_max")
    if t_threshold < 0:
        raise LabelError("t_threshold must be non-negative")
    p = _clean_close(close)
    logp = np.log(p)
    n = p.size
    labels: list[int | None] = []
    for t in range(n):
        # A label needs the full longest window; a truncated window would make
        # the tail labels follow a different rule and hide the purge length.
        if t + window_max >= n:
            labels.append(None)
            continue
        best_t = 0.0
        for w in range(window_min, window_max + 1):
            tt = _t_stat_slope(logp[t : t + w + 1])
            if abs(tt) > abs(best_t):
                best_t = tt
        if abs(best_t) > t_threshold:
            labels.append(1 if best_t > 0 else -1)
        else:
            labels.append(0)
    return _summarise("trend_scanning", labels, window_max)


def purged_train_mask(n: int, train_end: int, purge_bars: int) -> np.ndarray:
    """Boolean mask of training rows [0, train_end) with the last purge_bars rows removed.

    Those rows have labels that look into the test block starting at train_end.
    """
    if n < 0 or train_end < 0 or purge_bars < 0:
        raise LabelError("n, train_end and purge_bars must be non-negative")
    mask = np.zeros(n, dtype=bool)
    cut = max(0, min(train_end, n) - purge_bars)
    mask[:cut] = True
    return mask
