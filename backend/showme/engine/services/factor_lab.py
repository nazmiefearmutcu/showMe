"""Factor research primitives for FACT (numpy / pandas only).

scipy and statsmodels are deliberately not used. Everything here is written
from the textbook definitions:

* Cross-sectional information coefficient (Pearson, and Spearman through
  ranks) per date, its mean, standard deviation, ICIR and a t-statistic.
* Quantile (bucket) returns and the top-minus-bottom spread with a
  monotonicity score (Spearman of bucket index against bucket mean return).
* OLS with classical or Newey-West (Bartlett kernel) standard errors.
* Student-t two-sided p-values from the regularised incomplete beta function
  (continued-fraction evaluation, Numerical Recipes style).

Missing observations stay missing: nothing here fills a gap with zero.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np
import pandas as pd

_BETACF_EPS = 3e-14
_BETACF_FPMIN = 1e-300
_BETACF_MAXIT = 300


def _betacf(a: float, b: float, x: float) -> float:
    """Continued fraction for the incomplete beta function (modified Lentz)."""
    qab = a + b
    qap = a + 1.0
    qam = a - 1.0
    c = 1.0
    d = 1.0 - qab * x / qap
    if abs(d) < _BETACF_FPMIN:
        d = _BETACF_FPMIN
    d = 1.0 / d
    h = d
    for m in range(1, _BETACF_MAXIT + 1):
        m2 = 2 * m
        aa = m * (b - m) * x / ((qam + m2) * (a + m2))
        d = 1.0 + aa * d
        if abs(d) < _BETACF_FPMIN:
            d = _BETACF_FPMIN
        c = 1.0 + aa / c
        if abs(c) < _BETACF_FPMIN:
            c = _BETACF_FPMIN
        d = 1.0 / d
        h *= d * c
        aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2))
        d = 1.0 + aa * d
        if abs(d) < _BETACF_FPMIN:
            d = _BETACF_FPMIN
        c = 1.0 + aa / c
        if abs(c) < _BETACF_FPMIN:
            c = _BETACF_FPMIN
        d = 1.0 / d
        delta = d * c
        h *= delta
        if abs(delta - 1.0) < _BETACF_EPS:
            break
    return h


def regularized_incomplete_beta(a: float, b: float, x: float) -> float:
    """I_x(a, b) for 0 <= x <= 1."""
    if x <= 0.0:
        return 0.0
    if x >= 1.0:
        return 1.0
    log_front = (
        math.lgamma(a + b) - math.lgamma(a) - math.lgamma(b)
        + a * math.log(x) + b * math.log1p(-x)
    )
    if x < (a + 1.0) / (a + b + 2.0):
        return math.exp(log_front) * _betacf(a, b, x) / a
    return 1.0 - math.exp(log_front) * _betacf(b, a, 1.0 - x) / b


def student_t_two_sided_p(t: float | None, df: int | float | None) -> float | None:
    """Two-sided p-value of a Student-t statistic with ``df`` degrees of freedom."""
    if t is None or df is None or not math.isfinite(float(t)) or df <= 0:
        return None
    t = float(t)
    x = df / (df + t * t)
    return float(min(1.0, max(0.0, regularized_incomplete_beta(df / 2.0, 0.5, x))))


def _finite_or_none(value: Any) -> float | None:
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def pearson(a: np.ndarray, b: np.ndarray) -> float | None:
    """Pearson correlation of two equal-length vectors; None when undefined."""
    if len(a) < 3 or len(a) != len(b):
        return None
    # A constant side has no correlation. Test equality of the values (max == min), not
    # std == 0: identical floats can leave a ~1e-17 std after the mean is rounded, and
    # correlating that residue yields a platform-dependent "IC" made of rounding noise.
    if np.ptp(a) == 0.0 or np.ptp(b) == 0.0:
        return None
    if np.std(a) == 0.0 or np.std(b) == 0.0:
        return None
    return _finite_or_none(np.corrcoef(a, b)[0, 1])


def ic_summary(values: pd.Series) -> dict[str, Any]:
    """Mean, standard deviation, ICIR, t-stat, p-value and positive rate of an IC series."""
    v = pd.to_numeric(values, errors="coerce").dropna().astype(float)
    n = int(len(v))
    out: dict[str, Any] = {
        "n": n, "mean": None, "std": None, "icir": None,
        "t_stat": None, "p_value": None, "positive_rate": None,
    }
    if n == 0:
        return out
    out["positive_rate"] = float((v > 0).mean())
    if n < 2:
        out["mean"] = float(v.iloc[0])
        return out
    mean = float(v.mean())
    sd = float(v.std(ddof=1))
    out["mean"] = mean
    out["std"] = sd
    if sd > 0.0:
        out["icir"] = mean / sd
        t = mean / (sd / math.sqrt(n))
        out["t_stat"] = t
        out["p_value"] = student_t_two_sided_p(t, n - 1)
    return out


def cross_sectional_ic(signal: pd.DataFrame, forward: pd.DataFrame, *, min_names: int = 5) -> pd.DataFrame:
    """Per-date cross-sectional IC of ``signal`` against ``forward`` returns.

    Both frames are dates x symbols and must be aligned on the same signal
    dates. Dates with fewer than ``min_names`` jointly observed names get a
    NaN IC and keep their count, so thin cross-sections are visible.
    """
    dates = signal.index.intersection(forward.index)
    rows: list[dict[str, Any]] = []
    for d in dates:
        s = pd.to_numeric(signal.loc[d], errors="coerce")
        r = pd.to_numeric(forward.loc[d], errors="coerce")
        mask = s.notna() & r.notna()
        n = int(mask.sum())
        ic = rank_ic = None
        if n >= min_names:
            ss = s[mask].to_numpy(dtype=float)
            rr = r[mask].to_numpy(dtype=float)
            ic = pearson(ss, rr)
            rank_ic = pearson(pd.Series(ss).rank().to_numpy(), pd.Series(rr).rank().to_numpy())
        rows.append({"date": d, "ic": ic, "rank_ic": rank_ic, "n": n})
    if not rows:
        return pd.DataFrame(columns=["ic", "rank_ic", "n"]).astype({"ic": float, "rank_ic": float, "n": int})
    out = pd.DataFrame(rows).set_index("date")
    out["ic"] = out["ic"].astype(float)
    out["rank_ic"] = out["rank_ic"].astype(float)
    out["n"] = out["n"].astype(int)
    return out


def assign_buckets(scores: pd.Series, buckets: int) -> pd.Series:
    """Canonical bucket rule shared by every quantile and risk view.

    Names are ranked by score with ties broken by position (rank method "first"),
    then bucket ``floor((rank - 1) * buckets / n)`` gives 0 for the lowest score up
    to ``buckets - 1`` for the highest. Returns integer bucket indexes aligned to the
    names that have a finite score. A name is never dropped or zero-filled here;
    callers decide the minimum cross-section size.
    """
    buckets = int(buckets)
    valid = pd.to_numeric(scores, errors="coerce").dropna()
    n = int(len(valid))
    if n == 0:
        return pd.Series(dtype=int)
    ranks = valid.rank(method="first").to_numpy(dtype=float)
    b = np.clip(np.floor((ranks - 1.0) * buckets / n).astype(int), 0, buckets - 1)
    return pd.Series(b, index=valid.index, dtype=int)


def holdout_ic_split(ic: pd.Series, oos_fraction: float, *, min_each: int) -> dict[str, Any] | None:
    """Split a per-date IC series at the holdout boundary.

    The first ``1 - oos_fraction`` of the dates are in-sample, the rest holdout. Returns
    None when either side has fewer than ``min_each`` dates, so the caller can skip the
    section instead of reporting a thin statistic. The factor is fixed, not fitted, so
    the two halves are a stability check, not a model test.
    """
    values = pd.to_numeric(ic, errors="coerce").dropna().astype(float)
    cut = int(round(len(values) * (1.0 - float(oos_fraction))))
    head, tail = values.iloc[:cut], values.iloc[cut:]
    if len(head) < min_each or len(tail) < min_each:
        return None
    return {
        "split_date": tail.index[0],
        "in_sample": ic_summary(head),
        "holdout": ic_summary(tail),
    }


def quantile_returns(
    signal: pd.DataFrame,
    forward: pd.DataFrame,
    *,
    buckets: int = 5,
    min_names: int = 10,
) -> dict[str, Any]:
    """Bucket each date's cross-section by signal and average forward returns.

    Bucket 1 holds the lowest signal and bucket ``buckets`` the highest. The
    spread is top minus bottom per date; its summary is a t-test on the
    per-date spreads. Monotonicity is the Spearman rank correlation between
    bucket index and the bucket's mean return.
    """
    buckets = int(buckets)
    if buckets < 2:
        raise ValueError("buckets must be at least 2")
    dates = signal.index.intersection(forward.index)
    per_date_means: list[list[float]] = []
    per_date_counts: list[list[int]] = []
    spread_dates: list[pd.Timestamp] = []
    spreads: list[float] = []
    names_used: list[int] = []
    for d in dates:
        s = pd.to_numeric(signal.loc[d], errors="coerce")
        r = pd.to_numeric(forward.loc[d], errors="coerce")
        mask = s.notna() & r.notna()
        n = int(mask.sum())
        if n < max(min_names, buckets):
            continue
        b = assign_buckets(s[mask], buckets).to_numpy(dtype=int)
        rets = r[mask].to_numpy(dtype=float)
        means: list[float] = []
        counts: list[int] = []
        for i in range(buckets):
            sel = rets[b == i]
            counts.append(int(sel.size))
            means.append(float(sel.mean()) if sel.size else float("nan"))
        names_used.append(n)
        per_date_means.append(means)
        per_date_counts.append(counts)
        if math.isfinite(means[-1]) and math.isfinite(means[0]):
            spread_dates.append(d)
            spreads.append(means[-1] - means[0])

    out: dict[str, Any] = {
        "buckets": buckets, "periods": len(per_date_means), "names_per_period": None,
        "bucket_rows": [], "spread": ic_summary(pd.Series(spreads, dtype=float)),
        "spread_series": [], "monotonicity": None,
    }
    if not per_date_means:
        return out
    means_arr = np.array(per_date_means, dtype=float)
    counts_arr = np.array(per_date_counts, dtype=float)
    out["names_per_period"] = {
        "min": int(min(names_used)), "median": float(np.median(names_used)), "max": int(max(names_used)),
    }
    bucket_mean: list[float | None] = []
    for i in range(buckets):
        col = means_arr[:, i]
        finite = col[np.isfinite(col)]
        mean_val = float(finite.mean()) if finite.size else None
        bucket_mean.append(mean_val)
        out["bucket_rows"].append({
            "bucket": f"Q{i + 1}",
            "label": _bucket_label(i, buckets),
            "mean_return": mean_val,
            "periods": int(finite.size),
            "avg_names": float(counts_arr[:, i].mean()),
        })
    valid = [(i, m) for i, m in enumerate(bucket_mean) if m is not None]
    if len(valid) >= 3:
        idx = np.array([i for i, _ in valid], dtype=float)
        vals = np.array([m for _, m in valid], dtype=float)
        out["monotonicity"] = pearson(pd.Series(idx).rank().to_numpy(), pd.Series(vals).rank().to_numpy())
    out["spread_series"] = [
        {"date": pd.Timestamp(d).date().isoformat(), "spread": float(v)}
        for d, v in zip(spread_dates, spreads)
    ]
    return out


def _bucket_label(index: int, buckets: int) -> str:
    if index == 0:
        return "lowest signal"
    if index == buckets - 1:
        return "highest signal"
    return f"bucket {index + 1}"


def ols_regression(y: pd.Series, X: pd.DataFrame, *, hac_lags: int = 0) -> dict[str, Any] | None:
    """OLS of ``y`` on ``X`` with an intercept.

    ``hac_lags`` > 0 uses Newey-West (Bartlett kernel) standard errors with that
    many lags; 0 gives classical errors. Returns None when there are too few
    complete observations for the regressor count.
    """
    frame = pd.concat([pd.to_numeric(y, errors="coerce").rename("__y__"),
                       X.apply(pd.to_numeric, errors="coerce")], axis=1).dropna()
    n = int(len(frame))
    k = int(X.shape[1])
    p = k + 1
    if n <= p + 2:
        return None
    Y = frame["__y__"].to_numpy(dtype=float)
    Xm = np.column_stack([np.ones(n), frame[list(X.columns)].to_numpy(dtype=float)])
    xtx_inv = np.linalg.pinv(Xm.T @ Xm)
    beta = xtx_inv @ Xm.T @ Y
    resid = Y - Xm @ beta
    ssr = float(resid @ resid)
    sst = float(((Y - Y.mean()) ** 2).sum())
    dof = n - p
    r2 = None if sst <= 0.0 else 1.0 - ssr / sst
    adj_r2 = None if r2 is None else 1.0 - (1.0 - r2) * (n - 1) / dof
    lags = max(0, int(hac_lags))
    if lags > 0:
        scores = Xm * resid[:, None]
        meat = scores.T @ scores
        for lag in range(1, min(lags, n - 1) + 1):
            weight = 1.0 - lag / (lags + 1.0)
            cross = scores[lag:].T @ scores[:-lag]
            meat += weight * (cross + cross.T)
        cov = xtx_inv @ meat @ xtx_inv
        cov_type = "newey_west"
    else:
        sigma2 = ssr / dof
        cov = sigma2 * xtx_inv
        cov_type = "classical"
    se = np.sqrt(np.clip(np.diag(cov), 0.0, None))
    names = ["const", *list(X.columns)]
    coefficients: list[dict[str, Any]] = []
    for i, name in enumerate(names):
        b = float(beta[i])
        s = float(se[i])
        t = b / s if s > 0.0 else None
        coefficients.append({
            "name": name,
            "coef": b,
            "se": s if s > 0.0 else None,
            "t_stat": t,
            "p_value": student_t_two_sided_p(t, dof) if t is not None else None,
            "ci_low": b - 1.96 * s if s > 0.0 else None,
            "ci_high": b + 1.96 * s if s > 0.0 else None,
        })
    return {
        "n": n,
        "regressors": list(X.columns),
        "cov_type": cov_type,
        "hac_lags": lags,
        "coefficients": coefficients,
        "r2": r2,
        "adj_r2": adj_r2,
        "dof": dof,
        "residuals": pd.Series(resid, index=frame.index),
    }


def momentum_12_1(prices: pd.DataFrame) -> pd.DataFrame:
    """12-1 month momentum: price 21 trading days ago over price 252 days ago, minus 1."""
    return prices.shift(21) / prices.shift(252) - 1.0


def low_volatility(returns: pd.DataFrame, window: int = 252) -> pd.DataFrame:
    """Low-volatility score: negative annualised rolling volatility (higher = calmer)."""
    return -(returns.rolling(window, min_periods=max(20, window // 2)).std() * math.sqrt(252))


def forward_returns(prices: pd.DataFrame, horizon: int) -> pd.DataFrame:
    """Simple forward return over ``horizon`` rows, dated at the start of the window."""
    return prices.shift(-horizon) / prices - 1.0


def sample_every(index: pd.Index, step: int) -> pd.Index:
    """Non-overlapping sample dates: every ``step``-th row."""
    step = max(1, int(step))
    return index[::step]
