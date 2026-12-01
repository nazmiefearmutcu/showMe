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
from dataclasses import dataclass, field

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
    # Date each entry's holdings are marked to: the next rebalance, or the last price date
    # for the final entry. A window's end label comes from here, not from its last rebalance.
    period_ends: list[str | None] = field(default_factory=list)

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
    eq_ends: list[str | None] = []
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
        end = rebalance_idx[pos + 1] if pos + 1 < len(rebalance_idx) else len(dates) - 1
        eq_ends.append(str(dates[end]))
        cost = turnover * cost_bps / 10_000.0
        equity *= 1.0 - cost
        holding_log.append({"date": str(dates[i]), "holdings": list(holdings), "turnover": turnover})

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
        period_ends=eq_ends,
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


WALK_FORWARD_METHOD = "sequential_oos_windows"
WALK_FORWARD_NOTE = (
    "The rotation fits nothing: the score expression, K, n_drop and the rebalance cadence are "
    "fixed inputs. Every window is therefore out of sample by construction. Windows are "
    "contiguous slices of the rotation's own equity path. Each slice is a walk-forward fold "
    "(WalkForwardFold) scored by the walk-forward wrapper's window metrics (btfw.oos_window_records), "
    "because WalkForwardBacktest itself fits one bar series per strategy and cannot take a "
    "cross-section of names."
)


def rotation_fold_bounds(n_entries: int, n_windows: int = 4) -> list[tuple[int, int]]:
    """Contiguous rebalance index ranges [a, b) for the walk-forward windows.

    The split matches the walk-forward wrapper's equal-length fold layout. The count is capped
    by the number of rebalances, so every window holds at least one rebalance.
    """
    if n_entries < 2 or n_windows < 1:
        return []
    n = min(int(n_windows), n_entries)
    cuts = [round(i * n_entries / n) for i in range(n + 1)]
    return [(cuts[w], cuts[w + 1]) for w in range(n)]


def walk_forward_windows(
    result: RotationResult,
    n_windows: int = 4,
    periods_per_year: float | None = None,
) -> list[dict]:
    """Split the rotation into sequential out-of-sample windows and score each one.

    Window w covers rebalances [a, b). Its curve starts at the equity left by the previous
    rebalance (1.0 for the first window) and runs through the window's own rebalances. The
    curve is handed to the walk-forward wrapper as WalkForwardFold objects, and the window
    metrics come from btfw.oos_window_records, so a gap stays a gap (measured=false with the
    reason) and is never zero-filled. Turnover averages the window's rebalances and leaves out
    the initial build, which is not a rebalance.
    """
    # Imported here: the wrapper lives in the functions layer and pulls in the backtest stack.
    from showme.engine.functions.portfolio.btfw import oos_window_records
    from showme.engine.services.backtest_framework import WalkForwardFold

    bounds = rotation_fold_bounds(len(result.equity), n_windows)
    if not bounds:
        return []
    ends = list(result.period_ends) + [None] * (len(result.equity) - len(result.period_ends))
    # Curve point 0 is the initial capital; point j+1 is the equity after rebalance j.
    curve = np.array(
        [1.0] + [math.nan if v is None else float(v) for v in result.equity], dtype=float
    )
    folds = []
    for w, (a, b) in enumerate(bounds):
        folds.append(
            WalkForwardFold(
                fold=w,
                train_start="",
                train_end="",
                test_start=str(result.dates[a]) if a < len(result.dates) else "",
                test_end=str(ends[b - 1]) if ends[b - 1] else "",
                train_bars=0,
                test_bars=b - a + 1,
                params={},
                metrics={"trades": None},
                oos_return=0.0,
            )
        )
    ppy = float(periods_per_year) if periods_per_year else 1.0
    records = oos_window_records(curve, folds, ppy)
    windows: list[dict] = []
    for rec, (a, b) in zip(records, bounds):
        turns = [t for j, t in enumerate(result.turnover) if a <= j < b and j > 0]
        rec = dict(rec)
        rec.pop("test_start", None)
        rec.pop("test_end", None)
        rec.pop("test_bars", None)
        rec.pop("trades", None)
        rec.update(
            {
                "start": result.dates[a] if a < len(result.dates) else None,
                "end": ends[b - 1],
                "rebalances": b - a,
                "avg_turnover": float(sum(turns) / len(turns)) if turns else None,
            }
        )
        if not periods_per_year and rec.get("measured"):
            # Without an annualisation factor a Sharpe would be a per-period ratio shown as
            # if it were annual, so it is withheld instead of computed with a factor of 1.
            rec["sharpe"] = None
        if rec.get("measured") and rec.get("sharpe") is None:
            rec["reason"] = (
                "Sharpe needs an annualisation factor (periods per year)"
                if not periods_per_year
                else "Sharpe needs at least five periods with variance"
            )
        windows.append(rec)
    return windows
