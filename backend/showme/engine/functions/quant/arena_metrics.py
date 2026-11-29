"""Pure metric definitions for the Alpha Arena leaderboard.

Every metric returns ``None`` when the sample is too small to mean anything;
callers render that as a gap, never as zero. Definitions are kept here so the
report bundle and the UI tooltips quote the same text.
"""

from __future__ import annotations

import math
from typing import Sequence

MIN_SHARPE_RETURNS = 10
SECONDS_PER_YEAR = 365 * 24 * 3600

METRIC_DEFINITIONS: dict[str, str] = {
    "equity": "Paper equity at the last round: cash plus open positions marked at the last snapshot price.",
    "return_pct": "Equity at the last round divided by starting capital, minus one, in percent.",
    "max_drawdown_pct": "Largest peak-to-trough fall of the round-by-round equity curve, in percent (0 when none).",
    "sharpe": "Annualised Sharpe of round-to-round equity returns, risk-free rate 0. Shown only with at least 10 returns.",
    "turnover": "Total traded notional (fees excluded) divided by starting capital.",
    "win_rate_pct": "Share of fills that reduced or closed a position and realised a net profit, in percent. Opening fills are not counted.",
    "unrealised_pnl": "Mark-to-market profit on open positions against their average entry price.",
    "fees_paid": "Sum of fees charged on all paper fills.",
    "tokens": "Input plus output tokens reported by the model provider across all rounds.",
}


def total_return_pct(start: float, end: float | None) -> float | None:
    if end is None or start <= 0 or not math.isfinite(end):
        return None
    return (end / start - 1.0) * 100.0


def max_drawdown_pct(equities: Sequence[float]) -> float | None:
    """Largest peak-to-trough fall as a non-positive percentage."""
    values = [float(v) for v in equities if v is not None and math.isfinite(float(v))]
    if not values:
        return None
    peak = values[0]
    worst = 0.0
    for value in values:
        peak = max(peak, value)
        if peak > 0:
            worst = min(worst, (value / peak - 1.0) * 100.0)
    return worst


def round_returns(equities: Sequence[float]) -> list[float]:
    out: list[float] = []
    for prev, cur in zip(equities, equities[1:]):
        if prev and prev > 0 and math.isfinite(prev) and math.isfinite(cur):
            out.append(cur / prev - 1.0)
    return out


def sharpe_ratio(equities: Sequence[float], round_seconds: float) -> tuple[float | None, int]:
    """Annualised Sharpe over round returns. Returns (value or None, n returns)."""
    rets = round_returns(equities)
    n = len(rets)
    if n < MIN_SHARPE_RETURNS or round_seconds <= 0:
        return None, n
    mean = sum(rets) / n
    var = sum((r - mean) ** 2 for r in rets) / (n - 1)
    if var <= 0:
        return None, n
    periods_per_year = SECONDS_PER_YEAR / float(round_seconds)
    return mean / math.sqrt(var) * math.sqrt(periods_per_year), n


def win_rate_pct(realised_fills: Sequence[float]) -> tuple[float | None, int]:
    """``realised_fills`` holds the net realised P&L of each closing fill."""
    n = len(realised_fills)
    if n == 0:
        return None, 0
    wins = sum(1 for r in realised_fills if r > 0)
    return wins / n * 100.0, n


def turnover_ratio(traded_notional: float, starting_capital: float) -> float | None:
    if starting_capital <= 0:
        return None
    return traded_notional / starting_capital
