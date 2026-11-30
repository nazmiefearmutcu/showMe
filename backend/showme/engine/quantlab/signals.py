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
from datetime import date, datetime, timedelta, timezone
from typing import Any

import pandas as pd

from showme.engine.services.ml_signals import fit_predict, make_features

MIN_BARS = 200
_INTERVAL_RE = re.compile(r"^\s*(\d+)\s*(m|min|h|d|w)\s*$", re.IGNORECASE)
_UNIT_SECONDS = {"m": 60, "min": 60, "h": 3600, "d": 86400, "w": 604800}
# The model zoo (ml_signals) selects one model per symbol on walk-forward folds; the score is
# 2 * P(up) - 1 of that model's latest probability of an up move.
_SCORE_METHOD_TEMPLATE = "2 * P(up) - 1 from the walk-forward selected model ({backend})"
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


def _latest_weekday(day: date) -> date:
    while day.weekday() >= 5:
        day -= timedelta(days=1)
    return day


def is_stale(last_bar: datetime | None, current: datetime, seconds: int | None) -> bool | None:
    """True when the newest bar is older than one bar interval. None when either input is unknown.

    Daily bars are measured on a weekday calendar: weekends are skipped, but exchange holidays are
    not known to this module. On a weekday the session may still be forming, so the previous
    weekday's bar is the oldest that counts as fresh. On a weekend the last session (Friday) is
    complete, so its bar is required. A Saturday, Sunday or Monday pre-open row with a Friday bar
    is therefore fresh. A bar missing for an exchange holiday reads as stale (a known false
    positive). Other intervals use elapsed time.
    """
    if last_bar is None or seconds is None:
        return None
    if seconds == 86400:
        today = current.date()
        if today.weekday() >= 5:
            oldest_fresh = _latest_weekday(today)
        else:
            oldest_fresh = _latest_weekday(today - timedelta(days=1))
        return bool(last_bar.date() < oldest_fresh)
    return bool((current - last_bar).total_seconds() > seconds)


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
        "score_method": None,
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
    # The purge must cover the label horizon, so the signal horizon is passed through: fit_predict's
    # default (1 bar) would let labels for a longer horizon reach into the test block.
    report = fit_predict(features, horizon=horizon)
    if report.get("error"):
        return _empty_row(symbol, "insufficient_history", str(report["error"]))
    score = report.get("latest_score")
    last_bar = _as_utc(report.get("latest_bar"))
    current = now or datetime.now(tz=timezone.utc)
    seconds = interval_seconds(interval)
    age = (current - last_bar).total_seconds() if last_bar is not None else None
    stale = is_stale(last_bar, current, seconds)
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
            "score_method": (
                _SCORE_METHOD_TEMPLATE.format(backend=report.get("backend")) if report.get("backend") else None
            ),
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


__all__ = ["MIN_BARS", "build_row", "interval_seconds", "is_stale", "rank_rows"]
