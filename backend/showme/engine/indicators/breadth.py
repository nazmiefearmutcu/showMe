"""Indicator breadth: WMA, DEMA, TEMA, Aroon, Donchian, CMF.

Pure series-to-series functions (no I/O, no signal logic) so TECH, STRA and
the scanner can share one implementation. Conventions:

* Output is aligned with the input index. Positions without enough history
  are ``NaN`` (rendered as a gap by the UI), never ``0``.
* EMA seeds with the first value and uses ``alpha = 2 / (n + 1)`` (the
  textbook recursion). DEMA and TEMA are built from that EMA.
* Aroon uses an ``n + 1`` bar window (current bar plus the previous ``n``)
  and reports the most recent extreme on ties, as TA-Lib does.
"""

from __future__ import annotations

from collections.abc import Callable

import numpy as np
import pandas as pd
from numpy.lib.stride_tricks import sliding_window_view


def _check_period(period: int) -> int:
    if not isinstance(period, int) or isinstance(period, bool) or period < 1:
        raise ValueError(f"period must be a positive integer, got {period!r}")
    return period


def wma(close: pd.Series, period: int = 20) -> pd.Series:
    """Linearly weighted moving average: newest bar has weight ``period``."""
    n = _check_period(period)
    weights = np.arange(1, n + 1, dtype=float)
    denom = weights.sum()
    return close.astype(float).rolling(n, min_periods=n).apply(
        lambda window: float(np.dot(window, weights) / denom), raw=True
    )


def ema(series: pd.Series, period: int) -> pd.Series:
    """Textbook EMA: seeded with the first value, ``alpha = 2 / (n + 1)``."""
    n = _check_period(period)
    return series.astype(float).ewm(span=n, adjust=False, min_periods=1).mean()


def dema(close: pd.Series, period: int = 20) -> pd.Series:
    """Double EMA: ``2 * EMA - EMA(EMA)``. Valid once two EMA warm-ups have passed.

    The EMA of an EMA only settles after ``2 * (n - 1)`` bars (TA-Lib lookback),
    so earlier positions are gaps, consistent with TEMA's ``3 * (n - 1)``.
    """
    n = _check_period(period)
    e1 = ema(close, n)
    e2 = ema(e1, n)
    out = 2.0 * e1 - e2
    return out.where(pd.Series(np.arange(len(out)) >= 2 * (n - 1), index=out.index))


def tema(close: pd.Series, period: int = 20) -> pd.Series:
    """Triple EMA: ``3*E1 - 3*E2 + E3``. Valid once three EMA warm-ups have passed."""
    n = _check_period(period)
    e1 = ema(close, n)
    e2 = ema(e1, n)
    e3 = ema(e2, n)
    out = 3.0 * e1 - 3.0 * e2 + e3
    return out.where(pd.Series(np.arange(len(out)) >= 3 * (n - 1), index=out.index))


def aroon(high: pd.Series, low: pd.Series, period: int = 25) -> pd.DataFrame:
    """Aroon up/down in 0..100 over an ``period + 1`` bar window.

    ``up`` is ``100 * position / period`` where ``position`` is the offset of
    the most recent highest high inside the window: a new high on the current
    bar gives 100, and a high ``period`` bars ago gives 0. ``down`` is the same
    for the lowest low.
    """
    n = _check_period(period)
    h = high.astype(float).to_numpy()
    lo = low.astype(float).to_numpy()
    up = np.full(len(h), np.nan)
    down = np.full(len(h), np.nan)
    if len(h) >= n + 1:
        hw = sliding_window_view(h, n + 1)
        lw = sliding_window_view(lo, n + 1)
        # Reversed argmax/argmin returns the first hit from the newest bar,
        # i.e. the most recent extreme; convert back to a forward position.
        pos_high = n - np.argmax(hw[:, ::-1], axis=1)
        pos_low = n - np.argmin(lw[:, ::-1], axis=1)
        up[n:] = 100.0 * pos_high / n
        down[n:] = 100.0 * pos_low / n
    idx = high.index
    return pd.DataFrame({"aroon_up": up, "aroon_down": down}, index=idx)


def donchian(high: pd.Series, low: pd.Series, period: int = 20) -> pd.DataFrame:
    """Donchian channel including the current bar: upper, lower and midline."""
    n = _check_period(period)
    upper = high.astype(float).rolling(n, min_periods=n).max()
    lower = low.astype(float).rolling(n, min_periods=n).min()
    mid = (upper + lower) / 2.0
    return pd.DataFrame({"upper": upper, "lower": lower, "mid": mid}, index=high.index)


def cmf(
    high: pd.Series, low: pd.Series, close: pd.Series, volume: pd.Series, period: int = 20
) -> pd.Series:
    """Chaikin Money Flow in [-1, 1].

    Money-flow multiplier is ``((C-L)-(H-C))/(H-L)``; a bar with ``H == L``
    contributes zero flow. Returns ``NaN`` where the windowed volume is zero.
    """
    n = _check_period(period)
    h = high.astype(float)
    lo = low.astype(float)
    c = close.astype(float)
    v = volume.astype(float)
    rng = h - lo
    mfm = (((c - lo) - (h - c)) / rng).where(rng != 0, 0.0)
    mfv = mfm * v
    num = mfv.rolling(n, min_periods=n).sum()
    den = v.rolling(n, min_periods=n).sum()
    return (num / den).where(den != 0)


BREADTH_INDICATORS: dict[str, Callable[..., pd.Series | pd.DataFrame]] = {
    "wma": wma,
    "dema": dema,
    "tema": tema,
    "aroon": aroon,
    "donchian": donchian,
    "cmf": cmf,
}
