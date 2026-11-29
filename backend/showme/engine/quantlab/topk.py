"""TopK-Dropout cross-sectional rotation.

At each rebalance date the universe is ranked on a score. The strategy keeps
the top K names and, to limit turnover, sells at most n_drop of the current
holdings that have fallen out of the top K (weakest first), then buys the
highest-ranked names that are not yet held until K positions are held again.

Holdings are equal weight. Each holding earns its close-to-close return until
the next rebalance; a holding with a missing price over the period is excluded
from that period's average and counted, never treated as a zero return. Costs
are charged on the turnover at each rebalance.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
import pandas as pd


class TopKError(ValueError):
    """Raised for invalid rotation parameters."""


@dataclass
class RotationResult:
    dates: list[str]
    equity: list[float | None]
    turnover: list[float]
    holdings: list[dict]
    missing_name_periods: int
    warnings: list[str]

    def as_dict(self) -> dict:
        return {
            "dates": self.dates,
            "equity": self.equity,
            "turnover": self.turnover,
            "holdings": self.holdings,
            "missing_name_periods": self.missing_name_periods,
            "warnings": self.warnings,
        }


def _max_drawdown(values: list[float]) -> float | None:
    if not values:
        return None
    peak = values[0]
    worst = 0.0
    for v in values:
        peak = max(peak, v)
        if peak > 0:
            worst = min(worst, v / peak - 1.0)
    return worst


def topk_dropout(
    scores: pd.DataFrame,
    prices: pd.DataFrame,
    k: int = 10,
    n_drop: int = 2,
    rebalance_every: int = 5,
    cost_bps: float = 10.0,
) -> RotationResult:
    """Run the rotation. scores and prices share a date index; columns are symbols."""
    if k < 1:
        raise TopKError("k must be at least 1")
    if n_drop < 0 or n_drop > k:
        raise TopKError("n_drop must be between 0 and k")
    if rebalance_every < 1:
        raise TopKError("rebalance_every must be at least 1")
    if cost_bps < 0:
        raise TopKError("cost_bps must be non-negative")
    scores = scores.reindex(index=prices.index, columns=prices.columns)
    dates = list(prices.index)
    warnings: list[str] = []
    holdings: list[str] = []
    rebalance_idx = list(range(0, len(dates), rebalance_every))
    equity = 1.0
    eq_series: list[float | None] = []
    eq_dates: list[str] = []
    turnovers: list[float] = []
    holding_log: list[dict] = []
    missing_total = 0
    started = False

    for pos, i in enumerate(rebalance_idx):
        row = scores.iloc[i].dropna()
        changed = 0
        if len(row) < k:
            if started:
                # not enough scored names: keep current holdings, no invented score
                warnings.append(f"{dates[i]}: only {len(row)} scored names, holdings unchanged")
            else:
                continue
        else:
            ranked = list(row.sort_values(ascending=False).index)
            top = ranked[:k]
            if not started:
                holdings = list(top)
                changed = len(holdings)
                started = True
            else:
                top_set = set(top)
                laggards = sorted(
                    [h for h in holdings if h not in top_set],
                    key=lambda s: row.get(s, -math.inf),
                )
                sold = laggards[:n_drop]
                holdings = [h for h in holdings if h not in sold]
                pool = [s for s in ranked if s not in holdings and s not in sold]
                bought = pool[: max(0, k - len(holdings))]
                holdings = holdings + bought
                changed = len(sold) + len(bought)
        turnover = changed / k if k else 0.0
        turnovers.append(turnover)
        eq_dates.append(str(dates[i]))
        cost = turnover * cost_bps / 10_000.0
        equity *= 1.0 - cost
        holding_log.append({"date": str(dates[i]), "holdings": list(holdings), "turnover": turnover})

        end = rebalance_idx[pos + 1] if pos + 1 < len(rebalance_idx) else len(dates) - 1
        if end <= i:
            eq_series.append(equity)
            continue
        start_px = prices.iloc[i]
        end_px = prices.iloc[end]
        period_rets: list[float] = []
        for name in holdings:
            p0 = start_px.get(name)
            p1 = end_px.get(name)
            if p0 is None or p1 is None or not np.isfinite(p0) or not np.isfinite(p1) or p0 <= 0:
                missing_total += 1
                continue
            period_rets.append(float(p1 / p0 - 1.0))
        if period_rets:
            equity *= 1.0 + float(np.mean(period_rets))
            eq_series.append(equity)
        else:
            eq_series.append(None)
            warnings.append(f"{dates[i]}: no priced holdings for the period; equity left as a gap")
    if not started:
        warnings.append("no rebalance date had enough scored names to hold K positions")
    return RotationResult(
        dates=eq_dates,
        equity=eq_series,
        turnover=turnovers,
        holdings=holding_log,
        missing_name_periods=missing_total,
        warnings=warnings,
    )


def summarise_rotation(result: RotationResult) -> dict:
    values = [v for v in result.equity if v is not None]
    total = (values[-1] - 1.0) if values else None
    # The first entry is the initial build of K positions (turnover 1.0 by
    # construction); it is not a rebalance, so it is left out of the average.
    rebalance_turns = result.turnover[1:]
    avg_turn = float(np.mean(rebalance_turns)) if rebalance_turns else None
    # The drawdown runs from the starting capital of 1.0, not from the first rebalance.
    return {
        "total_return": total,
        "max_drawdown": _max_drawdown([1.0] + values) if values else None,
        "avg_turnover": avg_turn,
        "rebalances": len(result.dates),
        "missing_name_periods": result.missing_name_periods,
    }
