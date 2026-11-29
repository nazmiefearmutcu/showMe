"""Ranked universe signal table: one MLSIG-model row per symbol.

Each row reuses the same classifier as MLSIG (``make_features`` and ``fit_predict`` in
``showme.engine.services.ml_signals``) and reports the fields a reader needs to trust
or discount it:

  score          signed directional score in [-1, 1] for the latest bar (null when the
                 model did not run; never zero for missing data)
  oos_hit_rate   test-split accuracy with its 95% Wilson interval and the scored sample size
  last_bar       timestamp of the newest bar the model scored
  stale          true when the newest bar is older than one bar interval

Pure functions, no network: the caller supplies the OHLCV frame.
"""

from __future__ import annotations

import math
import re
from datetime import datetime, timezone
from typing import Any

import pandas as pd

from showme.engine.services.ml_signals import fit_predict, make_features

MIN_BARS = 200
_INTERVAL_RE = re.compile(r"^\s*(\d+)\s*(m|min|h|d|w)\s*$", re.IGNORECASE)
_UNIT_SECONDS = {"m": 60, "min": 60, "h": 3600, "d": 86400, "w": 604800}
_LINKS_TEMPLATE = (
    {"code": "MLSIG", "label": "Model detail", "symbol": None},
    {"code": "QLAB", "label": "Factor IC", "symbol": None, "mode": "factor"},
)


def interval_seconds(interval: str) -> int | None:
    """Bar length in seconds for a short interval string such as 1d, 4h, 15m or 1w. None when unknown."""
    match = _INTERVAL_RE.match(str(interval or ""))
    if not match:
        return None
    unit = match.group(2).lower()
    return int(match.group(1)) * _UNIT_SECONDS[unit if unit in _UNIT_SECONDS else unit[0]]


def _as_utc(value: Any) -> datetime | None:
    try:
        ts = pd.Timestamp(value)
    except (TypeError, ValueError):
        return None
    if ts is pd.NaT:
        return None
    if ts.tzinfo is None:
        ts = ts.tz_localize("UTC")
    return ts.tz_convert("UTC").to_pydatetime()


def _links(symbol: str) -> list[dict[str, Any]]:
    """Per-row links: the MLSIG model for the symbol, and the QLAB factor view for the same universe."""
    return [{**link, "symbol": symbol} for link in _LINKS_TEMPLATE]


def _empty_row(symbol: str, status: str, reason: str) -> dict[str, Any]:
    return {
        "symbol": symbol,
        "status": status,
        "reason": reason,
        "score": None,
        "direction": None,
        "signal": None,
        "oos_hit_rate": None,
        "oos_hit_rate_ci95": None,
        "oos_scored": None,
        "last_bar": None,
        "age_seconds": None,
        "stale": None,
        "backend": None,
        "links": _links(symbol),
    }


def build_row(
    symbol: str,
    df: pd.DataFrame | None,
    *,
    horizon: int,
    interval: str,
    now: datetime | None = None,
    load_state: str | None = None,
) -> dict[str, Any]:
    """One signal row. ``load_state`` names a provider problem; the row then carries a null score."""
    if load_state is not None:
        return _empty_row(symbol, load_state, _load_reason(load_state))
    if df is None or not isinstance(df, pd.DataFrame) or df.empty or "close" not in df.columns:
        return _empty_row(symbol, "no_data", "The provider returned no closing prices for this symbol and range.")
    if len(df) < MIN_BARS:
        return _empty_row(symbol, "insufficient_history", f"Needs at least {MIN_BARS} bars; got {len(df)}.")
    features = make_features(df, horizon=horizon)
    report = fit_predict(features)
    if report.get("error"):
        return _empty_row(symbol, "insufficient_history", str(report["error"]))
    score = report.get("latest_score")
    last_bar = _as_utc(report.get("latest_bar"))
    current = now or datetime.now(tz=timezone.utc)
    seconds = interval_seconds(interval)
    age = (current - last_bar).total_seconds() if last_bar is not None else None
    stale = None
    if age is not None and seconds is not None:
        stale = bool(age > seconds)
    ci = report.get("test_accuracy_ci95")
    row = _empty_row(symbol, "ok" if score is not None else "model_unavailable",
                     "" if score is not None else "The model produced no score for the latest bar.")
    row.update(
        {
            "score": _round(score),
            "direction": report.get("latest_prediction"),
            "signal": report.get("signal"),
            "oos_hit_rate": _round(report.get("test_accuracy")),
            "oos_hit_rate_ci95": [_round(ci[0]), _round(ci[1])] if isinstance(ci, list) and len(ci) == 2 else None,
            "oos_scored": int(report.get("scored_samples") or 0),
            "last_bar": last_bar.isoformat() if last_bar is not None else None,
            "age_seconds": int(age) if age is not None else None,
            "stale": stale,
            "backend": report.get("backend"),
        }
    )
    return row


def _round(value: Any) -> float | None:
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    return round(v, 6) if math.isfinite(v) else None


def _load_reason(state: str) -> str:
    if state == "provider_unavailable":
        return "OHLCV provider unavailable; no model was run for this symbol."
    if state == "no_data":
        return "The provider returned no closing prices for this symbol and range."
    return "Not scored."


def rank_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Scored rows first, by score descending; unscored rows last in their input order with rank null."""
    scored = sorted((r for r in rows if r.get("score") is not None), key=lambda r: -r["score"])
    unscored = [r for r in rows if r.get("score") is None]
    for i, row in enumerate(scored, start=1):
        row["rank"] = i
    for row in unscored:
        row["rank"] = None
    return scored + unscored


__all__ = ["MIN_BARS", "build_row", "interval_seconds", "rank_rows"]
