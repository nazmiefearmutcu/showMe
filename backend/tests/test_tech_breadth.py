"""TECH breadth families: WMA, DEMA, TEMA, Aroon, Donchian, CMF and the six
per-bar families (Supertrend, Keltner, MFI, ROC) and the latest-bar engine readings
(CCI, Williams %R).

Network-free: the yfinance adapter is a fake that returns a fixed frame.
"""

from __future__ import annotations

import asyncio
import math
import random
import sys
from pathlib import Path
from typing import Any

import pandas as pd

_HERE = Path(__file__).resolve()
_BACKEND_DIR = _HERE.parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry  # noqa: E402
from showme.engine.core.instrument import AssetClass, Instrument  # noqa: E402
from showme.engine.functions.chart import tech as tech_mod  # noqa: E402
from showme.engine.functions.chart.tech import TECHFunction  # noqa: E402
from showme.engine.functions.chart.tech_breadth import (  # noqa: E402
    DEFAULT_PERIODS,
    family_periods,
)
from showme.engine.indicators import breadth  # noqa: E402

EQ = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)


def _ohlcv(n: int, seed: int = 7) -> pd.DataFrame:
    rng = random.Random(seed)
    closes = [100.0]
    for _ in range(n - 1):
        closes.append(closes[-1] * (1.0 + rng.gauss(0.0, 0.01)))
    rows = []
    for i, close in enumerate(closes):
        prev = closes[i - 1] if i else close
        opened = prev * (1.0 + rng.gauss(0.0, 0.003))
        high = max(opened, close) * (1.0 + abs(rng.gauss(0.0, 0.006)))
        low = min(opened, close) * (1.0 - abs(rng.gauss(0.0, 0.006)))
        rows.append((opened, high, low, close, 1_000_000.0 + rng.random() * 1e5))
    index = pd.date_range("2025-01-01", periods=n, freq="D")
    return pd.DataFrame(rows, index=index, columns=["open", "high", "low", "close", "volume"])


class _FixedYfinance:
    def __init__(self, df: pd.DataFrame) -> None:
        self._df = df

    async def fetch(self, request: Any, *args: Any, **kwargs: Any) -> pd.DataFrame:
        return self._df.copy()


def _tech(df: pd.DataFrame, **params: Any) -> dict[str, Any]:
    fn = TECHFunction(FunctionDeps(yfinance=_FixedYfinance(df)))
    res = asyncio.run(fn.execute(instrument=EQ, days=365, **params))
    return res.data


def _row(data: dict[str, Any], indicator: str) -> dict[str, Any]:
    matches = [r for r in data["indicator_rows"] if r["indicator"] == indicator]
    assert matches, f"no indicator_rows entry for {indicator}"
    return matches[0]


def test_tech_is_registered_so_the_app_can_call_it():
    assert FunctionRegistry.get("TECH") is not None


def test_description_counts_the_implemented_families():
    assert len(tech_mod._STUDY_FAMILIES) == 22
    assert TECHFunction.description.startswith("22 indicator families")


def test_series_families_match_the_breadth_module_on_the_last_bar():
    df = _ohlcv(220)
    data = _tech(df, studies=["WMA", "DEMA", "TEMA", "Aroon", "Donchian", "CMF"])
    close = df["close"]
    assert math.isclose(
        data["summary"]["wma"], float(breadth.wma(close, DEFAULT_PERIODS["WMA"]).iloc[-1]),
        rel_tol=1e-9,
    )
    assert math.isclose(
        data["summary"]["dema"], float(breadth.dema(close, 20).iloc[-1]), rel_tol=1e-9
    )
    assert math.isclose(
        data["summary"]["tema"], float(breadth.tema(close, 20).iloc[-1]), rel_tol=1e-9
    )
    assert 0.0 <= data["summary"]["aroon_up"] <= 100.0
    assert data["summary"]["donchian_upper"] >= data["summary"]["donchian_lower"]
    assert -1.0 <= data["summary"]["cmf"] <= 1.0


def test_series_families_are_drawn_per_bar_and_listed_with_provenance():
    data = _tech(_ohlcv(220), studies=["WMA", "Aroon"])
    assert "wma" in data["indicators"] and len(data["indicators"]["wma"]) > 0
    assert "aroon_up" in data["indicators"]
    assert "wma" in data["rows"][-1] and "aroon_down" in data["rows"][-1]
    row = _row(data, "WMA")
    assert row["period"] == 20
    assert "linearly weighted" in row["formula"]
    assert row["provenance"].startswith("showme.engine.indicators.breadth")
    assert data["indicator_params"]["wma_period"] == 20


def test_roc_is_a_per_bar_series_with_formula_window_and_provenance():
    df = _ohlcv(220)
    data = _tech(df, studies=["ROC"])
    row = _row(data, "ROC")
    expected = 100.0 * (df["close"].iloc[-1] - df["close"].iloc[-1 - 12]) / df["close"].iloc[-1 - 12]
    assert row["period"] == 12
    assert math.isclose(row["value"], expected, rel_tol=1e-3, abs_tol=1e-3)
    assert row["provenance"] == "showme.engine.indicators.roc (per bar)"
    assert "100 * (close - close[n])" in row["formula"] or "close[n]" in row["formula"]
    # The series is drawn: one point per bar with a finite ROC value.
    assert len(data["indicators"]["roc"]) > 0
    assert "roc" in data["rows"][-1]


def test_supertrend_keltner_mfi_series_match_the_engine_verdict_on_the_last_bar():
    from showme.engine.indicators.keltner import KeltnerIndicator
    from showme.engine.indicators.mfi import MFIIndicator
    from showme.engine.indicators.supertrend import SupertrendIndicator

    df = _ohlcv(220)
    data = _tech(df, studies=["Supertrend", "Keltner", "MFI"])
    st_raw = SupertrendIndicator({}).calculate(df).raw_values
    # TECH: EMA(20) midline and the catalog ATR(10) band width (see _KELTNER_ATR_PERIOD).
    kc_cfg = {"ema_period": 20, "atr_period": 10, "bb_period": 20}
    kc_raw = KeltnerIndicator({"indicator_thresholds": {"keltner": kc_cfg}}).calculate(df).raw_values
    mfi_raw = MFIIndicator({}).calculate(df).raw_values
    assert math.isclose(data["summary"]["supertrend"], st_raw["supertrend"], rel_tol=1e-6)
    assert math.isclose(data["summary"]["keltner_mid"], kc_raw["mid"], rel_tol=1e-6)
    assert math.isclose(data["summary"]["keltner_upper"], kc_raw["upper"], rel_tol=1e-6)
    assert math.isclose(data["summary"]["keltner_lower"], kc_raw["lower"], rel_tol=1e-6)
    # The engine rounds its raw MFI to two decimals.
    assert math.isclose(data["summary"]["mfi"], mfi_raw["mfi"], abs_tol=0.01)
    assert data["summary"]["supertrend_trend"] in (1.0, -1.0)
    assert _row(data, "Supertrend")["provenance"] == "showme.engine.indicators.supertrend (per bar)"
    assert _row(data, "Keltner")["provenance"] == "showme.engine.indicators.keltner (per bar)"
    assert _row(data, "MFI")["provenance"] == "showme.engine.indicators.mfi (per bar)"
    assert "supertrend" in data["indicators"] and len(data["indicators"]["supertrend"]) > 0
    assert "keltner_upper" in data["indicators"]


def test_supertrend_before_atr_warm_up_is_a_gap_not_the_placeholder_close():
    df = _ohlcv(60)
    data = _tech(df, studies=["Supertrend"], supertrend_period=10)
    first_rows = data["rows"][:5]
    assert all(r.get("supertrend") is None for r in first_rows)


def test_mfi_without_volume_is_not_drawn():
    df = _ohlcv(220).drop(columns=["volume"])
    data = _tech(df, studies=["MFI"])
    assert "mfi" not in data["summary"] or data["summary"]["mfi"] is None
    assert "mfi" not in data["indicators"]


def test_each_engine_family_is_callable_through_tech():
    data = _tech(_ohlcv(220), studies=["Supertrend", "Keltner", "MFI", "CCI", "WilliamsR", "ROC"])
    for name in ("Supertrend", "Keltner", "MFI", "CCI", "WilliamsR", "ROC"):
        row = _row(data, name)
        assert row["provenance"].startswith("showme.engine.indicators.")
        assert row["value"] is None or math.isfinite(row["value"])
    assert data["summary"]["williams_r"] is None or -100.0 <= data["summary"]["williams_r"] <= 0.0


def test_insufficient_history_is_a_gap_never_a_zero():
    data = _tech(_ohlcv(120), studies=["Donchian"], donchian_period=200)
    assert data["summary"]["donchian_upper"] is None
    assert data["summary"]["donchian_mid"] is None
    assert data["indicators"]["donchian_upper"] == []


def test_studies_filter_excludes_unrequested_breadth_families():
    data = _tech(_ohlcv(220), studies=["RSI"])
    assert "wma" not in data["summary"]
    assert all(r["indicator"] != "WMA" for r in data["indicator_rows"])


def test_unknown_family_is_still_rejected():
    data = _tech(_ohlcv(220), studies=["Hurst"])
    assert data["status"] == "input_error"
    assert "Hurst" in data["reason"]


def test_period_overrides_are_clamped_and_bad_values_fall_back():
    out = family_periods({"wma_period": "1", "aroon_period": "x", "cmf_period": 9999})
    assert out["WMA"] == 2
    assert out["Aroon"] == DEFAULT_PERIODS["Aroon"]
    assert out["CMF"] == 500
