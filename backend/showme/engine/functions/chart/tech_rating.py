"""Aggregate technical rating for TECH.

Every indicator casts one vote: ``buy``, ``neutral`` or ``sell``. The votes are
tallied and mapped to a rating. The rules are fixed and listed in
``INDICATOR_RULES`` so the UI can show them next to each vote. A vote whose
inputs are missing is recorded as ``None`` (no data) and is never counted.

Pure functions only: no provider calls, no randomness.
"""

from __future__ import annotations

import math
from typing import Any

# Thresholds used by the rules below. Kept in one place so the tooltip text
# and the tests read the same numbers.
RSI_OVERSOLD = 30.0
RSI_OVERBOUGHT = 70.0
STOCH_OVERSOLD = 20.0
STOCH_OVERBOUGHT = 80.0
ADX_TREND = 25.0
BBPCT_LOW = 0.2
BBPCT_HIGH = 0.8

# Minimum number of counted (non-None) votes before a rating is reported.
MIN_VOTES = 5

# Rating cut-offs on the score s = (buy - sell) / counted, in [-1, 1].
STRONG_THRESHOLD = 0.5
MILD_THRESHOLD = 0.1

INDICATOR_RULES: tuple[dict[str, str], ...] = (
    {"key": "close_vs_sma_fast", "indicator": "Price vs SMA (fast)",
     "rule": "buy when close is above the fast SMA, sell when below, neutral when equal"},
    {"key": "close_vs_sma_slow", "indicator": "Price vs SMA (slow)",
     "rule": "buy when close is above the slow SMA, sell when below, neutral when equal"},
    {"key": "close_vs_ema", "indicator": "Price vs EMA",
     "rule": "buy when close is above the EMA, sell when below, neutral when equal"},
    {"key": "rsi", "indicator": "RSI",
     "rule": f"buy below {RSI_OVERSOLD:g} (oversold), sell above {RSI_OVERBOUGHT:g} (overbought), neutral otherwise"},
    {"key": "macd", "indicator": "MACD",
     "rule": "buy when MACD is above its signal line, sell when below, neutral when equal"},
    {"key": "stoch", "indicator": "Stochastic %K",
     "rule": f"buy below {STOCH_OVERSOLD:g}, sell above {STOCH_OVERBOUGHT:g}, neutral otherwise"},
    {"key": "adx_trend", "indicator": "ADX direction",
     "rule": f"with ADX at or above {ADX_TREND:g}: buy when +DI is above -DI, sell when below; neutral when ADX is weaker"},
    {"key": "bb_percent", "indicator": "Bollinger %B",
     "rule": f"buy below {BBPCT_LOW:g} (near lower band), sell above {BBPCT_HIGH:g} (near upper band), neutral otherwise"},
    {"key": "ichimoku_cloud", "indicator": "Ichimoku cloud",
     "rule": "buy when close is above both cloud spans, sell when below both, neutral inside the cloud"},
    {"key": "obv_trend", "indicator": "OBV vs its EMA",
     "rule": "buy when OBV is above its EMA, sell when below, neutral when equal"},
)


def _num(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _compare(left: float | None, right: float | None) -> str | None:
    if left is None or right is None:
        return None
    if left > right:
        return "buy"
    if left < right:
        return "sell"
    return "neutral"


def _range(value: float | None, low: float, high: float) -> str | None:
    """Oscillator vote: below ``low`` buys, above ``high`` sells."""
    if value is None:
        return None
    if value < low:
        return "buy"
    if value > high:
        return "sell"
    return "neutral"


def _pct_b(close: float | None, upper: float | None, lower: float | None) -> float | None:
    if close is None or upper is None or lower is None:
        return None
    width = upper - lower
    if width <= 0:
        return None
    return (close - lower) / width


def _cloud(close: float | None, span_a: float | None, span_b: float | None) -> str | None:
    if close is None or span_a is None or span_b is None:
        return None
    top, bottom = max(span_a, span_b), min(span_a, span_b)
    if close > top:
        return "buy"
    if close < bottom:
        return "sell"
    return "neutral"


def _adx_vote(adx: float | None, plus_di: float | None, minus_di: float | None) -> str | None:
    if adx is None or plus_di is None or minus_di is None:
        return None
    if adx < ADX_TREND:
        return "neutral"
    return _compare(plus_di, minus_di)


def technical_votes(inputs: dict[str, Any]) -> dict[str, Any]:
    """Cast one vote per indicator from last-bar values and tally them.

    ``inputs`` keys (all optional, numbers or None): close, sma_fast, sma_slow,
    ema, rsi, macd, macd_signal, stoch_k, adx, plus_di, minus_di, bb_upper,
    bb_lower, ichimoku_span_a, ichimoku_span_b, obv, obv_ema.
    """
    close = _num(inputs.get("close"))
    bb_pct = _pct_b(close, _num(inputs.get("bb_upper")), _num(inputs.get("bb_lower")))
    votes_by_key: dict[str, str | None] = {
        "close_vs_sma_fast": _compare(close, _num(inputs.get("sma_fast"))),
        "close_vs_sma_slow": _compare(close, _num(inputs.get("sma_slow"))),
        "close_vs_ema": _compare(close, _num(inputs.get("ema"))),
        "rsi": _range(_num(inputs.get("rsi")), RSI_OVERSOLD, RSI_OVERBOUGHT),
        "macd": _compare(_num(inputs.get("macd")), _num(inputs.get("macd_signal"))),
        "stoch": _range(_num(inputs.get("stoch_k")), STOCH_OVERSOLD, STOCH_OVERBOUGHT),
        "adx_trend": _adx_vote(
            _num(inputs.get("adx")), _num(inputs.get("plus_di")), _num(inputs.get("minus_di"))
        ),
        "bb_percent": _range(bb_pct, BBPCT_LOW, BBPCT_HIGH),
        "ichimoku_cloud": _cloud(
            close, _num(inputs.get("ichimoku_span_a")), _num(inputs.get("ichimoku_span_b"))
        ),
        "obv_trend": _compare(_num(inputs.get("obv")), _num(inputs.get("obv_ema"))),
    }
    indicators: list[dict[str, Any]] = []
    tally = {"buy": 0, "neutral": 0, "sell": 0}
    not_enough: list[str] = []
    for rule in INDICATOR_RULES:
        vote = votes_by_key.get(rule["key"])
        if vote is None:
            not_enough.append(rule["indicator"])
        else:
            tally[vote] += 1
        indicators.append({
            "key": rule["key"],
            "indicator": rule["indicator"],
            "rule": rule["rule"],
            "signal": vote,
        })
    counted = tally["buy"] + tally["neutral"] + tally["sell"]
    score: float | None = None
    rating: str | None = None
    if counted >= MIN_VOTES:
        score = (tally["buy"] - tally["sell"]) / counted
        rating = _label(score)
    return {
        "rating": rating,
        "score": round(score, 4) if score is not None else None,
        "buy": tally["buy"],
        "neutral": tally["neutral"],
        "sell": tally["sell"],
        "counted": counted,
        "total": len(INDICATOR_RULES),
        "min_votes": MIN_VOTES,
        "missing_inputs": not_enough,
        "indicators": indicators,
        "scale": (
            f"score = (buy - sell) / counted; STRONG BUY at or above {STRONG_THRESHOLD:g}, "
            f"BUY at or above {MILD_THRESHOLD:g}, SELL at or below -{MILD_THRESHOLD:g}, "
            f"STRONG SELL at or below -{STRONG_THRESHOLD:g}, otherwise NEUTRAL"
        ),
    }


def _label(score: float) -> str:
    if score >= STRONG_THRESHOLD:
        return "STRONG BUY"
    if score >= MILD_THRESHOLD:
        return "BUY"
    if score <= -STRONG_THRESHOLD:
        return "STRONG SELL"
    if score <= -MILD_THRESHOLD:
        return "SELL"
    return "NEUTRAL"
