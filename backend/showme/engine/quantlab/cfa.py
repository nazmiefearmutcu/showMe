"""CFA-style quantitative analyses on a real series: trend test, resampling intervals, sample size.

Everything here is computed on the caller's data. No synthetic populations are
drawn (the CLT demonstrations in some curricula sample artificial exponential
data; that is deliberately not reproduced). Resampling uses a fixed seed so a
result can be reproduced from the same inputs.
"""

from __future__ import annotations

import math
from statistics import NormalDist
from typing import Callable

import numpy as np


class CFAError(ValueError):
    """Raised for invalid statistical inputs."""


def _betacf(a: float, b: float, x: float) -> float:
    """Continued fraction for the regularized incomplete beta (Numerical Recipes style, Lentz)."""
    max_iter = 300
    eps = 3e-14
    fpmin = 1e-300
    qab = a + b
    qap = a + 1.0
    qam = a - 1.0
    c = 1.0
    d = 1.0 - qab * x / qap
    if abs(d) < fpmin:
        d = fpmin
    d = 1.0 / d
    h = d
    for m in range(1, max_iter + 1):
        m2 = 2 * m
        aa = m * (b - m) * x / ((qam + m2) * (a + m2))
        d = 1.0 + aa * d
        d = fpmin if abs(d) < fpmin else d
        c = 1.0 + aa / c
        c = fpmin if abs(c) < fpmin else c
        d = 1.0 / d
        h *= d * c
        aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2))
        d = 1.0 + aa * d
        d = fpmin if abs(d) < fpmin else d
        c = 1.0 + aa / c
        c = fpmin if abs(c) < fpmin else c
        d = 1.0 / d
        delta = d * c
        h *= delta
        if abs(delta - 1.0) < eps:
            break
    return h


def regularized_beta(a: float, b: float, x: float) -> float:
    if x <= 0.0:
        return 0.0
    if x >= 1.0:
        return 1.0
    ln_bt = math.lgamma(a + b) - math.lgamma(a) - math.lgamma(b) + a * math.log(x) + b * math.log(1.0 - x)
    bt = math.exp(ln_bt)
    if x < (a + 1.0) / (a + b + 2.0):
        return bt * _betacf(a, b, x) / a
    return 1.0 - bt * _betacf(b, a, 1.0 - x) / b


def t_two_sided_p(t: float, dof: int) -> float:
    """Two-sided p-value of a Student t statistic with dof degrees of freedom."""
    if dof < 1:
        raise CFAError("degrees of freedom must be at least 1")
    if math.isinf(t):
        return 0.0
    x = dof / (dof + t * t)
    return regularized_beta(dof / 2.0, 0.5, x)


def _clean(values, name: str = "series", min_n: int = 3) -> np.ndarray:
    arr = np.asarray(list(values), dtype=float)
    arr = arr[np.isfinite(arr)]
    if arr.size < min_n:
        raise CFAError(f"{name} needs at least {min_n} finite observations")
    return arr


def linear_trend(values) -> dict:
    """OLS of the series on time (0..n-1) with a t-test on the slope, two-sided.

    Returns slope, its standard error, t, p-value, R-squared and n. The null
    hypothesis is zero slope (no linear trend).
    """
    y = _clean(values, "trend series")
    n = y.size
    x = np.arange(n, dtype=float)
    xm = x - x.mean()
    sxx = float(np.dot(xm, xm))
    yc = y - y.mean()
    slope = float(np.dot(xm, yc) / sxx)
    intercept = float(y.mean() - slope * x.mean())
    resid = y - (intercept + slope * x)
    dof = n - 2
    sse = float(np.dot(resid, resid))
    sst = float(np.dot(yc, yc))
    se = math.sqrt(sse / dof / sxx) if dof > 0 and sse > 0 else 0.0
    t = slope / se if se > 0 else (math.copysign(math.inf, slope) if slope != 0 else 0.0)
    p = t_two_sided_p(t, dof) if dof >= 1 else None
    r2 = 1.0 - sse / sst if sst > 0 else None
    return {
        "model": "linear",
        "slope": slope,
        "slope_se": se,
        "t_stat": t if math.isfinite(t) else None,
        "p_value": p,
        "r_squared": r2,
        "n": int(n),
        "dof": int(dof),
    }


def quadratic_trend(values) -> dict:
    """OLS of y on [1, t, t^2] with a t-test on the quadratic term."""
    y = _clean(values, "trend series", min_n=5)
    n = y.size
    t_idx = np.arange(n, dtype=float)
    tc = (t_idx - t_idx.mean()) / max(1.0, float(t_idx.std()))
    X = np.column_stack([np.ones(n), tc, tc * tc])
    beta, *_ = np.linalg.lstsq(X, y, rcond=None)
    resid = y - X @ beta
    dof = n - 3
    if dof < 1:
        raise CFAError("quadratic trend needs at least 5 observations")
    sigma2 = float(resid @ resid) / dof
    cov = sigma2 * np.linalg.pinv(X.T @ X)
    se2 = math.sqrt(max(cov[2, 2], 0.0))
    t = float(beta[2] / se2) if se2 > 0 else 0.0
    return {
        "model": "quadratic",
        "quadratic_coef": float(beta[2]),
        "quadratic_se": se2,
        "t_stat": t,
        "p_value": t_two_sided_p(t, dof),
        "n": int(n),
        "dof": int(dof),
    }


def bootstrap_interval(
    values,
    stat: Callable[[np.ndarray], float] = np.mean,
    n_boot: int = 2000,
    alpha: float = 0.05,
    seed: int = 7,
) -> dict:
    """Percentile bootstrap interval for stat(values), resampling with replacement (fixed seed)."""
    x = _clean(values, "sample", min_n=2)
    if not 0 < alpha < 1:
        raise CFAError("alpha must be in (0, 1)")
    if n_boot < 100:
        raise CFAError("n_boot must be at least 100")
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, x.size, size=(n_boot, x.size))
    draws = np.asarray([stat(x[row]) for row in idx], dtype=float)
    lo, hi = np.quantile(draws, [alpha / 2, 1 - alpha / 2])
    return {
        "estimate": float(stat(x)),
        "lower": float(lo),
        "upper": float(hi),
        "confidence": 1 - alpha,
        "n": int(x.size),
        "n_boot": int(n_boot),
        "method": "percentile bootstrap",
    }


def permutation_mean_test(values, n_perm: int = 2000, seed: int = 7) -> dict:
    """Sign-flip permutation test of H0: the mean is zero (two-sided)."""
    x = _clean(values, "sample", min_n=3)
    observed = float(np.mean(x))
    rng = np.random.default_rng(seed)
    signs = rng.choice(np.array([-1.0, 1.0]), size=(n_perm, x.size))
    null = (signs * x).mean(axis=1)
    p = float((np.sum(np.abs(null) >= abs(observed)) + 1) / (n_perm + 1))
    return {"mean": observed, "p_value": p, "n": int(x.size), "n_perm": int(n_perm), "method": "sign-flip permutation"}


def required_sample_size(sigma: float, margin: float, confidence: float = 0.95) -> dict:
    """Closed-form n for estimating a mean within +/- margin at the given confidence.

    n = (z * sigma / margin)^2, rounded up. sigma is the population standard
    deviation, which the caller supplies (for example the sample sd of a real series).
    """
    if sigma <= 0:
        raise CFAError("sigma must be positive")
    if margin <= 0:
        raise CFAError("margin must be positive")
    if not 0 < confidence < 1:
        raise CFAError("confidence must be in (0, 1)")
    z = NormalDist().inv_cdf(0.5 + confidence / 2.0)
    n = math.ceil((z * sigma / margin) ** 2)
    return {"n": int(n), "z": float(z), "sigma": float(sigma), "margin": float(margin), "confidence": confidence}


def one_sample_t_test(values, mu0: float = 0.0) -> dict:
    """Two-sided one-sample t-test of H0: mean equals mu0."""
    x = _clean(values, "sample", min_n=3)
    n = x.size
    sd = float(np.std(x, ddof=1))
    mean = float(np.mean(x))
    if sd == 0:
        return {"mean": mean, "t_stat": None, "p_value": None, "n": int(n), "dof": int(n - 1)}
    t = (mean - mu0) / (sd / math.sqrt(n))
    return {"mean": mean, "t_stat": float(t), "p_value": t_two_sided_p(t, n - 1), "n": int(n), "dof": int(n - 1)}
