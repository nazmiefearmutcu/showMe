"""Signal-mode presets: StrategySpec templates built from catalogue indicators.

Four families, each a plain rule set the rule builder can edit afterwards:

* ``crossover``       fast SMA crosses above slow SMA (exit on the reverse cross).
* ``threshold``       RSI crosses up through ``lower`` (entry) and up through
                      ``upper`` (exit): an oscillator level signal.
* ``breakout``        close crosses above the upper Bollinger band (entry) and
                      below the middle band (exit). A Donchian channel is not
                      used because it includes the current bar, so a close can
                      never cross above its upper line.
* ``mean_reversion``  close drops below the lower Bollinger band (entry) and
                      recovers above the middle band (exit).
* ``label_mean_reversion``  the mean-reversion label (quant labels) as a signal:
                      +1 entry (stretched low that reverts), -1 exit.
* ``label_bollinger``  the Bollinger band-position label as a signal: +1 entry
                      (close above the upper band), -1 exit (below the lower band).

Templates reference catalogue ids only (sma, rsi, bollinger_upper,
bollinger_lower, bollinger_bands), so a preset validates against the same
catalogue as a hand-built spec.
"""

from __future__ import annotations

from typing import Any

from showme.strategies.spec import IndicatorRef, Rule, StrategySpec

PRESET_KINDS: tuple[str, ...] = (
    "crossover", "threshold", "breakout", "mean_reversion",
    "label_mean_reversion", "label_bollinger", "label_fixed_horizon", "label_trend_scanning",
)
# Label presets read one label indicator; the entry and exit rules test its +1 / -1 event values.
LABEL_KINDS: frozenset[str] = frozenset(
    {"label_mean_reversion", "label_bollinger", "label_fixed_horizon", "label_trend_scanning"}
)


def _check_int(name: str, value: int, lo: int, hi: int) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or not lo <= value <= hi:
        raise ValueError(f"{name} must be an integer between {lo} and {hi}")
    return value


def _check_num(name: str, value: float, lo: float, hi: float) -> float:
    number = float(value)
    if not lo <= number <= hi:
        raise ValueError(f"{name} must be between {lo} and {hi}")
    return number


def preset_spec(
    kind: str,
    *,
    name: str | None = None,
    timeframe: str = "1d",
    fast: int = 10,
    slow: int = 30,
    rsi_period: int = 14,
    lower: float = 30.0,
    upper: float = 70.0,
    bb_period: int = 20,
    k_sigma: float = 2.0,
) -> StrategySpec:
    """Return an unsaved StrategySpec for one signal mode.

    Raises ValueError for an unknown kind or an out-of-range parameter. The
    result is a draft: it has a fresh id and is not persisted.
    """
    if kind not in PRESET_KINDS:
        raise ValueError(f"unknown signal mode '{kind}'; choose one of {list(PRESET_KINDS)}")
    label = name or f"{kind.replace('_', ' ')} preset"
    if kind == "crossover":
        fast = _check_int("fast", fast, 2, 500)
        slow = _check_int("slow", slow, 2, 500)
        if fast >= slow:
            raise ValueError("fast must be shorter than slow")
        return StrategySpec(
            name=label, timeframe=timeframe, description="SMA crossover preset",
            indicators=[
                IndicatorRef(alias="fast_ma", id="sma", params={"period": fast}),
                IndicatorRef(alias="slow_ma", id="sma", params={"period": slow}),
            ],
            entry_rules=[Rule(kind="crosses_above", left="fast_ma", right="slow_ma")],
            exit_rules=[Rule(kind="crosses_below", left="fast_ma", right="slow_ma")],
        )
    if kind == "threshold":
        rsi_period = _check_int("rsi_period", rsi_period, 2, 200)
        lower = _check_num("lower", lower, 0.0, 100.0)
        upper = _check_num("upper", upper, 0.0, 100.0)
        if lower >= upper:
            raise ValueError("lower must be below upper")
        return StrategySpec(
            name=label, timeframe=timeframe, description="RSI threshold preset",
            indicators=[IndicatorRef(alias="rsi_v", id="rsi", params={"period": rsi_period})],
            entry_rules=[Rule(kind="crosses_above", left="rsi_v", right=f"literal:{lower:g}")],
            exit_rules=[Rule(kind="crosses_above", left="rsi_v", right=f"literal:{upper:g}")],
        )
    bb_period = _check_int("bb_period", bb_period, 2, 500)
    k_sigma = _check_num("k_sigma", k_sigma, 0.1, 10.0)
    if kind in LABEL_KINDS:
        label_id = kind
        if kind == "label_fixed_horizon":
            # Forward-return sign over the horizon; a zero threshold labels every bar up or down.
            label_params: dict[str, Any] = {"horizon": bb_period, "threshold": 0.0}
        elif kind == "label_trend_scanning":
            label_params = {"window": bb_period}
        else:
            label_params = {"window": bb_period, "k_sigma": k_sigma}
        return StrategySpec(
            name=label, timeframe=timeframe,
            description=f"{label_id.replace('_', ' ')} preset (window {bb_period})",
            indicators=[IndicatorRef(alias="lbl", id=label_id, params=label_params)],
            entry_rules=[Rule(kind="greater_than", left="lbl", right="literal:0.5")],
            exit_rules=[Rule(kind="less_than", left="lbl", right="literal:-0.5")],
        )
    bands = [
        IndicatorRef(alias="bb_upper", id="bollinger_upper",
                     params={"period": bb_period, "num_std": k_sigma}),
        IndicatorRef(alias="bb_lower", id="bollinger_lower",
                     params={"period": bb_period, "num_std": k_sigma}),
        IndicatorRef(alias="bb_mid", id="bollinger_bands", params={"period": bb_period}),
    ]
    if kind == "breakout":
        return StrategySpec(
            name=label, timeframe=timeframe, description="Bollinger breakout preset",
            indicators=bands,
            entry_rules=[Rule(kind="crosses_above", left="close", right="bb_upper")],
            exit_rules=[Rule(kind="crosses_below", left="close", right="bb_mid")],
        )
    return StrategySpec(  # mean_reversion
        name=label, timeframe=timeframe, description="Bollinger mean-reversion preset",
        indicators=bands,
        entry_rules=[Rule(kind="less_than", left="close", right="bb_lower")],
        exit_rules=[Rule(kind="greater_than", left="close", right="bb_mid")],
    )


__all__ = ["LABEL_KINDS", "PRESET_KINDS", "preset_spec"]
