"""Breadth indicator families for TECH.

Two sources, both real and both reported with formula, window and provenance:

* Series families (WMA, DEMA, TEMA, Aroon, Donchian, CMF) come from
  ``showme.engine.indicators.breadth``. Series families (Supertrend, Keltner,
  MFI, ROC) come from the engine modules' ``*_series`` helpers, which are the
  same functions their signal verdicts use. All of them are computed bar by
  bar, so the rows, the chart overlays and the summary all carry them.
* Engine families (CCI, Williams %R) come from the signal modules in
  ``showme.engine.indicators``. Those modules return a verdict on the latest
  bar plus its raw values, not a series, so TECH reports the latest reading and
  the verdict and never invents a history for them.

A family with too little history is a gap (``None``), never a zero.
"""

from __future__ import annotations

import math
from collections.abc import Callable
from typing import Any

import numpy as np
import pandas as pd

from showme.engine.indicators.breadth import aroon, cmf, dema, donchian, tema, wma
from showme.engine.indicators.keltner import keltner_series
from showme.engine.indicators.mfi import mfi_series
from showme.engine.indicators.roc import roc_series
from showme.engine.indicators.supertrend import supertrend_series

# Keltner ATR window: the catalog default (indicators.yml atr_period = 10), the same
# value strategies/compute.py uses, so a rule and the chart show identical bands.
_KELTNER_ATR_PERIOD = 10

# Family -> default window. Each one is overridable through a
# ``<family lower>_period`` parameter (validated to 2..500).
DEFAULT_PERIODS: dict[str, int] = {
    "WMA": 20,
    "DEMA": 20,
    "TEMA": 20,
    "Aroon": 25,
    "Donchian": 20,
    "CMF": 20,
    "Supertrend": 10,
    "Keltner": 20,
    "MFI": 14,
    "CCI": 20,
    "WilliamsR": 14,
    "ROC": 12,
}

SERIES_FAMILIES: tuple[str, ...] = (
    "WMA", "DEMA", "TEMA", "Aroon", "Donchian", "CMF", "Supertrend", "Keltner", "MFI", "ROC",
)
ENGINE_FAMILIES: tuple[str, ...] = ("CCI", "WilliamsR")

# Module that produces each family's numbers (the provenance shown in the pane).
_SERIES_MODULE: dict[str, str] = {
    "Supertrend": "supertrend",
    "Keltner": "keltner",
    "MFI": "mfi",
    "ROC": "roc",
}

_FORMULAS: dict[str, str] = {
    "WMA": "linearly weighted mean of the last n closes (weights 1..n)",
    "DEMA": "2 * EMA(n) - EMA(EMA(n))",
    "TEMA": "3 * EMA1 - 3 * EMA2 + EMA3 over n-period EMAs",
    "Aroon": "100 * bars since n+1-bar high (up) and low (down) / n",
    "Donchian": "highest high and lowest low over n bars, midline = mean of both",
    "CMF": "sum(money-flow multiplier * volume, n) / sum(volume, n)",
    "Supertrend": "ATR(n) bands around the median price, trend flips on close",
    "Keltner": "EMA(n) midline with 2 x ATR(10) channels",
    "MFI": "100 - 100 / (1 + positive money flow / negative money flow) over n bars; 100 when the window has no negative flow",
    "CCI": "(typical price - SMA(n)) / (0.015 * mean absolute deviation)",
    "WilliamsR": "-100 * (highest high(n) - close) / (highest high(n) - lowest low(n))",
    "ROC": "100 * (close - close[n]) / close[n]",
}

_ENGINE_MODULES: dict[str, tuple[str, str, str, Callable[[int], dict[str, int]]]] = {
    # family: (module, class name, raw value key, thresholds builder)
    "CCI": ("cci", "CCIIndicator", "cci", lambda p: {"period": p}),
    "WilliamsR": ("williams_r", "WilliamsRIndicator", "williams_r",
                  lambda p: {"period": p}),
}


def family_periods(params: dict[str, Any]) -> dict[str, int]:
    """Resolve each family's window from ``<family>_period`` params.

    Missing or unparsable values fall back to the default. Out-of-range values
    are clamped to 2..500 so a bad request cannot ask for an empty window.
    """
    out: dict[str, int] = {}
    for family, default in DEFAULT_PERIODS.items():
        raw = params.get(f"{family.lower()}_period")
        try:
            value = int(float(raw)) if raw is not None and str(raw).strip() != "" else default
        except (TypeError, ValueError):
            value = default
        out[family] = max(2, min(500, value))
    return out


def series_columns(
    df: pd.DataFrame, wanted: Callable[[str], bool], periods: dict[str, int]
) -> dict[str, pd.Series]:
    """Per-bar columns for the requested series families, keyed by column name."""
    close = df["close"].astype(float)
    high = df["high"].astype(float)
    low = df["low"].astype(float)
    cols: dict[str, pd.Series] = {}
    if wanted("WMA"):
        cols["wma"] = wma(close, periods["WMA"])
    if wanted("DEMA"):
        cols["dema"] = dema(close, periods["DEMA"])
    if wanted("TEMA"):
        cols["tema"] = tema(close, periods["TEMA"])
    if wanted("Aroon"):
        frame = aroon(high, low, periods["Aroon"])
        cols["aroon_up"] = frame["aroon_up"]
        cols["aroon_down"] = frame["aroon_down"]
    if wanted("Donchian"):
        frame = donchian(high, low, periods["Donchian"])
        cols["donchian_upper"] = frame["upper"]
        cols["donchian_lower"] = frame["lower"]
        cols["donchian_mid"] = frame["mid"]
    if wanted("CMF") and "volume" in df.columns:
        cols["cmf"] = cmf(high, low, close, df["volume"], periods["CMF"])
    if wanted("Supertrend"):
        # Bars before the ATR warm-up are gaps: the engine's placeholder line is masked.
        atr, st, trend = supertrend_series(df, periods["Supertrend"], 3.0)
        warm = atr.notna()
        cols["supertrend"] = pd.Series(st, index=df.index).where(warm)
        cols["supertrend_trend"] = pd.Series(trend, index=df.index).astype(float).where(warm)
    if wanted("Keltner"):
        bands = keltner_series(df, periods["Keltner"], _KELTNER_ATR_PERIOD, 2.0)
        cols["keltner_mid"] = bands["mid"]
        cols["keltner_upper"] = bands["upper"]
        cols["keltner_lower"] = bands["lower"]
    if wanted("MFI") and "volume" in df.columns:
        cols["mfi"] = mfi_series(df, periods["MFI"])
    if wanted("ROC"):
        cols["roc"] = roc_series(close, periods["ROC"])
    return cols


_SERIES_COLUMN_FAMILY: dict[str, str] = {
    "wma": "WMA", "dema": "DEMA", "tema": "TEMA",
    "aroon_up": "Aroon", "aroon_down": "Aroon",
    "donchian_upper": "Donchian", "donchian_lower": "Donchian", "donchian_mid": "Donchian",
    "cmf": "CMF",
    "supertrend": "Supertrend", "supertrend_trend": "Supertrend",
    "keltner_mid": "Keltner", "keltner_upper": "Keltner", "keltner_lower": "Keltner",
    "mfi": "MFI", "roc": "ROC",
}


def engine_readings(
    df: pd.DataFrame, wanted: Callable[[str], bool], periods: dict[str, int]
) -> dict[str, dict[str, Any]]:
    """Latest-bar reading per requested engine family.

    Each reading holds ``value`` (the raw key of the engine module, or None),
    ``signal`` and ``reason`` from the engine verdict, and ``raw`` for the other
    values the module reports. An engine that cannot run on this history
    returns ``value: None`` with the reason it gave.
    """
    import importlib

    out: dict[str, dict[str, Any]] = {}
    for family, (module_name, class_name, raw_key, thresholds) in _ENGINE_MODULES.items():
        if not wanted(family):
            continue
        period = periods[family]
        reading: dict[str, Any] = {"value": None, "signal": None, "reason": None, "raw": {}}
        try:
            module = importlib.import_module(f"showme.engine.indicators.{module_name}")
            indicator_cls = getattr(module, class_name)
            probe = indicator_cls({})
            indicator = indicator_cls({"indicator_thresholds": {
                probe.name: thresholds(period),
            }})
            verdict = indicator.calculate(df)
        except Exception as exc:  # noqa: BLE001 - reported as a gap below
            reading["reason"] = f"engine error: {str(exc) or type(exc).__name__}"
            out[family] = reading
            continue
        raw = dict(verdict.raw_values or {})
        reading["signal"] = verdict.signal.value
        reading["reason"] = verdict.reason
        reading["raw"] = raw
        value = raw.get(raw_key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
            reading["value"] = float(value)
        out[family] = reading
    return out


def breadth_rows(
    *,
    wanted: Callable[[str], bool],
    periods: dict[str, int],
    summary: dict[str, Any],
    engine: dict[str, dict[str, Any]],
) -> list[dict[str, Any]]:
    """indicator_rows entries for the requested breadth families.

    Each row carries the formula, the window and the provenance so the pane can
    show where a number came from. Series families read their latest value
    from ``summary``; engine families read their latest reading.
    """
    rows: list[dict[str, Any]] = []
    for family in SERIES_FAMILIES:
        if not wanted(family):
            continue
        value_keys = [k for k, f in _SERIES_COLUMN_FAMILY.items() if f == family]
        module = _SERIES_MODULE.get(family, "breadth")
        rows.append({
            "indicator": family,
            "value": summary.get(value_keys[0]) if value_keys else None,
            "period": periods[family],
            "formula": _FORMULAS[family],
            "provenance": f"showme.engine.indicators.{module} (per bar)",
        })
    for family in ENGINE_FAMILIES:
        if not wanted(family):
            continue
        reading = engine.get(family, {})
        module_name = _ENGINE_MODULES[family][0]
        rows.append({
            "indicator": family,
            "value": reading.get("value"),
            "period": periods[family],
            "formula": _FORMULAS[family],
            "signal": reading.get("signal"),
            "reason": reading.get("reason"),
            "provenance": f"showme.engine.indicators.{module_name} (latest bar)",
        })
    return rows


def points_for(series: pd.Series, tail: int, digits: int = 4) -> list[dict[str, Any]]:
    """Tail of a series as ``{time, value}`` points, gaps dropped."""
    out: list[dict[str, Any]] = []
    for idx, value in series.tail(tail).dropna().items():
        try:
            number = float(value)
        except (TypeError, ValueError):
            continue
        if not math.isfinite(number):
            continue
        out.append({"time": pd.Timestamp(idx).isoformat(), "value": round(number, digits)})
    return out


def last_finite(series: pd.Series) -> float | None:
    """Latest finite value of a series, or None."""
    if series.empty:
        return None
    value = series.iloc[-1]
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if np.isfinite(number) else None


BREADTH_FAMILY_NAMES: tuple[str, ...] = SERIES_FAMILIES + ENGINE_FAMILIES
