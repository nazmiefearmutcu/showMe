"""STRA rule engine: breadth indicator ids (WMA, DEMA, TEMA, Donchian, Aroon, CMF).

The rule engine must compute these with the same maths as the shared breadth
module, expose the multi-output lines under suffixed aliases, and accept the
ids during rule validation even before they have curated catalog metadata.
"""

from __future__ import annotations

import random

import pandas as pd

from showme.engine.indicators import breadth
from showme.strategies.compute import compute, computable_indicator_ids
from showme.strategies.spec import IndicatorRef


def _frame(n: int = 120, seed: int = 3) -> pd.DataFrame:
    rng = random.Random(seed)
    closes = [100.0]
    for _ in range(n - 1):
        closes.append(closes[-1] * (1.0 + rng.gauss(0.0, 0.01)))
    highs = [c * (1.0 + abs(rng.gauss(0.0, 0.005))) for c in closes]
    lows = [c * (1.0 - abs(rng.gauss(0.0, 0.005))) for c in closes]
    volume = [1_000_000.0 + rng.random() * 1e5 for _ in range(n)]
    index = pd.date_range("2025-01-01", periods=n, freq="h")
    return pd.DataFrame(
        {"open": closes, "high": highs, "low": lows, "close": closes, "volume": volume},
        index=index,
    )


def test_breadth_ids_are_computable_and_listed():
    ids = computable_indicator_ids()
    for name in ("wma", "dema", "tema", "donchian", "aroon", "cmf"):
        assert name in ids


def test_primary_outputs_match_the_breadth_module():
    df = _frame()
    refs = [
        IndicatorRef(alias="w", id="wma", params={"period": 10}),
        IndicatorRef(alias="d", id="dema", params={"period": 10}),
        IndicatorRef(alias="t", id="tema", params={"period": 10}),
        IndicatorRef(alias="c", id="cmf", params={"period": 10}),
    ]
    out = compute(df, refs)
    pd.testing.assert_series_equal(
        out["w"], breadth.wma(df["close"], 10), check_names=False
    )
    pd.testing.assert_series_equal(
        out["d"], breadth.dema(df["close"], 10), check_names=False
    )
    pd.testing.assert_series_equal(
        out["t"], breadth.tema(df["close"], 10), check_names=False
    )
    pd.testing.assert_series_equal(
        out["c"],
        breadth.cmf(df["high"], df["low"], df["close"], df["volume"], 10),
        check_names=False,
    )


def test_multi_output_lines_are_exposed_under_suffixed_aliases():
    df = _frame()
    out = compute(df, [
        IndicatorRef(alias="dc", id="donchian", params={"period": 15}),
        IndicatorRef(alias="ar", id="aroon", params={"period": 20}),
    ])
    channel = breadth.donchian(df["high"], df["low"], 15)
    pd.testing.assert_series_equal(out["dc"], channel["upper"], check_names=False)
    pd.testing.assert_series_equal(out["dc_lower"], channel["lower"], check_names=False)
    pd.testing.assert_series_equal(out["dc_mid"], channel["mid"], check_names=False)
    aroon = breadth.aroon(df["high"], df["low"], 20)
    pd.testing.assert_series_equal(out["ar"], aroon["aroon_up"], check_names=False)
    pd.testing.assert_series_equal(out["ar_down"], aroon["aroon_down"], check_names=False)


def test_insufficient_history_is_nan_not_zero():
    df = _frame(n=12)
    out = compute(df, [IndicatorRef(alias="w", id="wma", params={"period": 50})])
    assert out["w"].isna().all()


def test_cmf_without_volume_is_a_gap_not_a_zero():
    df = _frame().drop(columns=["volume"])
    out = compute(df, [IndicatorRef(alias="c", id="cmf", params={"period": 10})])
    series = out["c"]
    assert series.isna().all()
    assert not any(v == 0.0 for v in series.fillna(1.0).to_list())


def test_unknown_id_still_yields_a_nan_series():
    out = compute(_frame(), [IndicatorRef(alias="x", id="not_a_real_indicator")])
    assert out["x"].isna().all()
    assert "not_a_real_indicator" not in computable_indicator_ids()


# ── Engine-backed families: Supertrend, Keltner, MFI, ROC ────────────────

from showme.engine.indicators.keltner import keltner_series  # noqa: E402
from showme.engine.indicators.mfi import mfi_series  # noqa: E402
from showme.engine.indicators.roc import roc_series  # noqa: E402
from showme.engine.indicators.supertrend import supertrend_series  # noqa: E402


def test_engine_families_are_computable_and_listed():
    ids = computable_indicator_ids()
    for name in ("supertrend", "keltner", "mfi", "roc"):
        assert name in ids


def test_supertrend_primary_and_trend_outputs_come_from_the_engine_module():
    df = _frame()
    out = compute(df, [IndicatorRef(alias="st", id="supertrend", params={"period": 10, "multiplier": 3.0})])
    atr, st, trend = supertrend_series(df, 10, 3.0)
    warm = atr.notna()
    expected = pd.Series(st, index=df.index).where(warm)
    pd.testing.assert_series_equal(out["st"], expected, check_names=False)
    # Direction is exposed under the suffixed alias, +1 / -1 once warmed up.
    trend_series = out["st_trend"]
    assert set(trend_series.dropna().unique()) <= {1.0, -1.0}
    assert trend_series[warm].notna().all()


def test_supertrend_is_a_gap_before_the_atr_warms_up():
    df = _frame()
    out = compute(df, [IndicatorRef(alias="st", id="supertrend", params={"period": 10})])
    assert out["st"].iloc[:5].isna().all()
    assert out["st"].iloc[-1] > 0


def test_keltner_outputs_match_the_engine_and_expose_bands_under_suffixes():
    df = _frame()
    out = compute(df, [IndicatorRef(alias="kc", id="keltner", params={"period": 20, "atr_period": 10, "multiplier": 2.0})])
    bands = keltner_series(df, 20, 10, 2.0)
    pd.testing.assert_series_equal(out["kc"], bands["mid"], check_names=False)
    pd.testing.assert_series_equal(out["kc_upper"], bands["upper"], check_names=False)
    pd.testing.assert_series_equal(out["kc_lower"], bands["lower"], check_names=False)
    assert (out["kc_upper"].dropna() >= out["kc_lower"].dropna()).all()


def test_mfi_matches_the_engine_and_needs_volume():
    df = _frame()
    out = compute(df, [IndicatorRef(alias="m", id="mfi", params={"period": 14})])
    pd.testing.assert_series_equal(out["m"], mfi_series(df, 14), check_names=False)
    assert ((out["m"].dropna() >= 0) & (out["m"].dropna() <= 100)).all()
    no_volume = compute(df.drop(columns=["volume"]), [IndicatorRef(alias="m", id="mfi", params={"period": 14})])
    assert no_volume["m"].isna().all()


def test_roc_matches_the_engine_and_a_zero_prior_close_is_a_gap():
    df = _frame()
    out = compute(df, [IndicatorRef(alias="r", id="roc", params={"period": 12})])
    pd.testing.assert_series_equal(out["r"], roc_series(df["close"], 12), check_names=False)
    zeroed = df.copy()
    zeroed.iloc[0, zeroed.columns.get_loc("close")] = 0.0
    gap = compute(zeroed, [IndicatorRef(alias="r", id="roc", params={"period": 12})])
    assert pd.isna(gap["r"].iloc[12])  # NaN, never inf
    assert not any(v in (float("inf"), float("-inf")) for v in gap["r"].to_list())
