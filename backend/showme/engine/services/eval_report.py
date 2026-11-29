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
"""

from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any

import numpy as np
import pandas as pd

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
    """Spearman rank IC for each date with at least ``min_names`` paired names and variation."""
    out: dict[Any, float] = {}
    for dt in scores.index.intersection(fwd.index):
        s = scores.loc[dt]
        r = fwd.loc[dt]
        mask = s.notna() & r.notna()
        if int(mask.sum()) < min_names:
            continue
        rs = s[mask].rank()
        rr = r[mask].rank()
        sd_s, sd_r = float(rs.std()), float(rr.std())
        if not sd_s or not sd_r or not math.isfinite(sd_s) or not math.isfinite(sd_r):
            continue
        out[dt] = float(np.corrcoef(rs.to_numpy(), rr.to_numpy())[0, 1])
    return pd.Series(out, dtype=float).sort_index()


def _bucket_of(scores_row: pd.Series, q: int) -> pd.Series | None:
    """Bucket 1 (lowest score) .. q (highest) for the names with a score on this date."""
    valid = scores_row.dropna()
    n = len(valid)
    if n < max(q, 5):
        return None
    rk = valid.rank(method="average")
    return (((rk - 1.0) * q) // n).astype(int) + 1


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
    buckets: dict[int, list[float]] = {b: [] for b in range(1, q + 1)}
    spreads: list[float] = []
    dates = 0
    for dt in scores.index.intersection(fwd.index):
        bucket = _bucket_of(scores.loc[dt], q)
        if bucket is None:
            continue
        r = fwd.loc[dt].reindex(bucket.index)
        ok = r.notna()
        if int(ok.sum()) < q:
            continue
        dates += 1
        means: dict[int, float] = {}
        for b in range(1, q + 1):
            vals = r[ok & (bucket == b)]
            if len(vals):
                means[b] = float(vals.mean())
                buckets[b].append(float(vals.mean()))
        if 1 in means and q in means:
            spreads.append(means[q] - means[1])
    if dates < MIN_DATES:
        return _skip("quantiles", f"Needs at least {MIN_DATES} dates with {max(q, 5)} or more scored names; got {dates}.")
    rows = []
    for b in range(1, q + 1):
        vals = pd.Series(buckets[b], dtype=float)
        if len(vals) == 0:
            continue
        label = f"Q{b}" + (" (lowest score)" if b == 1 else " (highest score)" if b == q else "")
        rows.append({"bucket": b, "label": label, "value": _finite(vals.mean()), "n": int(len(vals))})
    spread = pd.Series(spreads, dtype=float)
    mean, _sd, lo, hi = _mean_interval(spread)
    return {
        "id": "quantiles",
        "title": SECTION_TITLES["quantiles"],
        "status": "ok",
        "metrics": [
            _metric(
                "quantile_spread", f"Top minus bottom Q{q}", mean, int(len(spread)),
                "Per date: mean forward return of the highest-score bucket minus the lowest, averaged over dates. "
                "Interval: 95% normal interval on the per-date mean.",
                ci95=_ci(lo, hi),
            ),
        ],
        "series": rows,
        "bucket_count": q,
    }


def risk_section(scores: pd.DataFrame, close: pd.DataFrame, q: int = 5, cost_bps: float = 0.0) -> dict[str, Any]:
    """Equal-weight top-bucket portfolio, decided at each bar's close and held over the next bar."""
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
    # Bar t earns the return from t-1 to t on the position decided at t-1. The first decision (bar 0)
    # is the first holding period, so the loop starts at bar 1 with no earlier position.
    for t in range(1, len(dates)):
        held = weights[t - 1]
        prev = weights[t - 2] if t >= 2 else {}
        if held:
            valid = [(name, w) for name, w in held.items() if np.isfinite(ret[t, cols[name]])]
            if not valid:
                continue
            total_w = sum(w for _, w in valid)
            g = sum(w * ret[t, cols[name]] for name, w in valid) / total_w
        else:
            g = 0.0
        turnover = sum(abs(held.get(n, 0.0) - prev.get(n, 0.0)) for n in set(held) | set(prev))
        cost = cost_bps / 10000.0 * turnover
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
    peak = np.maximum.accumulate(equity_path)
    equity = pd.Series(equity_path[1:], index=net_s.index)
    drawdown = pd.Series(equity_path[1:] / peak[1:] - 1.0, index=net_s.index)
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
                "var95", "1-day VaR 95% (historical)", var95, n,
                "Negative 5th percentile of daily net portfolio returns, shown as a positive loss.",
            ),
            _metric(
                "cvar95", "1-day CVaR 95% (historical)", cvar95, n,
                "Mean loss of the daily net returns at or below the 5th percentile, shown as a positive loss.",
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


def oos_section(ic: pd.Series, oos_fraction: float) -> dict[str, Any]:
    n_total = len(ic)
    cut = int(round(n_total * (1.0 - oos_fraction)))
    head, tail = ic.iloc[:cut], ic.iloc[cut:]
    if len(head) < MIN_DATES or len(tail) < MIN_DATES:
        return _skip(
            "oos",
            f"Needs at least {MIN_DATES} dates on each side of the holdout split; "
            f"got {len(head)} in-sample and {len(tail)} holdout dates.",
        )
    head_mean, _hs, _hl, _hh = _mean_interval(head)
    tail_mean, _ts, lo, hi = _mean_interval(tail)
    return {
        "id": "oos",
        "title": SECTION_TITLES["oos"],
        "status": "ok",
        "split_date": _label(tail.index[0]),
        "metrics": [
            _metric("in_sample_mean_ic", "Mean rank IC, in-sample", head_mean, len(head),
                    "Mean per-date rank IC over the dates before the split."),
            _metric(
                "holdout_mean_ic", "Mean rank IC, holdout", tail_mean, len(tail),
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
) -> list[dict[str, Any]]:
    """Run every section. Returns the sections in SECTION_ORDER, each computed or skipped."""
    ic = per_date_ic(values, forward)
    results = {
        "ic": ic_section(ic),
        "quantiles": quantile_section(values, forward, quantiles),
        "risk": risk_section(values, close, quantiles, cost_bps),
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
