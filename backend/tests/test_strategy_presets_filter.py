"""quant-indicator-signal-sweeps: signal-mode presets and the optional rule filter."""

from __future__ import annotations

import math

import numpy as np
import pandas as pd
import pytest
from pydantic import ValidationError

from showme.strategies.compute import computable_indicator_ids
from showme.strategies.evaluate import _eval_rule, evaluate
from showme.strategies.presets import PRESET_KINDS, preset_spec
from showme.strategies.spec import IndicatorRef, Rule, RuleFilter, StrategySpec


@pytest.mark.parametrize("kind", PRESET_KINDS)
def test_every_preset_validates_against_the_catalogue(kind):
    spec = preset_spec(kind)
    spec.validate_against_catalog(set(computable_indicator_ids()))
    assert spec.entry_rules and spec.exit_rules


def test_crossover_preset_is_fast_over_slow():
    spec = preset_spec("crossover", fast=5, slow=20)
    by_alias = {r.alias: r for r in spec.indicators}
    assert by_alias["fast_ma"].id == "sma" and by_alias["fast_ma"].params == {"period": 5}
    assert by_alias["slow_ma"].params == {"period": 20}
    assert spec.entry_rules[0].kind == "crosses_above"
    assert spec.exit_rules[0].kind == "crosses_below"


def test_threshold_preset_uses_rsi_levels():
    spec = preset_spec("threshold", lower=25, upper=75)
    assert spec.indicators[0].id == "rsi"
    assert spec.entry_rules[0].right == "literal:25"
    assert spec.exit_rules[0].right == "literal:75"


def test_breakout_uses_bollinger_not_donchian():
    spec = preset_spec("breakout")
    ids = {r.id for r in spec.indicators}
    assert "donchian" not in ids
    assert ids == {"bollinger_upper", "bollinger_lower", "bollinger_bands"}


def test_mean_reversion_preset_enters_below_lower_band():
    spec = preset_spec("mean_reversion", bb_period=30, k_sigma=2.5)
    assert spec.entry_rules[0].kind == "less_than" and spec.entry_rules[0].right == "bb_lower"
    assert spec.exit_rules[0].right == "bb_mid"
    lower = next(r for r in spec.indicators if r.alias == "bb_lower")
    assert lower.params == {"period": 30, "num_std": 2.5}


@pytest.mark.parametrize("kwargs", [
    {"kind": "crossover", "fast": 30, "slow": 10},
    {"kind": "threshold", "lower": 80, "upper": 20},
    {"kind": "mean_reversion", "k_sigma": 0},
    {"kind": "crossover", "fast": True, "slow": 30},
])
def test_preset_rejects_bad_parameters(kwargs):
    kind = kwargs.pop("kind")
    with pytest.raises(ValueError):
        preset_spec(kind, **kwargs)


def test_unknown_signal_mode_is_refused():
    with pytest.raises(ValueError):
        preset_spec("moon_phase")


def _trend_frame(n: int = 60) -> pd.DataFrame:
    close = np.linspace(100.0, 120.0, n)
    index = pd.bdate_range("2026-01-01", periods=n)
    return pd.DataFrame({"open": close, "high": close * 1.001, "low": close * 0.999,
                         "close": close, "volume": 1000.0}, index=index)


def test_filter_gates_a_rule_to_bars_where_the_gate_holds():
    df = _trend_frame()
    rule = Rule(kind="greater_than", left="close", right="literal:0",
                filter=RuleFilter(operand="close", kind="greater_than", threshold=110.0))
    truth = _eval_rule(rule, df, {})
    assert bool(truth.iloc[0]) is False  # close 100 fails the gate
    assert bool(truth.iloc[-1]) is True  # close 120 passes it
    ungated = _eval_rule(rule.model_copy(update={"filter": None}), df, {})
    assert bool(ungated.all())


def test_filter_uses_an_indicator_alias():
    df = _trend_frame()
    ind = {"slow": pd.Series(np.full(len(df), 200.0), index=df.index)}
    rule = Rule(kind="greater_than", left="close", right="literal:0",
                filter=RuleFilter(operand="slow", kind="less_than", threshold=300.0))
    assert bool(_eval_rule(rule, df, ind).all())


def test_filter_is_false_during_warmup_nan():
    df = _trend_frame()
    ind = {"gate": pd.Series(np.nan, index=df.index)}
    rule = Rule(kind="greater_than", left="close", right="literal:0",
                filter=RuleFilter(operand="gate", kind="greater_than", threshold=0.0))
    assert not bool(_eval_rule(rule, df, ind).any())


def test_filter_changes_spec_events():
    # A dip then a rally: the fast SMA crosses above the slow SMA during the rise.
    close = np.concatenate([np.linspace(120.0, 100.0, 40), np.linspace(100.0, 130.0, 60)])
    index = pd.bdate_range("2026-01-01", periods=len(close))
    df = pd.DataFrame({"open": close, "high": close * 1.001, "low": close * 0.999,
                       "close": close, "volume": 1000.0}, index=index)
    base = StrategySpec(
        name="gated",
        indicators=[IndicatorRef(alias="fast_ma", id="sma", params={"period": 3}),
                    IndicatorRef(alias="slow_ma", id="sma", params={"period": 8})],
        entry_rules=[Rule(kind="crosses_above", left="fast_ma", right="slow_ma")],
        exit_rules=[Rule(kind="crosses_below", left="fast_ma", right="slow_ma")],
    )
    gated = base.model_copy(deep=True)
    gated.entry_rules[0].filter = RuleFilter(operand="close", kind="greater_than", threshold=1e9)
    assert [e for e in evaluate(base, df) if e.kind == "entry"], "ungated spec must enter"
    assert [e for e in evaluate(gated, df) if e.kind == "entry"] == []


def test_filter_operand_must_exist_in_the_spec():
    spec = StrategySpec(
        name="bad",
        indicators=[IndicatorRef(alias="fast_ma", id="sma", params={"period": 3})],
        entry_rules=[Rule(kind="greater_than", left="close", right="literal:1",
                          filter=RuleFilter(operand="ghost", threshold=1.0))],
    )
    with pytest.raises(ValueError, match="unknown filter operand"):
        spec.validate_against_catalog(set(computable_indicator_ids()))


def test_filter_threshold_must_be_finite():
    with pytest.raises(ValidationError):
        RuleFilter(operand="close", threshold=math.nan)


def test_filter_round_trips_through_json():
    spec = preset_spec("crossover")
    spec.entry_rules[0].filter = RuleFilter(operand="close", kind="less_than", threshold=50.0)
    back = StrategySpec.from_json(spec.to_json())
    assert back.entry_rules[0].filter == RuleFilter(operand="close", kind="less_than", threshold=50.0)
