"""STRA label-to-signal presets (quant-ml-label-generators, wave 5).

Fixed-horizon and trend-scanning labels join mean-reversion and Bollinger as STRA signal
indicators. Each label is causal: a forward-reading label acts only after its horizon.
"""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from showme.strategies import compute, label_indicators, presets
from showme.strategies.spec import IndicatorRef


def _frame(n: int = 300, seed: int = 11) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100.0 * np.exp(np.cumsum(rng.normal(0.0, 0.01, n)))
    idx = pd.bdate_range("2021-01-01", periods=n)
    return pd.DataFrame({"open": close, "high": close * 1.01, "low": close * 0.99,
                         "close": close, "volume": np.full(n, 1_000.0)}, index=idx)


def test_label_indicators_registered_in_catalogue() -> None:
    for label_id in ("label_mean_reversion", "label_bollinger", "label_fixed_horizon", "label_trend_scanning"):
        assert label_id in label_indicators.LABEL_FUNCTIONS
        assert label_id in label_indicators.LABEL_PARAMS
        assert label_id in compute._FUNCTIONS


@pytest.mark.parametrize("label_id,params", [
    ("label_fixed_horizon", {"horizon": 5, "threshold": 0.0}),
    ("label_trend_scanning", {"window": 20}),
])
def test_new_label_series_is_event_valued_and_causal(label_id: str, params: dict) -> None:
    df = _frame()
    series = label_indicators.LABEL_FUNCTIONS[label_id](df, params)
    assert len(series) == len(df)
    observed = set(series.dropna().unique().tolist())
    assert observed <= {-1.0, 0.0, 1.0}
    # Causal shift: the first events cannot appear before the label's own window has closed.
    first = series.first_valid_index()
    assert first is not None
    assert df.index.get_loc(first) >= 1


def test_fixed_horizon_event_is_delayed_by_horizon() -> None:
    df = _frame()
    horizon = 5
    series = label_indicators.LABEL_FUNCTIONS["label_fixed_horizon"](df, {"horizon": horizon, "threshold": 0.0})
    # Labels read t + horizon, so the value at bar i is the event computed for bar i - horizon.
    # The first `horizon` bars therefore carry no event.
    assert series.iloc[:horizon].isna().all()


@pytest.mark.parametrize("kind", ["label_fixed_horizon", "label_trend_scanning"])
def test_presets_build_new_label_kinds(kind: str) -> None:
    spec = presets.preset_spec(kind, bb_period=10, k_sigma=2.0)
    assert spec.indicators[0].id == kind
    assert spec.indicators[0].params.get("window", spec.indicators[0].params.get("horizon")) == 10


def test_new_kinds_are_in_preset_kinds() -> None:
    assert "label_fixed_horizon" in presets.PRESET_KINDS
    assert "label_trend_scanning" in presets.PRESET_KINDS
    assert {"label_fixed_horizon", "label_trend_scanning"} <= presets.LABEL_KINDS


def test_indicator_ref_accepts_new_label_ids() -> None:
    ref = IndicatorRef(alias="lbl", id="label_trend_scanning", params={"window": 20})
    assert ref.id == "label_trend_scanning"
