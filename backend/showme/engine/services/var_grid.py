"""VaR by method, confidence and horizon, with a rolling exceedance back-test.

Pure numpy, no network. Inputs are daily portfolio returns (decimal, one per
common return date). Every value is a loss fraction (positive = loss). A
horizon or confidence that the sample cannot support is returned as None, never
as zero, so the grid shows a gap where the history is too short.

Methods:
- parametric: normal variance-covariance, mu*h + z*sigma*sqrt(h).
- historical: empirical quantile of non-overlapping h-day sums.
- cornish_fisher: normal quantile adjusted for sample skew and excess kurtosis
  (Cornish-Fisher expansion), with skew scaled by 1/sqrt(h) and kurtosis by 1/h.
"""

from __future__ import annotations

import math
from statistics import NormalDist
from typing import Any

import numpy as np

CONFIDENCE_LEVELS: tuple[float, ...] = (0.90, 0.95, 0.99)
HORIZONS_DAYS: tuple[int, ...] = (1, 5, 10, 20)
METHODS: tuple[str, ...] = ("parametric", "historical", "cornish_fisher")
# Non-overlapping h-day blocks needed before a historical quantile is reported.
MIN_BLOCKS = 20
# Daily observations needed before skew and kurtosis are estimated.
MIN_MOMENT_OBSERVATIONS = 30
# Trailing window for the rolling one-day back-test.
BACKTEST_WINDOW = 252
# Below this many daily observations the grid carries a short-sample warning.
SHORT_SAMPLE = 252


def _clean(daily: Any) -> np.ndarray:
    arr = np.asarray(daily, dtype=float).ravel()
    return arr[np.isfinite(arr)]


def _z_upper(confidence: float) -> float:
    """Positive z such that a standard-normal loss exceeds it with probability 1 - confidence."""
    return NormalDist().inv_cdf(confidence)


def cornish_fisher_z(z: float, skew: float, excess_kurtosis: float) -> float:
    """Cornish-Fisher adjusted quantile of a standard variate for the given tail point z."""
    return (
        z
        + (z * z - 1.0) * skew / 6.0
        + (z ** 3 - 3.0 * z) * excess_kurtosis / 24.0
        - (2.0 * z ** 3 - 5.0 * z) * skew * skew / 36.0
    )


def parametric_loss(daily: Any, confidence: float, horizon: int) -> float | None:
    x = _clean(daily)
    if x.size < 2 or not 0.0 < confidence < 1.0 or horizon < 1:
        return None
    mu = float(x.mean())
    sigma = float(x.std(ddof=1))
    z = _z_upper(confidence)
    return float(-mu * horizon + z * sigma * math.sqrt(horizon))


def historical_loss(daily: Any, confidence: float, horizon: int) -> float | None:
    x = _clean(daily)
    if not 0.0 < confidence < 1.0 or horizon < 1:
        return None
    blocks = len(x) // horizon
    if blocks < MIN_BLOCKS:
        return None
    sums = x[: blocks * horizon].reshape(blocks, horizon).sum(axis=1)
    return float(np.quantile(-sums, confidence))


def cornish_fisher_loss(daily: Any, confidence: float, horizon: int) -> float | None:
    x = _clean(daily)
    if x.size < MIN_MOMENT_OBSERVATIONS or not 0.0 < confidence < 1.0 or horizon < 1:
        return None
    mu = float(x.mean())
    sigma = float(x.std(ddof=1))
    if sigma <= 0.0 or not math.isfinite(sigma):
        return None
    centred = (x - mu) / sigma
    skew = float(np.mean(centred ** 3))
    excess_kurtosis = float(np.mean(centred ** 4) - 3.0)
    # Lower-tail point of the return distribution; the loss is its negation.
    z_tail = -_z_upper(confidence)
    z_adj = cornish_fisher_z(z_tail, skew / math.sqrt(horizon), excess_kurtosis / horizon)
    quantile_return = mu * horizon + sigma * math.sqrt(horizon) * z_adj
    return float(-quantile_return)


_LOSS_FUNCTIONS = {
    "parametric": parametric_loss,
    "historical": historical_loss,
    "cornish_fisher": cornish_fisher_loss,
}


def loss_for(method: str, daily: Any, confidence: float, horizon: int) -> float | None:
    fn = _LOSS_FUNCTIONS.get(method)
    if fn is None:
        raise ValueError(f"unknown VaR method {method!r}")
    return fn(daily, confidence, horizon)


def exceedance_backtest(daily: Any, confidence: float, window: int = BACKTEST_WINDOW) -> dict[str, Any]:
    """Rolling one-day historical VaR; counts days whose realised loss exceeded it.

    Each day t >= window is tested against the VaR estimated from the previous
    ``window`` days only, so the test never looks ahead.
    """
    x = _clean(daily)
    base = {"confidence": confidence, "window": window}
    if x.size <= window + MIN_BLOCKS:
        return {**base, "status": "insufficient_history", "tested_days": 0,
                "exceedances": None, "expected_exceedances": None, "exceedance_rate": None}
    exceed = 0
    tested = 0
    for t in range(window, x.size):
        var = float(np.quantile(-x[t - window:t], confidence))
        tested += 1
        if -x[t] > var:
            exceed += 1
    return {
        **base,
        "status": "ok",
        "tested_days": tested,
        "exceedances": exceed,
        "expected_exceedances": (1.0 - confidence) * tested,
        "exceedance_rate": exceed / tested,
    }


def sample_warning(observations: int) -> str | None:
    if observations < SHORT_SAMPLE:
        return (f"Only {observations} daily return observations (under {SHORT_SAMPLE}); "
                "tail estimates at 99% and long horizons are unstable.")
    return None


def build_grid(
    daily: Any,
    confidences: tuple[float, ...] = CONFIDENCE_LEVELS,
    horizons: tuple[int, ...] = HORIZONS_DAYS,
) -> dict[str, Any]:
    """Method x confidence x horizon grid plus the exceedance back-test per confidence."""
    x = _clean(daily)
    rows: list[dict[str, Any]] = []
    for method in METHODS:
        for confidence in confidences:
            for horizon in horizons:
                value = loss_for(method, x, confidence, horizon)
                rows.append({
                    "method": method,
                    "confidence": confidence,
                    "horizon_days": horizon,
                    "var_pct": value,
                })
    return {
        "methods": list(METHODS),
        "confidences": list(confidences),
        "horizons": list(horizons),
        "rows": rows,
        "observations": int(x.size),
        "sample_warning": sample_warning(int(x.size)),
        "backtests": [exceedance_backtest(x, c) for c in confidences],
    }
