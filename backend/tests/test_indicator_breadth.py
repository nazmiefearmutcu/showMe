"""Textbook-value tests for the breadth indicators (showme.engine.indicators.breadth)."""
from __future__ import annotations

import math

import pandas as pd
import pytest

from showme.engine.indicators.breadth import (
    BREADTH_INDICATORS,
    aroon,
    cmf,
    dema,
    donchian,
    ema,
    tema,
    wma,
)


def _s(values):
    return pd.Series(values, dtype=float)


def _is_gap(x) -> bool:
    return x is None or (isinstance(x, float) and math.isnan(x))


def test_wma_textbook_weights_and_gaps():
    out = wma(_s([1, 2, 3, 4, 5]), 3)
    # (1*1 + 2*2 + 3*3) / 6 and (2*1 + 3*2 + 4*3) / 6 ... newest weight is largest
    assert _is_gap(out.iloc[0]) and _is_gap(out.iloc[1])
    assert out.iloc[2] == pytest.approx(14 / 6)
    assert out.iloc[3] == pytest.approx(20 / 6)
    assert out.iloc[4] == pytest.approx(26 / 6)


def test_ema_textbook_recursion_alpha_two_over_n_plus_one():
    out = ema(_s([1, 2, 3]), 3)  # alpha = 0.5, seeded with first value
    assert out.tolist() == pytest.approx([1.0, 1.5, 2.25])


def test_dema_matches_explicit_formula():
    values = [1.0, 4.0, 2.0, 8.0, 5.0, 7.0, 3.0, 9.0]
    n = 3
    alpha = 2 / (n + 1)

    def ewm(xs):
        out = [xs[0]]
        for x in xs[1:]:
            out.append(alpha * x + (1 - alpha) * out[-1])
        return out

    e1 = ewm(values)
    e2 = ewm(e1)
    expected = [2 * a - b for a, b in zip(e1, e2)]
    got = dema(_s(values), n)
    # TA-Lib lookback for DEMA is 2 * (n - 1): earlier bars are gaps, not partial values.
    for i in range(2 * (n - 1), len(values)):
        assert got.iloc[i] == pytest.approx(expected[i])
    assert _is_gap(got.iloc[0])
    assert _is_gap(got.iloc[2 * (n - 1) - 1])


def test_dema_constant_series_is_constant_after_lookback():
    out = dema(_s([7.0] * 10), 3)
    assert _is_gap(out.iloc[3])
    assert out.iloc[4] == pytest.approx(7.0)


def test_tema_constant_series_returns_constant_after_warmup():
    out = tema(_s([10.0] * 12), 3)
    assert _is_gap(out.iloc[5])
    assert out.iloc[6] == pytest.approx(10.0)
    assert out.iloc[11] == pytest.approx(10.0)


def test_aroon_monotonic_rise_is_100_up_and_0_down():
    highs = _s([1, 2, 3, 4, 5, 6])
    lows = _s([0, 1, 2, 3, 4, 5])
    out = aroon(highs, lows, 3)
    assert _is_gap(out["aroon_up"].iloc[2])
    assert out["aroon_up"].iloc[3] == pytest.approx(100.0)
    assert out["aroon_down"].iloc[3] == pytest.approx(0.0)
    assert out["aroon_up"].iloc[5] == pytest.approx(100.0)


def test_aroon_extreme_positions_in_window():
    highs = _s([1, 2, 3, 2, 1])
    lows = _s([3, 2, 1, 2, 3])
    out = aroon(highs, lows, 3)
    # window [1,2,3,2] -> high 3 at offset 2 -> 2/3 of 100
    assert out["aroon_up"].iloc[3] == pytest.approx(200 / 3)
    # lows window [3,2,1,2] -> low 1 at offset 2 -> 200/3
    assert out["aroon_down"].iloc[3] == pytest.approx(200 / 3)
    # highs window [2,3,2,1]: high 3 at offset 1 -> 100/3
    # lows window [2,1,2,3]: low 1 at offset 1 -> 100/3
    assert out["aroon_up"].iloc[4] == pytest.approx(100 / 3)
    assert out["aroon_down"].iloc[4] == pytest.approx(100 / 3)


def test_donchian_channel_includes_current_bar():
    highs = _s([1, 3, 2, 5])
    lows = _s([0, 2, 1, 4])
    out = donchian(highs, lows, 2)
    assert _is_gap(out["upper"].iloc[0])
    assert out["upper"].tolist()[1:] == pytest.approx([3, 3, 5])
    assert out["lower"].tolist()[1:] == pytest.approx([0, 1, 1])
    assert out["mid"].tolist()[1:] == pytest.approx([1.5, 2.0, 3.0])


def test_cmf_close_at_high_is_plus_one_and_midpoint_is_zero():
    high = _s([10, 10])
    low = _s([0, 0])
    close = _s([10, 5])
    volume = _s([100, 100])
    out = cmf(high, low, close, volume, 2)
    assert _is_gap(out.iloc[0])
    # bar0: mfm=+1 (close at high) ; bar1: mfm=0 (close at midpoint)
    assert out.iloc[1] == pytest.approx(100 / 200)


def test_cmf_zero_volume_window_is_gap_not_zero():
    z = _s([0, 0])
    out = cmf(z + 1, z, z + 1, z, 2)
    assert _is_gap(out.iloc[1])


def test_registry_exposes_all_six():
    assert set(BREADTH_INDICATORS) == {"wma", "dema", "tema", "aroon", "donchian", "cmf"}


@pytest.mark.parametrize("bad", [0, -1, 2.5, True])
def test_invalid_period_rejected(bad):
    with pytest.raises(ValueError):
        wma(_s([1, 2, 3]), bad)


def test_registry_functions_match_direct_calls():
    s = _s([1.0, 2.0, 3.0, 4.0, 5.0])
    assert BREADTH_INDICATORS["wma"](s, 2).tolist()[1:] == pytest.approx([1.6667, 2.6667, 3.6667, 4.6667], abs=1e-3)
