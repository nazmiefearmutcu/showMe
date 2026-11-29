"""quant-ml-label-generators: label indicators as STRA rule operands, causally shifted."""

from __future__ import annotations

import math

import numpy as np
import pandas as pd
import pytest

from showme.engine.quantlab import labels as ql
from showme.strategies.compute import compute, computable_indicator_ids
from showme.strategies.evaluate import evaluate
from showme.strategies.presets import preset_spec
from showme.strategies.spec import IndicatorRef, Rule, StrategySpec


def _frame(close: list[float]) -> pd.DataFrame:
    idx = pd.date_range("2026-01-01", periods=len(close), freq="D", tz="UTC")
    c = np.asarray(close, dtype=float)
    return pd.DataFrame({"open": c, "high": c, "low": c, "close": c, "volume": 1.0}, index=idx)


def _series_with_stretch() -> list[float]:
    # Flat, then a sharp drop (stretched low), then recovery back toward the mean.
    base = [100.0 + 0.2 * math.sin(i / 3.0) for i in range(40)]
    drop = [80.0, 79.0, 81.0, 88.0, 95.0, 100.0]
    return base + drop + [100.0] * 20


@pytest.mark.parametrize("label_id", ["label_mean_reversion", "label_bollinger", "label_fixed_horizon"])
def test_label_ids_are_computable(label_id):
    assert label_id in computable_indicator_ids()


def test_label_series_is_shifted_by_horizon_and_never_uses_future_bars():
    close = _series_with_stretch()
    df = _frame(close)
    params = {"window": 10, "k_sigma": 1.5}
    series = compute(df, [IndicatorRef(alias="lbl", id="label_mean_reversion", params=params)])["lbl"]
    raw = ql.mean_reversion_labels(close, window=10, k_sigma=1.5)
    events = ql.label_to_signal(raw.labels, 1, -1)
    h = raw.horizon
    # value at bar i is the event of bar i - h, so it only depends on prices up to i
    for i in range(len(close)):
        if i < h:
            assert math.isnan(series.iloc[i])
        else:
            e = events[i - h]
            if e is None:
                assert math.isnan(series.iloc[i])
            else:
                assert series.iloc[i] == float(e)


def test_truncating_the_future_does_not_change_past_values():
    close = _series_with_stretch()
    full = compute(_frame(close), [IndicatorRef(alias="lbl", id="label_bollinger", params={"window": 8})])["lbl"]
    cut_at = 45
    partial = compute(_frame(close[:cut_at]), [IndicatorRef(alias="lbl", id="label_bollinger", params={"window": 8})])["lbl"]
    for i in range(cut_at):
        a, b = full.iloc[i], partial.iloc[i]
        assert (math.isnan(a) and math.isnan(b)) or a == b


def test_entry_and_exit_levels_must_differ_and_be_valid():
    df = _frame(_series_with_stretch())
    bad = IndicatorRef(alias="lbl", id="label_fixed_horizon", params={"entry_label": 1, "exit_label": 1})
    # compute() turns the error into a NaN series rather than raising
    out = compute(df, [bad])["lbl"]
    assert out.isna().all()


def test_label_mean_reversion_rule_fires_entry_and_exit():
    close = _series_with_stretch()
    spec = StrategySpec(
        name="label-mr",
        timeframe="1d",
        indicators=[IndicatorRef(alias="lbl", id="label_mean_reversion", params={"window": 10, "k_sigma": 1.5})],
        entry_rules=[Rule(kind="greater_than", left="lbl", right="literal:0.5")],
        exit_rules=[Rule(kind="less_than", left="lbl", right="literal:-0.5")],
    )
    events = evaluate(spec, _frame(close))
    kinds = [e.kind for e in events]
    assert len(kinds) >= 2 and kinds[0] == "entry"
    # the state machine alternates entry and exit, and the stretch produces both
    for a, b in zip(kinds, kinds[1:]):
        assert a != b
    assert "exit" in kinds


def test_label_preset_validates_and_maps_to_label_levels():
    spec = preset_spec("label_mean_reversion", bb_period=15, k_sigma=1.5)
    assert spec.indicators[0].id == "label_mean_reversion"
    assert spec.indicators[0].params == {"window": 15, "k_sigma": 1.5}
    spec.validate_against_catalog(set(computable_indicator_ids()))
    assert preset_spec("label_bollinger").indicators[0].id == "label_bollinger"


def test_label_indicator_rejects_bad_levels_as_nan_not_zero():
    df = _frame(_series_with_stretch())
    out = compute(df, [IndicatorRef(alias="lbl", id="label_fixed_horizon", params={"entry_label": 2})])["lbl"]
    assert out.isna().all()
