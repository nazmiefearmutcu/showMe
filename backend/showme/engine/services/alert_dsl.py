"""ALRT condition grammar, shared by the evaluator, the ALRT function and the monitor sync.

Three forms are accepted (anything else is rejected with a reason):

* quote      ``AAPL.price > 200``               fields: price, bid, ask, volume, change_pct, chg
* news       ``NEWS(AAPL).importance >= 70``
* indicator  ``BTC.RSI(1h) < 30``              optional period: ``BTC.RSI(1h, 21) < 30``

Indicator timeframes are the bar sizes the free OHLCV source serves: 5m, 15m,
30m, 1h and 1d. RSI is Wilder's smoothing over closing prices.

Nothing here touches the network. ``parse_condition`` only reads text.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Sequence

QUOTE_FIELDS = frozenset({"price", "bid", "ask", "volume", "change_pct", "chg"})
INDICATOR_TIMEFRAMES: dict[str, str] = {"5m": "5m", "15m": "15m", "30m": "30m", "1h": "1h", "1d": "1d"}
RSI_DEFAULT_PERIOD = 14
RSI_PERIOD_RANGE = (2, 100)
# A monitor never checks more often than this. Shorter intervals are refused, not clamped.
MIN_INTERVAL_SECONDS = 30
MAX_INTERVAL_SECONDS = 86_400

_OPS = r"(>=|<=|==|!=|>|<|=)"
_QUOTE_RE = re.compile(
    r"^\s*([A-Za-z0-9._\^]+)\.([A-Za-z_]+)\s*" + _OPS + r"\s*(-?\d+(?:\.\d+)?)\s*$"
)
_NEWS_RE = re.compile(
    r"^\s*NEWS\(([^)]+)\)\.importance\s*" + _OPS + r"\s*(\d+(?:\.\d+)?)\s*$",
    re.IGNORECASE,
)
_RSI_RE = re.compile(
    r"^\s*([A-Za-z0-9._\^-]+)\.RSI\(\s*([0-9]+[mhd])\s*(?:,\s*(\d{1,3})\s*)?\)\s*"
    + _OPS
    + r"\s*(-?\d+(?:\.\d+)?)\s*$",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class ParsedCondition:
    kind: str  # "quote" | "news" | "rsi"
    symbol: str
    op: str
    value: float
    field: str | None = None
    timeframe: str | None = None
    period: int | None = None

    def describe(self) -> str:
        if self.kind == "rsi":
            return f"RSI({self.timeframe},{self.period}) {self.op} {self.value:g}"
        if self.kind == "news":
            return f"NEWS({self.symbol}).importance {self.op} {self.value:g}"
        return f"{self.symbol}.{self.field} {self.op} {self.value:g}"


def parse_condition(text: str | None) -> tuple[ParsedCondition | None, str | None]:
    """Return ``(parsed, None)`` for a valid condition, else ``(None, reason)``."""
    raw = text or ""
    if not raw.strip():
        return None, "condition is empty"
    m = _RSI_RE.match(raw)
    if m:
        symbol, tf_raw, period_raw, op, val_s = m.groups()
        tf = tf_raw.lower()
        if tf not in INDICATOR_TIMEFRAMES:
            return None, f"unsupported timeframe {tf_raw}; use 5m, 15m, 30m, 1h or 1d"
        period = int(period_raw) if period_raw else RSI_DEFAULT_PERIOD
        if not RSI_PERIOD_RANGE[0] <= period <= RSI_PERIOD_RANGE[1]:
            return None, f"RSI period must be {RSI_PERIOD_RANGE[0]} to {RSI_PERIOD_RANGE[1]}"
        return ParsedCondition("rsi", symbol.upper(), op, float(val_s), timeframe=tf, period=period), None
    m = _NEWS_RE.match(raw)
    if m:
        symbol, op, val_s = m.groups()
        return ParsedCondition("news", symbol.strip().upper(), op, float(val_s)), None
    m = _QUOTE_RE.match(raw)
    if m:
        symbol, field, op, val_s = m.groups()
        if field.lower() not in QUOTE_FIELDS:
            return None, f"unknown field {field}; use price, bid, ask, volume or change_pct"
        return ParsedCondition("quote", symbol.upper(), op, float(val_s), field=field.lower()), None
    return None, "use AAPL.price > 200, NEWS(AAPL).importance >= 70 or BTC.RSI(1h) < 30"


def is_supported(text: str | None) -> bool:
    return parse_condition(text)[0] is not None


def validate_interval(raw: object) -> tuple[int | None, str | None]:
    """Check a monitor interval in seconds. Refused below the minimum, never silently raised."""
    if raw is None:
        return None, None
    if isinstance(raw, bool) or not isinstance(raw, (int, float)) or int(raw) != raw:
        return None, "interval must be a whole number of seconds"
    seconds = int(raw)
    if seconds < MIN_INTERVAL_SECONDS:
        return None, f"interval must be at least {MIN_INTERVAL_SECONDS} seconds"
    if seconds > MAX_INTERVAL_SECONDS:
        return None, f"interval must be at most {MAX_INTERVAL_SECONDS} seconds"
    return seconds, None


def rsi_wilder(closes: Sequence[float], period: int = RSI_DEFAULT_PERIOD) -> float | None:
    """Latest RSI with Wilder smoothing. None when there are not enough closes."""
    values = [float(c) for c in closes if c is not None]
    if period < 1 or len(values) < period + 1:
        return None
    gains = []
    losses = []
    for prev, cur in zip(values, values[1:]):
        change = cur - prev
        gains.append(max(change, 0.0))
        losses.append(max(-change, 0.0))
    avg_gain = sum(gains[:period]) / period
    avg_loss = sum(losses[:period]) / period
    for gain, loss in zip(gains[period:], losses[period:]):
        avg_gain = (avg_gain * (period - 1) + gain) / period
        avg_loss = (avg_loss * (period - 1) + loss) / period
    if avg_loss == 0.0:
        return 100.0 if avg_gain > 0.0 else 50.0
    rs = avg_gain / avg_loss
    return 100.0 - 100.0 / (1.0 + rs)
