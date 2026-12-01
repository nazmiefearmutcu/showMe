"""Custom index construction (CIDX).

Pure functions: a user-chosen list of symbols is weighted by one of ten
methods, rebalanced on a calendar schedule, and valued as a base-100 index
from real daily closes. Nothing here fetches data; the handler passes prices
and reference fields in.

Honesty rules implemented here:

* A method whose inputs are absent returns ``weights=None`` with a reason. It
  is never silently replaced by another method (momentum with no positive
  score is the one explicit, logged fallback to equal weight).
* Market-cap and float-adjusted weights use the reference snapshot supplied by
  the caller at every rebalance (no point-in-time share history is free). The
  caller must label that; ``STATIC_REFERENCE_METHODS`` lists them.
* The index only exists on dates where every constituent has a close. Dates
  dropped for a missing close are counted, not filled.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Mapping

import numpy as np
import pandas as pd

TRADING_DAYS = 252
DEFAULT_CAP = 0.10
DEFAULT_LOOKBACK = 63  # trading days of daily returns for volatility / covariance
MOMENTUM_LOOKBACK = 252
MOMENTUM_SKIP = 21

METHODS: tuple[str, ...] = (
    "equal",
    "price",
    "market_cap",
    "float_adjusted",
    "capped_market_cap",
    "inverse_vol",
    "min_variance",
    "risk_parity",
    "fundamental",
    "momentum",
)
METHOD_LABELS: dict[str, str] = {
    "equal": "Equal weight",
    "price": "Price weighted (one share per name)",
    "market_cap": "Market-cap weighted",
    "float_adjusted": "Float-adjusted market cap",
    "capped_market_cap": "Capped market cap",
    "inverse_vol": "Inverse volatility",
    "min_variance": "Minimum variance (long only)",
    "risk_parity": "Risk parity (equal risk contribution)",
    "fundamental": "Fundamental weighted (revenue or earnings)",
    "momentum": "Momentum tilted (12-1 month, positive scores)",
}
STATIC_REFERENCE_METHODS = frozenset({"market_cap", "float_adjusted", "capped_market_cap"})
REBALANCES: tuple[str, ...] = ("monthly", "quarterly", "annual", "none")


class IndexInputError(ValueError):
    """Raised for invalid method, schedule or symbol inputs."""


@dataclass
class WeightResult:
    weights: dict[str, float] | None
    reason: str | None = None
    fallback: str | None = None
    detail: dict[str, Any] = field(default_factory=dict)


# ---------------------------------------------------------------- math helpers


def _project_simplex(v: np.ndarray) -> np.ndarray:
    """Euclidean projection onto the probability simplex (Duchi et al.)."""
    n = v.size
    u = np.sort(v)[::-1]
    css = np.cumsum(u)
    cond = u - (css - 1.0) / (np.arange(n) + 1) > 0
    rho = np.nonzero(cond)[0][-1]
    theta = (css[rho] - 1.0) / (rho + 1.0)
    return np.maximum(v - theta, 0.0)


def min_variance_weights(cov: np.ndarray, iters: int = 5000, tol: float = 1e-12) -> np.ndarray:
    """Long-only minimum-variance weights by projected gradient descent."""
    n = cov.shape[0]
    w = np.full(n, 1.0 / n)
    lip = 2.0 * float(np.linalg.eigvalsh(cov).max())
    if not np.isfinite(lip) or lip <= 0:
        raise IndexInputError("covariance matrix is degenerate")
    step = 1.0 / lip
    for _ in range(iters):
        nxt = _project_simplex(w - step * 2.0 * (cov @ w))
        if np.abs(nxt - w).max() < tol:
            w = nxt
            break
        w = nxt
    return w


def risk_parity_weights(cov: np.ndarray, iters: int = 20000, tol: float = 1e-10) -> tuple[np.ndarray, float]:
    """Equal-risk-contribution weights; returns (weights, max relative RC error)."""
    n = cov.shape[0]
    w = np.full(n, 1.0 / n)
    target = 1.0 / n
    err = float("inf")
    for _ in range(iters):
        mrc = cov @ w
        port_var = float(w @ mrc)
        if port_var <= 0 or not np.isfinite(port_var):
            raise IndexInputError("covariance matrix is not positive definite")
        rc = w * mrc / port_var  # fractional risk contributions, sum to 1
        err = float(np.abs(rc - target).max() / target)
        if err < tol:
            break
        # Damped multiplicative update; converges to equal risk contribution.
        upd = w * np.sqrt(target / np.maximum(rc, 1e-300))
        w = 0.5 * w + 0.5 * upd
        w = w / w.sum()
    return w, err


def cap_weights(raw: Mapping[str, float], cap: float) -> dict[str, float] | None:
    """Clip weights at ``cap`` and redistribute the excess pro rata. None if infeasible."""
    names = list(raw)
    n = len(names)
    if n == 0 or cap * n < 1.0 - 1e-12:
        return None
    total = sum(raw.values())
    w = np.array([raw[k] / total for k in names], dtype=float)
    for _ in range(n + 1):
        over = w > cap + 1e-15
        if not over.any():
            break
        excess = float((w[over] - cap).sum())
        w[over] = cap
        free = ~over
        if not free.any():
            break
        w[free] += excess * w[free] / w[free].sum()
    return {k: float(x) for k, x in zip(names, w)}


def _is_positive(value: float | None) -> bool:
    try:
        return value is not None and math.isfinite(float(value)) and float(value) > 0
    except (TypeError, ValueError):
        return False


def naive_day_index(index: Any) -> pd.DatetimeIndex:
    """Calendar dates (midnight, no timezone) from a provider index.

    A timezone-aware index keeps its local wall-clock date (converting to UTC could move
    an Asian session's date back one day).
    """
    idx = pd.DatetimeIndex(pd.to_datetime(index, errors="coerce"))
    if idx.tz is not None:
        idx = idx.tz_localize(None)
    return idx.normalize()


def split_adjust_closes(close: pd.Series, splits: pd.Series | None) -> pd.Series:
    """Back-adjust closes for stock splits so a price series is continuous across split dates.

    ``splits`` holds the split ratio on the day it takes effect (0 or NaN on other days,
    as yfinance reports it). A close before a split is divided by the product of the
    ratios of every later split; the split day itself is already post-split and is not
    adjusted. Dividends are not handled here (the index is a price return).
    """
    if splits is None or close.empty:
        return close
    ratios = pd.to_numeric(splits.reindex(close.index), errors="coerce").fillna(0.0)
    ratios = ratios.where(ratios > 0, 1.0).astype(float)
    # cum[t] = product of ratios on days >= t; the factor for day t is cum[t+1] (days strictly after t).
    cum = ratios[::-1].cumprod()[::-1]
    after = cum.shift(-1).fillna(1.0)
    return close / after


def _normalise(raw: Mapping[str, float | None]) -> dict[str, float] | None:
    vals = {k: float(v) for k, v in raw.items() if v is not None and np.isfinite(v) and v > 0}
    total = sum(vals.values())
    if not vals or total <= 0:
        return None
    return {k: v / total for k, v in vals.items()}


# ------------------------------------------------------------------ weighting


def target_weights(
    method: str,
    prices: pd.DataFrame,
    *,
    as_of: pd.Timestamp,
    market_caps: Mapping[str, float | None] | None = None,
    float_shares: Mapping[str, float | None] | None = None,
    fundamentals: Mapping[str, float | None] | None = None,
    cap: float = DEFAULT_CAP,
    lookback: int = DEFAULT_LOOKBACK,
) -> WeightResult:
    """Weights for ``method`` using only prices up to and including ``as_of``."""
    if method not in METHODS:
        raise IndexInputError(f"method must be one of {', '.join(METHODS)}.")
    px = prices.loc[:as_of]
    names = list(prices.columns)
    last = px.iloc[-1]

    if method == "equal":
        return WeightResult({k: 1.0 / len(names) for k in names})

    if method == "price":
        w = _normalise({k: float(last[k]) for k in names})
        return WeightResult(w, None if w else "no positive price")

    if method == "market_cap":
        if not market_caps:
            return WeightResult(None, "market capitalisation is not available for the constituents")
        raw = {k: market_caps.get(k) for k in names}
        missing = [k for k in names if not _is_positive(raw[k])]
        w = _normalise(raw)
        if w is None or missing:
            return WeightResult(None, f"market capitalisation missing for {', '.join(missing) or 'all'}")
        return WeightResult(w, detail={"reference": "snapshot"})

    if method == "float_adjusted":
        if not float_shares:
            return WeightResult(None, "float shares are not available for the constituents")
        raw_f: dict[str, float | None] = {}
        for k in names:
            fs = float_shares.get(k)
            p = float(last[k])
            raw_f[k] = fs * p if fs is not None and np.isfinite(p) else None
        missing = [k for k in names if raw_f[k] is None]
        w = _normalise(raw_f)
        if w is None or missing:
            return WeightResult(None, f"float shares missing for {', '.join(missing) or 'all'}")
        return WeightResult(w, detail={"reference": "snapshot"})

    if method == "capped_market_cap":
        if not market_caps:
            return WeightResult(None, "market capitalisation is not available for the constituents")
        missing = [k for k in names if not _is_positive(market_caps.get(k))]
        base = _normalise({k: market_caps.get(k) for k in names})
        if base is None or missing:
            return WeightResult(None, f"market capitalisation missing for {', '.join(missing) or 'all'}")
        capped = cap_weights(base, cap)
        if capped is None:
            return WeightResult(None, f"cap {cap:.0%} is infeasible for {len(names)} names (need cap x n >= 1)")
        return WeightResult(capped, detail={"reference": "snapshot", "cap": cap})

    if method == "fundamental":
        if not fundamentals:
            return WeightResult(None, "no fundamental values (revenue or earnings) were supplied")
        raw_fund = {k: fundamentals.get(k) for k in names}
        missing = [k for k in names if not _is_positive(raw_fund[k])]
        w = _normalise(raw_fund)
        if w is None or missing:
            return WeightResult(None, f"fundamental value missing or non-positive for {', '.join(missing) or 'all'}")
        return WeightResult(w, detail={"reference": "user_supplied"})

    rets = px.pct_change().iloc[1:]
    if method in ("inverse_vol", "min_variance", "risk_parity"):
        if len(rets) < 20:
            return WeightResult(
                None,
                f"need at least 20 daily returns before {as_of.date()}; have {len(rets)}",
                detail={"needs_history": True},
            )
        window = rets.tail(lookback)

    if method == "inverse_vol":
        vols = window.std(ddof=1) * np.sqrt(TRADING_DAYS)
        w = _normalise({k: (1.0 / float(vols[k])) if vols[k] > 0 else None for k in names})
        if w is None:
            return WeightResult(None, "a constituent has zero volatility in the lookback window")
        return WeightResult(w, detail={"lookback_days": len(window)})

    if method in ("min_variance", "risk_parity"):
        cov = window.cov().to_numpy(dtype=float)
        if not np.all(np.isfinite(cov)):
            return WeightResult(None, "covariance is not finite; check for missing closes in the lookback window")
        if method == "min_variance":
            w_arr = min_variance_weights(cov)
            return WeightResult({k: float(x) for k, x in zip(names, w_arr)}, detail={"lookback_days": len(window)})
        w_arr, err = risk_parity_weights(cov)
        return WeightResult(
            {k: float(x) for k, x in zip(names, w_arr)},
            detail={"lookback_days": len(window), "max_rc_error": err},
        )

    # momentum: 12-1 month price return, positive scores only; explicit equal fallback.
    need = MOMENTUM_LOOKBACK + 1
    if len(px) < need:
        return WeightResult(
            None,
            f"need {need} closes for 12-1 month momentum; have {len(px)}",
            detail={"needs_history": True},
        )
    p_skip = px.iloc[-1 - MOMENTUM_SKIP]
    p_old = px.iloc[-1 - MOMENTUM_LOOKBACK]
    scores = {k: float(p_skip[k] / p_old[k] - 1.0) for k in names}
    w = _normalise({k: v for k, v in scores.items() if v > 0})
    if w is None:
        return WeightResult(
            {k: 1.0 / len(names) for k in names},
            fallback="equal",
            reason="no constituent has positive 12-1 month momentum; equal weight used for this rebalance",
            detail={"scores": scores},
        )
    return WeightResult(w, detail={"scores": scores})


# ------------------------------------------------------------------- schedule


def rebalance_dates(index: pd.DatetimeIndex, frequency: str) -> list[pd.Timestamp]:
    """First trading day of each period in ``index`` (the first day is always included)."""
    if frequency not in REBALANCES:
        raise IndexInputError(f"rebalance must be one of {', '.join(REBALANCES)}.")
    if len(index) == 0:
        return []
    if frequency == "none":
        return [index[0]]
    if frequency == "monthly":
        keys = [(d.year, d.month) for d in index]
    elif frequency == "quarterly":
        keys = [(d.year, (d.month - 1) // 3) for d in index]
    else:
        keys = [d.year for d in index]
    out: list[pd.Timestamp] = []
    prev = None
    for d, k in zip(index, keys):
        if k != prev:
            out.append(d)
            prev = k
    return out


# ------------------------------------------------------------------ the index


@dataclass
class IndexBuild:
    status: str
    reason: str | None
    level: pd.Series
    holdings: pd.DataFrame
    rebalances: list[dict[str, Any]]
    dropped_dates: list[str]
    weights: dict[str, float]
    method: str


def build_index(
    prices: pd.DataFrame,
    *,
    method: str,
    frequency: str,
    base: float = 100.0,
    cap: float = DEFAULT_CAP,
    lookback: int = DEFAULT_LOOKBACK,
    market_caps: Mapping[str, float | None] | None = None,
    float_shares: Mapping[str, float | None] | None = None,
    fundamentals: Mapping[str, float | None] | None = None,
) -> IndexBuild:
    """Value the index. ``prices`` holds closes, one column per constituent."""
    if method not in METHODS:
        raise IndexInputError(f"method must be one of {', '.join(METHODS)}.")
    clean = prices.sort_index()
    dropped = [d.date().isoformat() for d in clean.index[clean.isna().any(axis=1)]]
    clean = clean.dropna(how="any")
    empty = pd.Series(dtype=float)
    if len(clean) < 2:
        return IndexBuild("insufficient_history", "fewer than two common closing dates across constituents",
                          empty, pd.DataFrame(), [], dropped, {}, method)

    rebal = rebalance_dates(clean.index, frequency)
    rebal_set = set(rebal)
    level = pd.Series(np.nan, index=clean.index, dtype=float)
    holdings_rows: list[dict[str, Any]] = []
    rebal_log: list[dict[str, Any]] = []
    shares: np.ndarray | None = None
    names = list(clean.columns)
    last_weights: dict[str, float] = {}
    value = base

    for day in clean.index:
        if day in rebal_set:
            if shares is not None:
                # Mark the holdings to today's close before trading, so the day's return is kept.
                value = float(np.dot(shares, clean.loc[day].to_numpy(dtype=float)))
            res = target_weights(
                method,
                clean,
                as_of=day,
                market_caps=market_caps,
                float_shares=float_shares,
                fundamentals=fundamentals,
                cap=cap,
                lookback=lookback,
            )
            if res.weights is None:
                if shares is None and res.detail.get("needs_history"):
                    # Not enough history yet: the index starts at the first rebalance that can be weighted.
                    rebal_log.append({"date": day.date().isoformat(), "method": method,
                                      "constituents": 0, "fallback": None,
                                      "reason": res.reason, "status": "waiting_for_history"})
                    continue
                # Missing inputs or an infeasible method after start: fail loudly, never substitute.
                return IndexBuild("method_unavailable", res.reason, empty,
                                  pd.DataFrame(), rebal_log, dropped, {}, method)
            px_today = clean.loc[day].to_numpy(dtype=float)
            shares = np.array([value * res.weights[k] / px_today[i] for i, k in enumerate(names)])
            last_weights = res.weights
            entry = {
                "date": day.date().isoformat(),
                "method": method,
                "constituents": len(res.weights),
                "fallback": res.fallback,
                "reason": res.reason,
            }
            rebal_log.append(entry)
            for i, k in enumerate(names):
                holdings_rows.append({
                    "date": entry["date"],
                    "symbol": k,
                    "weight": res.weights[k],
                    "price": float(px_today[i]),
                    "shares": float(shares[i]),
                })
        if shares is not None:
            level.loc[day] = float(np.dot(shares, clean.loc[day].to_numpy(dtype=float)))

    level = level.dropna()
    if level.empty:
        waiting = [r["reason"] for r in rebal_log if r.get("status") == "waiting_for_history" and r.get("reason")]
        reason = (f"not enough history to weight the index yet: {waiting[-1]}" if waiting
                  else "no rebalance date with complete closes")
        return IndexBuild("insufficient_history", reason,
                          empty, pd.DataFrame(), rebal_log, dropped, {}, method)
    # Rebase so the first valued day equals ``base``.
    level = level / float(level.iloc[0]) * base
    return IndexBuild("ok", None, level, pd.DataFrame(holdings_rows), rebal_log, dropped, last_weights, method)


def index_metrics(level: pd.Series, benchmark: pd.Series | None = None) -> dict[str, Any]:
    """Return, risk and benchmark-relative statistics. Unavailable values are None."""
    out: dict[str, Any] = {
        "total_return": None,
        "cagr": None,
        "volatility": None,
        "max_drawdown": None,
        "benchmark_total_return": None,
        "excess_total_return": None,
        "excess_cagr": None,
        "tracking_error": None,
        "beta": None,
        "correlation": None,
    }
    if level is None or len(level) < 3:
        return out
    years = max((level.index[-1] - level.index[0]).days / 365.25, 1e-9)
    rets = level.pct_change().dropna()
    out["total_return"] = float(level.iloc[-1] / level.iloc[0] - 1.0)
    out["cagr"] = float((level.iloc[-1] / level.iloc[0]) ** (1.0 / years) - 1.0)
    out["volatility"] = float(rets.std(ddof=1) * np.sqrt(TRADING_DAYS)) if len(rets) > 1 else None
    out["max_drawdown"] = float((level / level.cummax() - 1.0).min())
    if benchmark is not None:
        joined = pd.concat([level.rename("i"), benchmark.rename("b")], axis=1).dropna()
        if len(joined) >= 3:
            b_years = max((joined.index[-1] - joined.index[0]).days / 365.25, 1e-9)
            b_total = float(joined["b"].iloc[-1] / joined["b"].iloc[0] - 1.0)
            i_total_joined = float(joined["i"].iloc[-1] / joined["i"].iloc[0] - 1.0)
            i_cagr = float((joined["i"].iloc[-1] / joined["i"].iloc[0]) ** (1.0 / b_years) - 1.0)
            b_cagr = float((joined["b"].iloc[-1] / joined["b"].iloc[0]) ** (1.0 / b_years) - 1.0)
            jr = joined.pct_change().dropna()
            out["benchmark_total_return"] = b_total
            # Both totals on the same overlapping dates, so the excess is not skewed by a window mismatch.
            out["excess_total_return"] = i_total_joined - b_total
            out["excess_cagr"] = i_cagr - b_cagr
            diff = jr["i"] - jr["b"]
            out["tracking_error"] = float(diff.std(ddof=1) * np.sqrt(TRADING_DAYS))
            var_b = float(jr["b"].var(ddof=1))
            if var_b > 0:
                out["beta"] = float(jr["i"].cov(jr["b"]) / var_b)
                out["correlation"] = float(jr["i"].corr(jr["b"]))
    return out


__all__ = [
    "METHODS",
    "METHOD_LABELS",
    "REBALANCES",
    "STATIC_REFERENCE_METHODS",
    "IndexBuild",
    "IndexInputError",
    "WeightResult",
    "build_index",
    "cap_weights",
    "index_metrics",
    "min_variance_weights",
    "naive_day_index",
    "rebalance_dates",
    "risk_parity_weights",
    "split_adjust_closes",
    "target_weights",
]
