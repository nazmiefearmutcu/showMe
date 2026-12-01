"""Label-driven series for STRA rules (quant-ml-label-generators).

Three label generators from ``showme.engine.quantlab.labels`` can be used as
indicators inside a StrategySpec: ``label_mean_reversion``, ``label_bollinger``
and ``label_fixed_horizon``. Each returns a numeric series with the label
mapped to trade events by ``label_to_signal``: +1 where the label equals
``entry_label`` (default +1), -1 where it equals ``exit_label`` (default -1),
0 otherwise, and NaN where the label is not yet observed.

Causality: a forward-reading label at bar t reads prices up to t + horizon.
The series is therefore shifted forward by the horizon, so the value a rule
sees at bar i is the event computed for bar i - horizon, which needed only
prices up to i. Without the shift a rule would act on the future. The
Bollinger label reads prices up to t only and is not shifted (see
``labels.signal_lag``).

Rules use the series like any indicator, e.g. ``lbl > literal:0.5`` for entry
and ``lbl < literal:-0.5`` for exit.
"""

from __future__ import annotations

from typing import Any, Callable

import numpy as np
import pandas as pd

from showme.engine.quantlab import labels as ql


def _param(params: dict[str, Any], name: str, default: Any) -> Any:
    return params.get(name, default)


def _label_levels(params: dict[str, Any]) -> tuple[int, int]:
    entry = int(_param(params, "entry_label", 1))
    exit_ = int(_param(params, "exit_label", -1))
    if entry not in (-1, 0, 1) or exit_ not in (-1, 0, 1):
        raise ValueError("entry_label and exit_label must be -1, 0 or 1")
    if entry == exit_:
        raise ValueError("entry_label and exit_label must differ")
    return entry, exit_


def _signal_series(df: pd.DataFrame, result: ql.LabelResult, params: dict[str, Any]) -> pd.Series:
    entry, exit_ = _label_levels(params)
    events = ql.label_to_signal(result.labels, entry, exit_)
    values = np.array([np.nan if v is None else float(v) for v in events], dtype=float)
    # Causal shift: a forward-reading label at bar t is known only once bar t + horizon
    # has closed. The Bollinger label reads prices up to t only, so it shifts by 0.
    lag = ql.signal_lag(result.method, result.horizon)
    return pd.Series(values, index=df.index, dtype=float).shift(lag)


def _compute_label_mean_reversion(df: pd.DataFrame, params: dict[str, Any]) -> pd.Series:
    result = ql.mean_reversion_labels(
        df["close"].tolist(),
        window=int(_param(params, "window", 20)),
        k_sigma=float(_param(params, "k_sigma", 2.0)),
    )
    return _signal_series(df, result, params)


def _compute_label_bollinger(df: pd.DataFrame, params: dict[str, Any]) -> pd.Series:
    result = ql.bollinger_labels(
        df["close"].tolist(),
        window=int(_param(params, "window", 20)),
        k_sigma=float(_param(params, "k_sigma", 2.0)),
    )
    return _signal_series(df, result, params)


def _compute_label_fixed_horizon(df: pd.DataFrame, params: dict[str, Any]) -> pd.Series:
    result = ql.fixed_horizon_labels(
        df["close"].tolist(),
        horizon=int(_param(params, "horizon", 5)),
        threshold=float(_param(params, "threshold", 0.0)),
    )
    return _signal_series(df, result, params)


def _compute_label_trend_scanning(df: pd.DataFrame, params: dict[str, Any]) -> pd.Series:
    """Trend-scanning label: the sign of the best-fitting trend slope over windows up to ``window``."""
    window_max = int(_param(params, "window", 20))
    result = ql.trend_scanning_labels(
        df["close"].tolist(),
        window_min=min(5, window_max),
        window_max=window_max,
    )
    return _signal_series(df, result, params)


# Parameter names each label id reads from its IndicatorRef.params (used by BTUNE sweep checks).
LABEL_PARAMS: dict[str, tuple[str, ...]] = {
    "label_mean_reversion": ("window", "k_sigma", "entry_label", "exit_label"),
    "label_bollinger": ("window", "k_sigma", "entry_label", "exit_label"),
    "label_fixed_horizon": ("horizon", "threshold", "entry_label", "exit_label"),
    "label_trend_scanning": ("window", "entry_label", "exit_label"),
}

LABEL_FUNCTIONS: dict[str, Callable[[pd.DataFrame, dict[str, Any]], pd.Series]] = {
    "label_mean_reversion": _compute_label_mean_reversion,
    "label_bollinger": _compute_label_bollinger,
    "label_fixed_horizon": _compute_label_fixed_horizon,
    "label_trend_scanning": _compute_label_trend_scanning,
}

__all__ = ["LABEL_FUNCTIONS", "LABEL_PARAMS"]
