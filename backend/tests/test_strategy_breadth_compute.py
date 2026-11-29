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
