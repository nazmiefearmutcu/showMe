"""Evaluation report bundle: rank IC, factor quantiles, risk and holdout IC for one factor.

Pure math over a (date x symbol) panel. Every number is a metric object carrying its
``method`` and its sample size ``n``. A section that has too little data is not
guessed at: it is returned as skipped with the reason, and the composer lists every
skipped section on the cover page. Nothing is synthesised.

Sections:
  ic         mean Spearman rank IC per date, IC IR, 95% interval on the per-date mean
  quantiles  mean forward return per score bucket, and the top-minus-bottom spread
  risk       equal-weight top-bucket portfolio: max drawdown, historical VaR and CVaR
             at 95%, total return net of a flat cost per unit of notional traded
  oos        holdout tail of the date sequence: IC in-sample versus the tail. The
             factor is fixed (not fitted), so this is a stability check, not a model test.
             It is a different measure from the walk-forward out-of-sample results
             (backtest_framework.WalkForwardBacktest for one strategy, and the Quant Lab
             top-k rotation windows in quantlab.topk), which score portfolio equity. The
             section says so in its note.

Shared delegation (no section re-implements a shared number):
  ic         factor_lab.cross_sectional_ic (through per_date_ic)
  quantiles  factor_lab.quantile_returns, which buckets with factor_lab.assign_buckets
  risk       backtest_analytics.drawdown_series for the drawdown; the top bucket comes
             from factor_lab.assign_buckets, the same rule as the quantile section
  oos        factor_lab.holdout_ic_split (a labelled rank-IC stability measure, not the
             walk-forward strategy OOS in backtest_framework)

Canonical bucket rule: rank by score (ties broken by position), bucket floor((rank-1)*q/n).
Bucket 1 is the lowest score and bucket q the highest.
"""

from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any

import numpy as np
import pandas as pd

from showme.engine.services import backtest_analytics, factor_lab

MIN_DATES = 5
MIN_RETURN_BARS = 30
MAX_SERIES_POINTS = 1500
_Z95 = 1.959963984540054

SECTION_ORDER = ("ic", "quantiles", "risk", "oos")
SECTION_TITLES = {
    "ic": "Rank IC",
    "quantiles": "Factor quantiles",
    "risk": "Risk: drawdown and VaR",
    "oos": "Holdout IC",
}


def _finite(value: Any) -> float | None:
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def _label(ts: Any) -> str:
    if hasattr(ts, "date"):
        return str(ts.date())
    return str(ts)


def _metric(name: str, label: str, value: Any, n: int, method: str, **extra: Any) -> dict[str, Any]:
    return {"name": name, "label": label, "value": _finite(value), "n": int(n), "method": method, **extra}


def _thin(series: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if len(series) <= MAX_SERIES_POINTS:
        return series
    step = -(-len(series) // MAX_SERIES_POINTS)
    thinned = series[::step]
    if thinned[-1] is not series[-1]:
        thinned.append(series[-1])
    return thinned


def _skip(section_id: str, reason: str) -> dict[str, Any]:
    return {"id": section_id, "title": SECTION_TITLES[section_id], "status": "skipped", "reason": reason}


def _mean_interval(values: pd.Series) -> tuple[float | None, float | None, float | None, float | None]:
    """Mean, sample sd, and a 95% normal interval on the mean. None where undefined."""
    n = int(len(values))
    if n == 0:
        return None, None, None, None
    mean = float(values.mean())
    if n < 2:
        return mean, None, None, None
    sd = float(values.std(ddof=1))
    se = sd / math.sqrt(n)
    return mean, sd, mean - _Z95 * se, mean + _Z95 * se


def _ci(lo: float | None, hi: float | None) -> list[float | None] | None:
    if lo is None or hi is None:
        return None
    return [lo, hi]


def per_date_ic(scores: pd.DataFrame, fwd: pd.DataFrame, min_names: int = 5) -> pd.Series:
    """Spearman rank IC for each date with at least ``min_names`` paired names and variation.

    Delegates to the shared cross-sectional IC in factor_lab, so the report and the IC
    pane compute the same number from the same code.
    """
    frame = factor_lab.cross_sectional_ic(scores, fwd, min_names=min_names)
    return frame["rank_ic"].dropna().astype(float).sort_index()


def _bucket_of(scores_row: pd.Series, q: int) -> pd.Series | None:
    """Bucket 1 (lowest score) .. q (highest) for the names with a score on this date.

    Uses factor_lab.assign_buckets, the same rule the quantile section reports.
    """
    valid = pd.to_numeric(scores_row, errors="coerce").dropna()
    if len(valid) < max(q, 5):
        return None
    return factor_lab.assign_buckets(valid, q) + 1


def ic_section(ic: pd.Series) -> dict[str, Any]:
    if len(ic) < MIN_DATES:
        return _skip("ic", f"Needs at least {MIN_DATES} dates with a cross-section of 5 or more names; got {len(ic)}.")
    mean, sd, lo, hi = _mean_interval(ic)
    n = int(len(ic))
    ir = mean / sd if (mean is not None and sd) else None
    positive = float((ic > 0).mean())
    return {
        "id": "ic",
        "title": SECTION_TITLES["ic"],
        "status": "ok",
        "metrics": [
            _metric(
                "mean_ic", "Mean rank IC", mean, n,
                "Spearman rank IC of the score against the forward return, averaged over dates. "
                "Interval: 95% normal interval on the per-date mean (overlapping horizons make it optimistic).",
                ci95=_ci(lo, hi),
            ),
            _metric("ic_ir", "IC IR", ir, n, "Mean per-date IC divided by its sample standard deviation."),
            _metric("positive_ic_share", "Share of dates with IC > 0", positive, n,
                    "Fraction of dates whose per-date IC is positive."),
        ],
        "series": _thin([{"date": _label(d), "value": round(float(v), 6)} for d, v in ic.items()]),
    }


def quantile_section(scores: pd.DataFrame, fwd: pd.DataFrame, q: int = 5) -> dict[str, Any]:
    """Quantile means and the top-minus-bottom spread, delegated to factor_lab.quantile_returns."""
    min_names = max(q, 5)
    res = factor_lab.quantile_returns(scores, fwd, buckets=q, min_names=min_names)
    periods = int(res["periods"])
    if periods < MIN_DATES:
        return _skip("quantiles", f"Needs at least {MIN_DATES} dates with {min_names} or more scored names; got {periods}.")
    rows: list[dict[str, Any]] = []
    for i, row in enumerate(res["bucket_rows"], start=1):
        value = _finite(row["mean_return"])
        if value is None:
            continue
        label = f"Q{i}" + (" (lowest score)" if i == 1 else " (highest score)" if i == q else "")
        rows.append({
            "bucket": i, "label": label, "value": value, "n": int(row["periods"]),
            "method": (f"Mean forward return of score bucket {i} of {q}, averaged over the n dates with at least "
                       f"{min_names} scored names (factor_lab.quantile_returns)."),
        })
    spread = res["spread"]
    bucket_n = sum(1 for r in res["bucket_rows"] if _finite(r["mean_return"]) is not None)
    mean = _finite(spread["mean"])
    sd = _finite(spread["std"])
    spread_n = int(spread["n"] or 0)
    lo = hi = None
    if mean is not None and sd is not None and spread_n >= 2:
        se = sd / math.sqrt(spread_n)
        lo, hi = mean - _Z95 * se, mean + _Z95 * se
    return {
        "id": "quantiles",
        "title": SECTION_TITLES["quantiles"],
        "status": "ok",
        "metrics": [
            _metric(
                "quantile_spread", f"Top minus bottom Q{q}", mean, spread_n,
                "Per date: mean forward return of the highest-score bucket minus the lowest, averaged over dates. "
                "Interval: 95% normal interval on the per-date mean. Buckets: factor_lab.assign_buckets rule.",
                ci95=_ci(lo, hi),
                t_stat=_finite(spread["t_stat"]),
            ),
            _metric(
                "monotonicity", "Bucket monotonicity (Spearman)", res["monotonicity"], bucket_n,
                "Spearman rank correlation between bucket index and the bucket's mean forward return. "
                "n counts the buckets with a mean (not dates).",
            ),
        ],
        "series": rows,
        "bucket_count": q,
    }


def risk_section(
    scores: pd.DataFrame, close: pd.DataFrame, q: int = 5, cost_bps: float = 0.0, interval: str = "1d"
) -> dict[str, Any]:
    """Equal-weight top-bucket portfolio, decided at each bar's close and held over the next bar.

    The VaR and CVaR horizon is one bar, labelled "1-day" for daily bars and "1-bar (<interval>)"
    otherwise, so an intraday run is never reported as a daily figure.
    """
    bar = "1-day" if interval == "1d" else f"1-bar ({interval})"
    dates = close.index
    cols = {name: j for j, name in enumerate(close.columns)}
    ret = close.pct_change().to_numpy(dtype=float)
    weights: dict[int, dict[str, float]] = {}
    for i, dt in enumerate(dates):
        weights[i] = {}
        if dt not in scores.index:
            continue
        bucket = _bucket_of(scores.loc[dt], q)
        if bucket is None:
            continue
        top = [name for name, b in bucket.items() if b == q]
        if top:
            weights[i] = {name: 1.0 / len(top) for name in top}
    gross: list[float] = []
    net: list[float] = []
    net_dates: list[Any] = []
    # A rebalance whose holding bar has no finite return still cost turnover: carry that cost to the
    # next bar that has a return instead of dropping it with the bar.
    carried_cost = 0.0
    # Bar t earns the return from t-1 to t on the position decided at t-1. The first decision (bar 0)
    # is the first holding period, so the loop starts at bar 1 with no earlier position.
    for t in range(1, len(dates)):
        held = weights[t - 1]
        prev = weights[t - 2] if t >= 2 else {}
        turnover = sum(abs(held.get(n, 0.0) - prev.get(n, 0.0)) for n in set(held) | set(prev))
        cost = cost_bps / 10000.0 * turnover
        if held:
            valid = [(name, w) for name, w in held.items() if np.isfinite(ret[t, cols[name]])]
            if not valid:
                carried_cost += cost
                continue
            total_w = sum(w for _, w in valid)
            g = sum(w * ret[t, cols[name]] for name, w in valid) / total_w
        else:
            g = 0.0
        cost += carried_cost
        carried_cost = 0.0
        gross.append(float(g))
        net.append(float(g - cost))
        net_dates.append(dates[t])
    n = len(net)
    if n < MIN_RETURN_BARS:
        return _skip("risk", f"Needs at least {MIN_RETURN_BARS} portfolio return bars; got {n}.")
    net_s = pd.Series(net, index=pd.Index(net_dates))
    gross_s = pd.Series(gross, index=net_s.index)
    # The peak starts at the initial capital of 1.0, so a loss on the first holding period counts.
    equity_path = np.concatenate(([1.0], np.cumprod(1.0 + net_s.to_numpy(dtype=float))))
    equity = pd.Series(equity_path[1:], index=net_s.index)
    # Underwater curve from the shared helper (running peak of the path, starting at 1.0).
    drawdown_path = backtest_analytics.drawdown_series(pd.Series(equity_path))
    drawdown = pd.Series(drawdown_path.to_numpy(dtype=float)[1:], index=net_s.index)
    trough = drawdown.idxmin()
    q05 = float(net_s.quantile(0.05))
    tail = net_s[net_s <= q05]
    var95 = -q05
    cvar95 = -float(tail.mean()) if len(tail) else None
    series = _thin(
        [
            {"date": _label(d), "equity": round(float(e), 6), "drawdown": round(float(dd), 6)}
            for d, e, dd in zip(net_s.index, equity.to_numpy(), drawdown.to_numpy())
        ]
    )
    return {
        "id": "risk",
        "title": SECTION_TITLES["risk"],
        "status": "ok",
        "metrics": [
            _metric(
                "max_drawdown", "Max drawdown (net)", float(drawdown.min()), n,
                f"Peak-to-trough of the net equity curve; trough on {_label(trough)}.",
                trough=_label(trough),
            ),
            _metric(
                "var95", f"{bar} VaR 95% (historical)", var95, n,
                "Negative 5th percentile of per-bar net portfolio returns, shown as a positive loss.",
            ),
            _metric(
                "cvar95", f"{bar} CVaR 95% (historical)", cvar95, n,
                "Mean loss of the per-bar net returns at or below the 5th percentile, shown as a positive loss.",
            ),
            _metric(
                "total_return_net", "Total return (net of costs)", float(equity.iloc[-1] - 1.0), n,
                f"Compounded daily net returns; flat cost {cost_bps:g} bps on every unit of notional traded "
                "(buys and sells both charged).",
            ),
            _metric(
                "total_return_gross", "Total return (gross)", float((1.0 + gross_s).prod() - 1.0), n,
                "Compounded daily returns before any cost.",
            ),
        ],
        "series": series,
    }


OOS_MEASURE = "Factor rank-IC stability: the per-date IC series split at the holdout boundary."
OOS_NOTE = (
    "This is not a walk-forward backtest. It splits the per-date rank IC of this factor expression "
    "in time and compares the two halves. Two other out-of-sample measures exist and are not reused "
    "here: backtest_framework.WalkForwardBacktest, which scores one trading strategy's out-of-sample "
    "equity, and the Quant Lab top-k rotation walk-forward windows (quantlab.topk.walk_forward_windows), "
    "which score a factor-ranked portfolio's equity per window. WalkForwardBacktest needs a strategy and its "
    "bars; walk_forward_windows needs a rotation result built from K, drop count and rebalance cadence. "
    "This report takes a factor expression, a panel and a holdout fraction, so it does not reuse either."
)


def oos_section(ic: pd.Series, oos_fraction: float) -> dict[str, Any]:
    """Holdout split of the per-date IC series, delegated to factor_lab.holdout_ic_split."""
    split = factor_lab.holdout_ic_split(ic, oos_fraction, min_each=MIN_DATES)
    if split is None:
        n_total = int(pd.to_numeric(ic, errors="coerce").dropna().shape[0])
        cut = int(round(n_total * (1.0 - oos_fraction)))
        return _skip(
            "oos",
            f"Needs at least {MIN_DATES} dates on each side of the holdout split; "
            f"got {cut} in-sample and {n_total - cut} holdout dates.",
        )
    head = split["in_sample"]
    tail = split["holdout"]
    lo = hi = None
    if tail["mean"] is not None and tail["std"] is not None and tail["n"] >= 2:
        se = tail["std"] / math.sqrt(tail["n"])
        lo, hi = tail["mean"] - _Z95 * se, tail["mean"] + _Z95 * se
    return {
        "id": "oos",
        "title": SECTION_TITLES["oos"],
        "status": "ok",
        "measure": OOS_MEASURE,
        "note": OOS_NOTE,
        "split_date": _label(split["split_date"]),
        "metrics": [
            _metric("in_sample_mean_ic", "Mean rank IC, in-sample", head["mean"], head["n"],
                    "Mean per-date rank IC over the dates before the split."),
            _metric(
                "holdout_mean_ic", "Mean rank IC, holdout", tail["mean"], tail["n"],
                "Mean per-date rank IC over the final holdout dates. The factor is fixed, not fitted, "
                "so this is a stability check. Interval: 95% normal interval on the per-date mean.",
                ci95=_ci(lo, hi),
            ),
        ],
    }


def build_sections(
    values: pd.DataFrame,
    close: pd.DataFrame,
    forward: pd.DataFrame,
    *,
    quantiles: int,
    cost_bps: float,
    oos_fraction: float,
    interval: str = "1d",
) -> list[dict[str, Any]]:
    """Run every section. Returns the sections in SECTION_ORDER, each computed or skipped."""
    ic = per_date_ic(values, forward)
    results = {
        "ic": ic_section(ic),
        "quantiles": quantile_section(values, forward, quantiles),
        "risk": risk_section(values, close, quantiles, cost_bps, interval=interval),
        "oos": oos_section(ic, oos_fraction),
    }
    return [results[sid] for sid in SECTION_ORDER]


def compose_report(
    cover: dict[str, Any],
    sections: list[dict[str, Any]],
    *,
    as_of: str | None = None,
) -> dict[str, Any]:
    """Assemble the bundle: a cover page, the computed sections, and every skipped section with its reason."""
    computed = [s for s in sections if s.get("status") == "ok"]
    skipped = [
        {"id": s["id"], "title": s["title"], "reason": s.get("reason", "No data.")}
        for s in sections
        if s.get("status") != "ok"
    ]
    return {
        "status": "ok" if computed else "empty",
        "as_of": as_of or datetime.now(tz=timezone.utc).isoformat(),
        "cover": cover,
        "sections": computed,
        "skipped": skipped,
        "computed_count": len(computed),
    }


__all__ = [
    "MIN_DATES",
    "MIN_RETURN_BARS",
    "SECTION_ORDER",
    "build_sections",
    "compose_report",
    "per_date_ic",
    "ic_section",
    "quantile_section",
    "risk_section",
    "oos_section",
]
