"""Adapt a saved StrategySpec into the StrategyFn shape used by the
walk-forward evaluator.

The evaluator calls ``fn(window, state) -> target exposure`` once per bar,
where ``window`` is the history up to and including the bar being decided.
Indicators in this codebase are causal (each value uses only data at or
before its own bar), so the entry and exit truth series are computed once on
the full frame and looked up by bar timestamp. That keeps a per-bar call O(1)
while the decision at bar t still depends only on data up to t.

Stop-loss and take-profit are checked on the bar close against the fill
recorded in ``state``. This is the close-based approximation; the bar-by-bar
engine in ``backtest.py`` checks them intrabar.
"""

from __future__ import annotations

from typing import Any, Callable

import pandas as pd

from showme.strategies.compute import compute
from showme.strategies.evaluate import _combine, _eval_rule
from showme.strategies.spec import StrategySpec


def spec_strategy_fn(spec: StrategySpec, df: pd.DataFrame) -> Callable[[pd.DataFrame, dict[str, Any]], int]:
    """Return a StrategyFn that replays ``spec``'s rules over ``df``."""
    if "close" not in df.columns:
        raise ValueError("bars must have a 'close' column")
    indicators = compute(df, spec.indicators)
    if spec.entry_rules:
        entry = _combine([_eval_rule(r, df, indicators) for r in spec.entry_rules],
                         spec.entry_logic).astype(bool).to_numpy()
    else:
        entry = pd.Series(False, index=df.index).to_numpy()
    if spec.exit_rules:
        exit_ = _combine([_eval_rule(r, df, indicators) for r in spec.exit_rules],
                         spec.exit_logic).astype(bool).to_numpy()
    else:
        exit_ = pd.Series(False, index=df.index).to_numpy()
    close = df["close"].to_numpy(dtype=float)
    pos_of = {ts: i for i, ts in enumerate(df.index)}
    sign = -1 if spec.position.side == "short" else 1
    sl = spec.position.stop_loss_pct
    tp = spec.position.take_profit_pct

    def fn(window: pd.DataFrame, state: dict[str, Any]) -> int:
        i = pos_of.get(window.iloc[-1, 0])
        held = int(state.get("pos", 0))
        if i is None:
            return held
        if held == 0:
            if entry[i]:
                state["entry_px"] = float(close[i])
                return sign
            return 0
        entry_px = float(state.get("entry_px", close[i]))
        move = (float(close[i]) / entry_px - 1.0) * sign if entry_px > 0 else 0.0
        stopped = sl is not None and move <= -float(sl) / 100.0
        targeted = tp is not None and move >= float(tp) / 100.0
        if bool(exit_[i]) or stopped or targeted:
            state.pop("entry_px", None)
            return 0
        return held

    return fn
