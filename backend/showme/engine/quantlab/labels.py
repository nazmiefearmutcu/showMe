"""Supervised label generators with purging-aware outputs.

Five families: fixed horizon (sign of the forward return), triple barrier
(first touch of volatility-scaled profit or stop barriers within a horizon),
trend scanning (a t-stat search over forward windows), mean reversion (a
z-score stretch that reverts within the window) and Bollinger band position.
A label-to-signal mapping turns labels into +1 entry and -1 exit events. Each result carries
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
LABEL_CLASSES: tuple[int, ...] = (-1, 0, 1)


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
            # Every possible class counts, so an absent class (0%) is flagged too.
            full = {str(c): counts.get(str(c), 0) / total for c in LABEL_CLASSES}
            smallest_cls = min(full, key=full.get)
            smallest = full[smallest_cls]
            if smallest < MIN_CLASS_SHARE:
                warnings.append(
                    f"smallest class is {smallest * 100:.1f}% of labels (under {int(MIN_CLASS_SHARE * 100)}%)"
                    f": class {smallest_cls} has {counts.get(smallest_cls, 0)} of {total} labels"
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


def _window_stats(logp: np.ndarray, t: int, window: int) -> tuple[float, float] | None:
    """Mean and sample std (ddof=1) of log prices over bars t-window+1..t, or None."""
    if t - window + 1 < 0:
        return None
    seg = logp[t - window + 1 : t + 1]
    sd = float(np.std(seg, ddof=1))
    if not math.isfinite(sd) or sd <= 0.0:
        return None
    return float(np.mean(seg)), sd


def mean_reversion_labels(close: Sequence[float], window: int = 20, k_sigma: float = 2.0) -> LabelResult:
    """Threshold mean-reversion label on the log-price z-score over ``window`` bars.

    At bar t, z = (log p_t - mean) / std over the trailing window. A stretch is
    z <= -k_sigma (stretched low) or z >= k_sigma (stretched high). Within a
    stretch the label is +1 (stretched low that reverts to the window mean
    within the next ``window`` bars), -1 (stretched high that reverts down), or
    0 (stretched but no reversion). Bars that are not stretched are 0 (no
    setup). Labels are None when the window statistics or the future reversion
    span are not yet observed; a None is never a placeholder zero.

    The reported horizon is ``window``: every label reads ``window`` bars ahead,
    so purging must remove that many rows before a test block.
    """
    if window < 2:
        raise LabelError("window must be at least 2")
    if k_sigma <= 0 or not math.isfinite(k_sigma):
        raise LabelError("k_sigma must be a finite positive number")
    p = _clean_close(close)
    logp = np.log(p)
    n = p.size
    labels: list[int | None] = []
    for t in range(n):
        stats = _window_stats(logp, t, window)
        if stats is None or t + window >= n:
            labels.append(None)
            continue
        mu, sd = stats
        z = (logp[t] - mu) / sd
        if z <= -k_sigma:
            future = logp[t + 1 : t + window + 1]
            labels.append(1 if float(np.max(future)) >= mu else 0)
        elif z >= k_sigma:
            future = logp[t + 1 : t + window + 1]
            labels.append(-1 if float(np.min(future)) <= mu else 0)
        else:
            labels.append(0)
    return _summarise("mean_reversion", labels, window)


def bollinger_labels(close: Sequence[float], window: int = 20, k_sigma: float = 2.0) -> LabelResult:
    """Bollinger band-position label: +1 close above the upper band, -1 below the lower, 0 inside.

    Bands are the trailing ``window`` mean of log prices plus or minus
    ``k_sigma`` sample standard deviations. The label reads only bars up to t,
    but consecutive labels share ``window - 1`` bars, so the reported horizon is
    ``window`` and purging must remove that many rows before a test block.
    None before the first full window.
    """
    if window < 2:
        raise LabelError("window must be at least 2")
    if k_sigma <= 0 or not math.isfinite(k_sigma):
        raise LabelError("k_sigma must be a finite positive number")
    p = _clean_close(close)
    logp = np.log(p)
    labels: list[int | None] = []
    for t in range(p.size):
        stats = _window_stats(logp, t, window)
        if stats is None:
            labels.append(None)
            continue
        mu, sd = stats
        if logp[t] > mu + k_sigma * sd:
            labels.append(1)
        elif logp[t] < mu - k_sigma * sd:
            labels.append(-1)
        else:
            labels.append(0)
    return _summarise("bollinger", labels, window)


def label_to_signal(labels: Sequence[int | None], entry_label: int, exit_label: int) -> list[int | None]:
    """Map labels to trade events: +1 where label == entry_label, -1 where label == exit_label, else 0.

    None stays None (not yet observed). The events are aligned with the label
    series; a causal caller must shift them by the label horizon before using
    them as a position decision (see ``btfw``), because a label at bar t reads
    prices up to t + horizon.
    """
    if entry_label == exit_label:
        raise LabelError("entry_label and exit_label must differ")
    out: list[int | None] = []
    for v in labels:
        if v is None:
            out.append(None)
        elif v == entry_label:
            out.append(1)
        elif v == exit_label:
            out.append(-1)
        else:
            out.append(0)
    return out


def signal_lag(method: str, horizon: int) -> int:
    """Bars between a label's bar and the first bar its signal may act on.

    Forward-reading labels (fixed_horizon, triple_barrier, trend_scanning and
    mean_reversion) read prices up to t + horizon, so their events lag by the
    horizon. The Bollinger band-position label reads prices up to t only, so it
    acts at t. Purging still uses the horizon for every method (see LabelResult).
    """
    return 0 if method == "bollinger" else int(horizon)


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
