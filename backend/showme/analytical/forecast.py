"""Forecast Lab math: ARIMA, Holt-Winters, backtests, fan charts, decomposition,
stationarity / autocorrelation / causality tests, distribution fits and
Monte Carlo VaR.

Pure numpy. No scipy or statsmodels: every special function used here
(regularised incomplete beta and gamma, Kolmogorov distribution, normal
quantile) is implemented in this module and pinned by tests.

Honesty contract: every function either returns a finite estimate or raises
``ValueError`` with the reason (too short, degenerate, non-positive data for
multiplicative seasonality). Callers turn that into a gap, never a zero.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any

import numpy as np

Z80 = 1.2815515655446004  # two-sided 80% central band
Z95 = 1.959963984540054   # two-sided 95% central band
_EPS = 3e-16
_FPMIN = 1e-300

# ---------------------------------------------------------------------------
# Special functions
# ---------------------------------------------------------------------------


def norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def norm_ppf(p: float) -> float:
    """Inverse standard normal CDF by bisection on ``norm_cdf`` (monotone, exact to ~1e-12)."""
    if not 0.0 < p < 1.0:
        raise ValueError("norm_ppf needs 0 < p < 1")
    lo, hi = -40.0, 40.0
    for _ in range(200):
        mid = 0.5 * (lo + hi)
        if norm_cdf(mid) < p:
            lo = mid
        else:
            hi = mid
    return 0.5 * (lo + hi)


def _betacf(a: float, b: float, x: float) -> float:
    qab, qap, qam = a + b, a + 1.0, a - 1.0
    c = 1.0
    d = 1.0 - qab * x / qap
    if abs(d) < _FPMIN:
        d = _FPMIN
    d = 1.0 / d
    h = d
    for m in range(1, 301):
        m2 = 2 * m
        aa = m * (b - m) * x / ((qam + m2) * (a + m2))
        d = 1.0 + aa * d
        d = _FPMIN if abs(d) < _FPMIN else d
        c = 1.0 + aa / c
        c = _FPMIN if abs(c) < _FPMIN else c
        d = 1.0 / d
        h *= d * c
        aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2))
        d = 1.0 + aa * d
        d = _FPMIN if abs(d) < _FPMIN else d
        c = 1.0 + aa / c
        c = _FPMIN if abs(c) < _FPMIN else c
        d = 1.0 / d
        delta = d * c
        h *= delta
        if abs(delta - 1.0) < _EPS:
            break
    return h


def betainc(a: float, b: float, x: float) -> float:
    """Regularised incomplete beta I_x(a, b)."""
    if a <= 0 or b <= 0:
        raise ValueError("betainc needs a, b > 0")
    if x <= 0.0:
        return 0.0
    if x >= 1.0:
        return 1.0
    log_bt = math.lgamma(a + b) - math.lgamma(a) - math.lgamma(b) + a * math.log(x) + b * math.log(1.0 - x)
    bt = math.exp(log_bt)
    if x < (a + 1.0) / (a + b + 2.0):
        return bt * _betacf(a, b, x) / a
    return 1.0 - bt * _betacf(b, a, 1.0 - x) / b


def f_sf(x: float, d1: float, d2: float) -> float:
    """Survival function P(F > x) of the F distribution with (d1, d2) df."""
    if x <= 0.0:
        return 1.0
    return betainc(d2 / 2.0, d1 / 2.0, d2 / (d2 + d1 * x))


def f_cdf(x: float, d1: float, d2: float) -> float:
    return 1.0 - f_sf(x, d1, d2)


def t_cdf(x: float, nu: float) -> float:
    if nu <= 0:
        raise ValueError("t_cdf needs nu > 0")
    tail = 0.5 * betainc(nu / 2.0, 0.5, nu / (nu + x * x))
    return 1.0 - tail if x >= 0 else tail


def gammainc_q(s: float, x: float) -> float:
    """Regularised upper incomplete gamma Q(s, x)."""
    if s <= 0 or x < 0:
        raise ValueError("gammainc_q needs s > 0 and x >= 0")
    if x == 0.0:
        return 1.0
    log_pref = -x + s * math.log(x) - math.lgamma(s)
    if x < s + 1.0:
        ap, total = s, 1.0 / s
        delta = total
        for _ in range(1000):
            ap += 1.0
            delta *= x / ap
            total += delta
            if abs(delta) < abs(total) * _EPS:
                break
        return 1.0 - total * math.exp(log_pref)
    b = x + 1.0 - s
    c = 1.0 / _FPMIN
    d = 1.0 / b
    h = d
    for i in range(1, 1000):
        an = -i * (i - s)
        b += 2.0
        d = an * d + b
        d = _FPMIN if abs(d) < _FPMIN else d
        c = b + an / c
        c = _FPMIN if abs(c) < _FPMIN else c
        d = 1.0 / d
        delta = d * c
        h *= delta
        if abs(delta - 1.0) < _EPS:
            break
    return math.exp(log_pref) * h


def chi2_sf(x: float, k: float) -> float:
    if k <= 0:
        raise ValueError("chi2_sf needs k > 0")
    if x <= 0:
        return 1.0
    return gammainc_q(k / 2.0, x / 2.0)


def ks_pvalue(d: float, n: int) -> float:
    """Asymptotic Kolmogorov p-value with the Stephens small-sample correction."""
    if n <= 0:
        return float("nan")
    lam = (math.sqrt(n) + 0.12 + 0.11 / math.sqrt(n)) * d
    if lam < 1e-3:
        return 1.0
    total = 0.0
    for j in range(1, 101):
        term = 2.0 * (-1) ** (j - 1) * math.exp(-2.0 * j * j * lam * lam)
        total += term
        if abs(term) < 1e-12:
            break
    return float(min(max(total, 0.0), 1.0))


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _clean(y: Any) -> np.ndarray:
    arr = np.asarray(y, dtype=float).ravel()
    if arr.size and not np.all(np.isfinite(arr)):
        raise ValueError("series contains non-finite values; drop gaps before modelling")
    return arr


def _ols(X: np.ndarray, y: np.ndarray) -> tuple[np.ndarray, np.ndarray, float]:
    beta, *_ = np.linalg.lstsq(X, y, rcond=None)
    resid = y - X @ beta
    return beta, resid, float(resid @ resid)


def _diff(y: np.ndarray, d: int) -> tuple[np.ndarray, list[float]]:
    """Difference ``d`` times; returns the differenced series and the last
    value of each level (needed to integrate forecasts back)."""
    tails: list[float] = []
    z = y.copy()
    for _ in range(d):
        tails.append(float(z[-1]))
        z = np.diff(z)
    return z, tails


# ---------------------------------------------------------------------------
# ARIMA (conditional least squares, Hannan-Rissanen for MA terms)
# ---------------------------------------------------------------------------


@dataclass
class ArimaFit:
    p: int
    d: int
    q: int
    const: float
    phi: np.ndarray
    theta: np.ndarray
    sigma2: float
    aic: float
    bic: float
    n_used: int
    z: np.ndarray            # differenced series
    eps: np.ndarray          # innovations aligned with z (zeros before start)
    start: int               # first index of z used in the likelihood
    tails: list[float]       # last value of each differencing level
    y: np.ndarray            # original series
    has_const: bool = True
    notes: list[str] = field(default_factory=list)

    @property
    def order(self) -> tuple[int, int, int]:
        return (self.p, self.d, self.q)

    def psi_weights(self, h: int) -> np.ndarray:
        """MA(inf) weights of the integrated process, first ``h`` terms."""
        full = np.array([1.0])
        for _ in range(self.d):
            full = np.convolve(full, np.array([1.0, -1.0]))
        ar_poly = np.concatenate([[1.0], -self.phi])
        full = np.convolve(ar_poly, full)
        a = -full[1:]  # psi_j = theta_j + sum a_i psi_{j-i}
        psi = np.zeros(max(h, 1))
        psi[0] = 1.0
        theta_full = np.concatenate([[1.0], self.theta])
        for j in range(1, len(psi)):
            acc = theta_full[j] if j < len(theta_full) else 0.0
            for i in range(1, min(j, len(a)) + 1):
                acc += a[i - 1] * psi[j - i]
            psi[j] = acc
        return psi[:h]

    def fitted(self) -> np.ndarray:
        """One-step fitted values on the original scale (NaN before the sample start)."""
        out = np.full(len(self.y), np.nan)
        out[self.d + self.start:] = self.y[self.d + self.start:] - self.eps[self.start:]
        return out


def _innovations(z: np.ndarray, const: float, phi: np.ndarray, theta: np.ndarray, start: int) -> np.ndarray:
    p, q = len(phi), len(theta)
    eps = np.zeros(len(z))
    for t in range(len(z)):
        if t < start:
            continue
        pred = const
        for i in range(1, p + 1):
            if t - i >= 0:
                pred += phi[i - 1] * z[t - i]
        for j in range(1, q + 1):
            if t - j >= 0:
                pred += theta[j - 1] * eps[t - j]
        eps[t] = z[t] - pred
    return eps


def fit_arima(y: Any, p: int, d: int, q: int, *, k_long: int | None = None, start: int | None = None) -> ArimaFit:
    """Fit ARIMA(p, d, q). Pure AR uses OLS (equal to CLS); with MA terms the
    Hannan-Rissanen two-stage procedure gives starting values and the
    innovations are then recomputed recursively (conditional sum of squares).

    ``k_long`` and ``start`` let the order search compare models on a common
    sample. Raises ValueError when the sample is too short.
    """
    if min(p, d, q) < 0:
        raise ValueError("orders must be non-negative")
    y = _clean(y)
    z, tails = _diff(y, d)
    m = len(z)
    const_on = d == 0
    k_long = k_long if k_long is not None else max(4, p + q + 3)
    if start is None:
        start = max(p, q)
    if q > 0:
        start = max(start, k_long + max(p, q))
    start = max(start, p, q)
    n_eff = m - start
    k_params = p + q + (1 if const_on else 0)
    if n_eff < k_params + 8:
        raise ValueError(f"sample too short for ARIMA({p},{d},{q}): {m} differenced points")
    notes: list[str] = []

    if q == 0:
        rows = list(range(start, m))
        cols: list[np.ndarray] = [np.ones(len(rows))] if const_on else []
        cols += [np.array([z[t - i] for t in rows]) for i in range(1, p + 1)]
        target = np.array([z[t] for t in rows])
        beta = np.zeros(0)
        if cols:
            beta, _, _ = _ols(np.column_stack(cols), target)
        k_off = 1 if const_on else 0
        c = float(beta[0]) if const_on and beta.size else 0.0
        phi = np.array(beta[k_off:], dtype=float) if p else np.zeros(0)
        theta = np.zeros(0)
    else:
        # Stage 1: long AR to obtain innovations proxies.
        k_long = min(k_long, max(1, m // 4))
        start = max(start, k_long)
        rows1 = list(range(k_long, m))
        X1 = np.column_stack([np.ones(len(rows1))] + [np.array([z[t - i] for t in rows1]) for i in range(1, k_long + 1)])
        b1, _, _ = _ols(X1, np.array([z[t] for t in rows1]))
        eps0 = np.zeros(m)
        eps0[k_long:] = np.array([z[t] for t in rows1]) - X1 @ b1
        # Stage 2: regress z_t on its own lags and the stage-1 innovations.
        rows2 = list(range(start, m))
        cols = [np.ones(len(rows2))]
        cols += [np.array([z[t - i] for t in rows2]) for i in range(1, p + 1)]
        cols += [np.array([eps0[t - j] for t in rows2]) for j in range(1, q + 1)]
        X2 = np.column_stack(cols)
        b2, _, _ = _ols(X2, np.array([z[t] for t in rows2]))
        c = float(b2[0]) if const_on else 0.0
        off = 1 if const_on else 0
        phi = np.array(b2[off:off + p], dtype=float)
        theta = np.array(b2[off + p:off + p + q], dtype=float)
        if not const_on:
            notes.append("d > 0: no constant term is estimated (differenced series has zero mean drift).")
    eps = _innovations(z, c, phi, theta, start)
    resid_used = eps[start:]
    n_used = int(resid_used.size)
    sigma2 = float(resid_used @ resid_used) / n_used
    if not np.isfinite(sigma2) or sigma2 <= 0:
        raise ValueError("degenerate residuals; the series may be constant or perfectly fitted")
    aic = n_used * math.log(sigma2) + 2.0 * (k_params + 1)
    bic = n_used * math.log(sigma2) + math.log(n_used) * (k_params + 1)
    if p and np.any(np.abs(np.roots(np.concatenate([[1.0], -phi]))) >= 1.0 - 1e-9):
        notes.append("AR polynomial is not strictly stationary; forecasts may not revert.")
    return ArimaFit(
        p=p, d=d, q=q, const=c, phi=phi, theta=theta, sigma2=sigma2, aic=float(aic), bic=float(bic),
        n_used=n_used, z=z, eps=eps, start=start, tails=tails, y=y, has_const=const_on, notes=notes,
    )


def select_arima(y: Any, d: int, max_p: int = 3, max_q: int = 3) -> tuple[ArimaFit, list[dict[str, Any]]]:
    """Grid search over p <= max_p, q <= max_q for fixed d, by AIC on a common sample."""
    y = _clean(y)
    z, _ = _diff(y, d)
    k_long = max(4, max_p + max_q + 3)
    k_long = min(k_long, max(1, len(z) // 4))
    start = max(max_p, max_q) + k_long
    table: list[dict[str, Any]] = []
    best: ArimaFit | None = None
    for p in range(max_p + 1):
        for q in range(max_q + 1):
            try:
                fit = fit_arima(y, p, d, q, k_long=k_long, start=start)
            except ValueError as exc:
                table.append({"p": p, "q": q, "aic": None, "error": str(exc)})
                continue
            table.append({"p": p, "q": q, "aic": fit.aic, "bic": fit.bic})
            if best is None or fit.aic < best.aic - 1e-9:
                best = fit
    if best is None:
        raise ValueError("no ARIMA order could be fitted; sample too short")
    table.sort(key=lambda r: (r["aic"] is None, r["aic"] if r["aic"] is not None else 0.0))
    return best, table


def forecast_arima(fit: ArimaFit, h: int) -> dict[str, np.ndarray]:
    """Point forecast and Gaussian intervals on the original scale."""
    if h < 1:
        raise ValueError("horizon must be >= 1")
    zext = list(fit.z)
    eext = list(fit.eps)
    for _ in range(h):
        pred = fit.const
        for i in range(1, fit.p + 1):
            pred += fit.phi[i - 1] * zext[-i]
        for j in range(1, fit.q + 1):
            pred += fit.theta[j - 1] * eext[-j]
        zext.append(pred)
        eext.append(0.0)
    out = np.array(zext[len(fit.z):])
    for level in range(fit.d - 1, -1, -1):
        out = fit.tails[level] + np.cumsum(out)
    psi = fit.psi_weights(h)
    sd = np.sqrt(fit.sigma2 * np.cumsum(psi ** 2))
    return {
        "mean": out,
        "lo80": out - Z80 * sd,
        "hi80": out + Z80 * sd,
        "lo95": out - Z95 * sd,
        "hi95": out + Z95 * sd,
    }


def fan_chart(fit: ArimaFit, h: int, *, n_paths: int = 2000, seed: int = 42) -> dict[str, Any]:
    """Probabilistic forecast by seeded residual bootstrap of the fitted model."""
    if n_paths < 100:
        raise ValueError("n_paths must be at least 100")
    rng = np.random.default_rng(seed)
    pool = fit.eps[fit.start:]
    pool = pool - pool.mean()
    z_hist = list(fit.z)
    e_hist = list(fit.eps)
    paths = np.zeros((n_paths, h))
    for s in range(n_paths):
        zext = list(z_hist[-max(fit.p, 1):]) if fit.p else []
        eext = list(e_hist[-max(fit.q, 1):]) if fit.q else []
        for k in range(h):
            pred = fit.const
            for i in range(1, fit.p + 1):
                pred += fit.phi[i - 1] * zext[-i]
            for j in range(1, fit.q + 1):
                pred += fit.theta[j - 1] * eext[-j]
            e = pool[rng.integers(0, len(pool))]
            zt = pred + e
            zext.append(zt)
            eext.append(e)
            paths[s, k] = zt
    # Integrate each path back to the original scale.
    levels = np.zeros_like(paths)
    for s in range(n_paths):
        out = paths[s]
        for lvl in range(fit.d - 1, -1, -1):
            out = fit.tails[lvl] + np.cumsum(out)
        levels[s] = out
    qs = {"p10": 0.10, "p25": 0.25, "p50": 0.50, "p75": 0.75, "p90": 0.90}
    bands = {k: np.quantile(levels, v, axis=0) for k, v in qs.items()}
    return {"quantiles": {k: v for k, v in bands.items()}, "seed": seed, "n_paths": n_paths}


def interval_calibration(fit: ArimaFit, last_n: int = 60) -> dict[str, Any]:
    """Empirical coverage of the nominal 80% one-step band over the last
    ``last_n`` in-sample points, using the fitted parameters (no refit)."""
    fitted = fit.fitted()
    actual = fit.y
    sd = math.sqrt(fit.sigma2)
    idx = np.where(np.isfinite(fitted))[0]
    idx = idx[-last_n:] if last_n > 0 else idx
    if idx.size < 10:
        return {"n": int(idx.size), "nominal": 0.8, "empirical": None, "status": "too_few_points"}
    hits = np.abs(actual[idx] - fitted[idx]) <= Z80 * sd
    return {"n": int(idx.size), "nominal": 0.8, "empirical": float(hits.mean()), "status": "ok"}


# ---------------------------------------------------------------------------
# Holt-Winters / ETS-style smoothing
# ---------------------------------------------------------------------------


@dataclass
class HoltWintersFit:
    seasonal: str            # "none" | "additive" | "multiplicative"
    season: int
    alpha: float
    beta: float
    gamma: float
    sse: float
    level: float
    trend: float
    seas: np.ndarray
    fitted: np.ndarray


def _hw_run(y: np.ndarray, m: int, kind: str, a: float, b: float, g: float) -> tuple[float, float, float, np.ndarray, np.ndarray]:
    n = len(y)
    if kind == "none":
        level = y[0]
        trend = (y[min(n - 1, 1)] - y[0]) if n > 1 else 0.0
        seas = np.ones(1)
    else:  # seasonal start-up from the first season
        first = y[:m]
        level = float(first.mean())
        second = y[m:2 * m]
        trend = float((second.mean() - first.mean()) / m)
        seas = (first - level) if kind == "additive" else (first / level)
        seas = np.asarray(seas, dtype=float)
    fitted = np.full(n, np.nan)
    sse = 0.0
    start = 1 if kind == "none" else m
    for t in range(start, n):
        if kind == "none":
            pred = level + trend
            fitted[t] = pred
            err = y[t] - pred
            sse += err * err
            new_level = a * y[t] + (1 - a) * (level + trend)
            trend = b * (new_level - level) + (1 - b) * trend
            level = new_level
            continue
        s_idx = t % m
        s_prev = seas[s_idx]
        if kind == "additive":
            pred = level + trend + s_prev
        else:
            pred = (level + trend) * s_prev
        fitted[t] = pred
        err = y[t] - pred
        sse += err * err
        if kind == "additive":
            new_level = a * (y[t] - s_prev) + (1 - a) * (level + trend)
            seas[s_idx] = g * (y[t] - new_level) + (1 - g) * s_prev
        else:
            new_level = a * (y[t] / s_prev) + (1 - a) * (level + trend)
            seas[s_idx] = g * (y[t] / new_level) + (1 - g) * s_prev
        trend = b * (new_level - level) + (1 - b) * trend
        level = new_level
    return float(sse), float(level), float(trend), seas, fitted


def fit_holt_winters(y: Any, season: int = 1, seasonal: str = "auto") -> HoltWintersFit:
    """Holt (season=1) or Holt-Winters smoothing with a small parameter grid
    selected by one-step SSE. ``seasonal='auto'`` tries additive and, when the
    data are strictly positive, multiplicative seasonality."""
    y = _clean(y)
    m = max(1, int(season))
    n = len(y)
    if m == 1:
        kinds = ["none"]
    else:
        if n < 2 * m + 5:
            raise ValueError(f"need at least {2 * m + 5} points for season {m}; got {n}")
        if seasonal == "auto":
            kinds = ["additive"] + (["multiplicative"] if np.all(y > 0) else [])
        elif seasonal in ("additive", "multiplicative"):
            kinds = [seasonal]
            if seasonal == "multiplicative" and not np.all(y > 0):
                raise ValueError("multiplicative seasonality needs strictly positive data")
        else:
            raise ValueError("seasonal must be auto, additive or multiplicative")
    if m == 1 and n < 6:
        raise ValueError(f"need at least 6 points for Holt smoothing; got {n}")
    grid = [0.1, 0.3, 0.5, 0.8, 1.0]
    grid_b = [0.01, 0.1, 0.3]
    grid_g = [0.05, 0.2, 0.4] if m > 1 else [0.0]
    best: HoltWintersFit | None = None
    for kind in kinds:
        for a in grid:
            for b in grid_b:
                for g in grid_g:
                    if kind != "none" and g == 0.0:
                        continue
                    sse, level, trend, seas, fitted = _hw_run(y, m, kind, a, b, g)
                    if not np.isfinite(sse):
                        continue
                    if best is None or sse < best.sse:
                        best = HoltWintersFit(kind, m, a, b, g, sse, level, trend, seas.copy(), fitted)
    if best is None:
        raise ValueError("Holt-Winters did not converge on the data")
    return best


def forecast_holt_winters(fit: HoltWintersFit, n_obs: int, h: int) -> np.ndarray:
    """Point forecast; ``n_obs`` is the length of the fitted sample."""
    if fit.seasonal == "none":
        return fit.level + fit.trend * np.arange(1, h + 1)
    out = np.zeros(h)
    for k in range(1, h + 1):
        s = fit.seas[(n_obs + k - 1) % fit.season]
        base = fit.level + fit.trend * k
        out[k - 1] = base + s if fit.seasonal == "additive" else base * s
    return out


# ---------------------------------------------------------------------------
# Baselines
# ---------------------------------------------------------------------------


def naive_forecast(y: np.ndarray, h: int) -> np.ndarray:
    return np.full(h, float(y[-1]))


def seasonal_naive_forecast(y: np.ndarray, h: int, m: int) -> np.ndarray:
    if m < 2 or len(y) < m:
        raise ValueError("seasonal naive needs season >= 2 and at least one full season")
    idx = [(len(y) - m + ((k) % m)) for k in range(h)]
    return np.asarray(y)[idx]


def drift_forecast(y: np.ndarray, h: int) -> np.ndarray:
    if len(y) < 2:
        raise ValueError("drift needs at least two points")
    slope = (y[-1] - y[0]) / (len(y) - 1)
    return y[-1] + slope * np.arange(1, h + 1)


# ---------------------------------------------------------------------------
# Rolling-origin backtest scorecard
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# Lagged-feature regressors (linear, ridge, lasso, elastic net, kNN)
# ---------------------------------------------------------------------------

ML_MODEL_NAMES: tuple[str, ...] = ("linear", "ridge", "lasso", "elastic_net", "knn")
_ML_ALPHA = 0.01        # lasso / elastic-net penalty on standardised features
_ML_RIDGE_ALPHA = 1.0   # ridge penalty on the sum of squares (sklearn convention)
_ML_KNN_K = 5


def ml_lag_count(season: int) -> int:
    """Number of lagged values used as features: at least the seasonal period
    and at least five, capped so a 120-observation history still has rows."""
    return int(min(max(int(season), 5), 20))


def _lag_design(y: np.ndarray, lags: int) -> tuple[np.ndarray, np.ndarray]:
    """Rows are times t = lags..n-1; column j-1 holds y[t-j]."""
    n = len(y)
    X = np.column_stack([y[lags - j:n - j] for j in range(1, lags + 1)])
    return X, y[lags:]


def _coordinate_descent(Z: np.ndarray, t: np.ndarray, alpha: float, l1_ratio: float, iters: int = 300) -> np.ndarray:
    """Elastic net by cyclic coordinate descent on (1/2n)||t - Zb||^2 +
    alpha (l1_ratio |b|_1 + (1 - l1_ratio) |b|^2 / 2). Lasso is l1_ratio = 1."""
    n, p = Z.shape
    beta = np.zeros(p)
    col_sq = (Z * Z).sum(axis=0) / n
    resid = t.copy()
    for _ in range(iters):
        max_move = 0.0
        for j in range(p):
            if col_sq[j] <= 0:
                continue
            old = beta[j]
            rho = float(Z[:, j] @ resid) / n + col_sq[j] * old
            num = np.sign(rho) * max(abs(rho) - alpha * l1_ratio, 0.0)
            new = num / (col_sq[j] + alpha * (1.0 - l1_ratio))
            if new != old:
                resid += Z[:, j] * (old - new)
                beta[j] = new
                max_move = max(max_move, abs(new - old))
        if max_move < 1e-7:
            break
    return beta


def _ml_fit_predict(name: str, y: np.ndarray, lags: int):
    """Fit a lagged-feature regressor on ``y`` and return a one-step predictor
    that takes the most recent ``lags`` values, newest first."""
    X, t = _lag_design(y, lags)
    if X.shape[0] < lags + 10:
        raise ValueError(f"need at least {2 * lags + 10} observations for {name}")
    mu_x = X.mean(axis=0)
    sd_x = X.std(axis=0)
    sd_x = np.where(sd_x > 0, sd_x, 1.0)
    Z = (X - mu_x) / sd_x
    mu_t = float(t.mean())
    sd_t = float(t.std())
    if sd_t == 0:
        raise ValueError("target is constant; regression is undefined")
    ts = (t - mu_t) / sd_t
    if name == "linear":
        beta = np.linalg.pinv(Z.T @ Z) @ Z.T @ ts
    elif name == "ridge":
        beta = np.linalg.solve(Z.T @ Z + _ML_RIDGE_ALPHA * np.eye(Z.shape[1]), Z.T @ ts)
    elif name == "lasso":
        beta = _coordinate_descent(Z, ts, _ML_ALPHA, 1.0)
    elif name == "elastic_net":
        beta = _coordinate_descent(Z, ts, _ML_ALPHA, 0.5)
    elif name == "knn":
        k = min(_ML_KNN_K, Z.shape[0])

        def predict_knn(recent: np.ndarray) -> float:
            q = (recent - mu_x) / sd_x
            dist = np.sqrt(((Z - q) ** 2).sum(axis=1))
            nearest = np.argpartition(dist, k - 1)[:k]
            return float(ts[nearest].mean() * sd_t + mu_t)

        return predict_knn
    else:
        raise ValueError(f"unknown regressor {name!r}")

    def predict(recent: np.ndarray) -> float:
        q = (recent - mu_x) / sd_x
        return float((q @ beta) * sd_t + mu_t)

    return predict


def _ml_forecast(name: str, train: np.ndarray, h: int, season: int) -> np.ndarray:
    """Recursive multi-step forecast: each step feeds the previous prediction back
    in as a lag. Errors compound with the horizon, which the backtest shows."""
    lags = ml_lag_count(season)
    predict = _ml_fit_predict(name, train, lags)
    hist = list(map(float, train))
    out = np.empty(h)
    for i in range(h):
        recent = np.array([hist[-j] for j in range(1, lags + 1)])
        out[i] = predict(recent)
        hist.append(out[i])
    return out


def _forecast_by_name(name: str, train: np.ndarray, h: int, season: int, d: int) -> dict[str, np.ndarray | None]:
    if name in ML_MODEL_NAMES:
        return {"mean": _ml_forecast(name, train, h, season), "lo80": None, "hi80": None}
    if name == "naive":
        return {"mean": naive_forecast(train, h), "lo80": None, "hi80": None}
    if name == "seasonal_naive":
        return {"mean": seasonal_naive_forecast(train, h, season), "lo80": None, "hi80": None}
    if name == "drift":
        return {"mean": drift_forecast(train, h), "lo80": None, "hi80": None}
    if name == "holt_winters":
        fit = fit_holt_winters(train, season=season)
        return {"mean": forecast_holt_winters(fit, len(train), h), "lo80": None, "hi80": None}
    if name == "arima":
        fit, _ = select_arima(train, d=d, max_p=ARIMA_MAX_ORDER, max_q=ARIMA_MAX_ORDER)
        f = forecast_arima(fit, h)
        return {"mean": f["mean"], "lo80": f["lo80"], "hi80": f["hi80"]}
    raise ValueError(f"unknown model {name!r}")


MODEL_NAMES: tuple[str, ...] = ("naive", "seasonal_naive", "drift", "holt_winters", "arima", *ML_MODEL_NAMES)


ARIMA_MAX_ORDER = 3  # same search bound for the scored model and the published forecast


def backtest_scorecard(
    y: Any,
    *,
    horizon: int = 5,
    n_origins: int = 12,
    season: int = 5,
    d: int = 0,
    models: tuple[str, ...] = MODEL_NAMES,
) -> dict[str, Any]:
    """Rolling-origin out-of-sample comparison of the model zoo.

    Origins step forward by ``horizon`` so the last one ends at the final
    observation. Errors are pooled over the origins at which *every* model
    could be fitted, so the models are compared on the same forecast cases
    (``comparable``). If no such origin exists the table is still shown per
    model, but no winner is named. MASE scales by the in-sample seasonal
    naive MAE (lag ``season``) when season > 1, matching the seasonal baseline.
    """
    y = _clean(y)
    n = len(y)
    min_train = max(30, 3 * season + 5)
    if n < min_train + horizon:
        raise ValueError(f"need at least {min_train + horizon} observations for a backtest; got {n}")
    origins = [n - horizon * k for k in range(n_origins, 0, -1)]
    origins = [o for o in origins if o >= min_train and o + horizon <= n]
    if not origins:
        raise ValueError("no backtest origin leaves enough training data")
    fitted_origins: dict[str, int] = {name: 0 for name in models}
    per_origin: list[dict[str, dict[str, Any] | None]] = []
    for o in origins:
        train = y[:o]
        actual = y[o:o + horizon]
        lag = season if season > 1 and len(train) > season else 1
        scale = float(np.mean(np.abs(train[lag:] - train[:-lag]))) if len(train) > lag else float("nan")
        cell: dict[str, dict[str, Any] | None] = {}
        for name in models:
            try:
                f = _forecast_by_name(name, train, horizon, season, d)
            except ValueError:
                cell[name] = None
                continue
            fitted_origins[name] += 1
            lo, hi = f["lo80"], f["hi80"]
            cell[name] = {
                "act": actual,
                "pred": np.asarray(f["mean"], dtype=float),
                "scale": scale,
                "lo": None if lo is None else np.asarray(lo, dtype=float),
                "hi": None if hi is None else np.asarray(hi, dtype=float),
            }
        per_origin.append(cell)
    common = [cell for cell in per_origin if all(cell[name] is not None for name in models)]
    comparable = bool(common)
    use = common if comparable else per_origin
    rows: list[dict[str, Any]] = []
    for name in models:
        pieces = [cell[name] for cell in use if cell[name] is not None]
        if not pieces:
            rows.append({"model": name, "status": "not_fitted", "origins": 0, "own_origins": fitted_origins[name]})
            continue
        act = np.concatenate([p["act"] for p in pieces])
        pred = np.concatenate([p["pred"] for p in pieces])
        e = act - pred
        ae = np.abs(e)
        nonzero = act != 0
        mape = float(np.mean(np.abs(e[nonzero] / act[nonzero])) * 100.0) if nonzero.any() else None
        denom = np.abs(act) + np.abs(pred)
        smape = float(np.mean(np.where(denom > 0, 2.0 * ae / np.where(denom > 0, denom, 1.0), 0.0)) * 100.0)
        scales = np.concatenate([np.full(horizon, p["scale"]) for p in pieces])
        mase = float(np.mean(ae / scales)) if np.all(np.isfinite(scales)) and np.all(scales > 0) else None
        coverage = None
        if all(p["lo"] is not None and p["hi"] is not None for p in pieces):
            lo = np.concatenate([p["lo"] for p in pieces])
            hi = np.concatenate([p["hi"] for p in pieces])
            if np.isfinite(lo).all() and np.isfinite(hi).all():
                coverage = float(np.mean((act >= lo) & (act <= hi)))
        rows.append({
            "model": name,
            "status": "ok",
            "origins": len(pieces),
            "own_origins": fitted_origins[name],
            "n_forecasts": int(act.size),
            "mae": float(np.mean(ae)),
            "rmse": float(math.sqrt(np.mean(e * e))),
            "mape": mape,
            "smape": smape,
            "mase": mase,
            "bias": float(np.mean(e)),
            "coverage80": coverage,
        })
    baseline_name = "seasonal_naive" if season > 1 else "naive"
    baseline_mae = next((r["mae"] for r in rows if r["model"] == baseline_name and r.get("status") == "ok"), None)
    for r in rows:
        if r.get("status") != "ok" or not comparable:
            r["beats_baseline"] = None
            continue
        r["beats_baseline"] = None if baseline_mae is None or r["model"] == baseline_name else bool(r["mae"] < baseline_mae)
    ranked = sorted((r for r in rows if r.get("status") == "ok"), key=lambda r: r["mae"])
    if comparable:
        for rank, r in enumerate(ranked, start=1):
            r["rank"] = rank
    return {
        "rows": rows,
        "horizon": horizon,
        "origins": len(use),
        "origins_total": len(origins),
        "comparable": comparable,
        "baseline": baseline_name,
        "best_model": ranked[0]["model"] if (ranked and comparable) else None,
    }


def forecast_with(name: str, y: Any, h: int, *, season: int = 5, d: int = 0) -> dict[str, np.ndarray | None]:
    """Forecast from a named model fitted on the full sample (for the UI)."""
    arr = _clean(y)
    return _forecast_by_name(name, arr, h, season, d)


# ---------------------------------------------------------------------------
# Decomposition and anomaly flags
# ---------------------------------------------------------------------------


def classical_decompose(y: Any, period: int) -> dict[str, np.ndarray]:
    """Additive classical decomposition (centred moving average trend, mean
    seasonal index). This is not STL; the residual is y - trend - seasonal."""
    arr = _clean(y)
    m = int(period)
    n = len(arr)
    if m < 2:
        raise ValueError("period must be >= 2")
    if n < 2 * m + 2:
        raise ValueError(f"need at least {2 * m + 2} points for period {m}; got {n}")
    if m % 2 == 1:
        w = np.ones(m) / m
    else:
        w = np.concatenate([[0.5], np.ones(m - 1), [0.5]]) / m
    half = len(w) // 2
    trend = np.full(n, np.nan)
    conv = np.convolve(arr, w, mode="valid")
    trend[half:half + len(conv)] = conv
    detr = arr - trend
    idx = np.array([np.nanmean(detr[k::m]) for k in range(m)])
    idx = idx - np.nanmean(idx)
    seasonal = np.array([idx[t % m] for t in range(n)])
    resid = arr - trend - seasonal
    return {"trend": trend, "seasonal": seasonal, "resid": resid, "seasonal_index": idx}


def _odd_at_least(value: float, minimum: int = 3) -> int:
    k = max(int(minimum), int(math.ceil(value)))
    return k if k % 2 == 1 else k + 1


def _loess(x: np.ndarray, y: np.ndarray, xout: np.ndarray, q: int,
           weights: np.ndarray, degree: int) -> np.ndarray:
    """Cleveland LOESS: at each ``xout`` point, the ``q`` nearest neighbours
    are weighted by the tricube kernel (times the robustness ``weights``) and
    a degree-0 (weighted mean) or degree-1 (weighted line) fit is evaluated at
    that point. ``x`` must be sorted and equally spaced (the STL callers pass
    integer positions), so the neighbourhood is a contiguous block and the
    line fit is the closed-form weighted least squares, vectorised per chunk."""
    n = x.size
    q = min(max(int(q), 2), n)
    if degree == 0:
        return _loess_mean(x, y, xout, q, weights)
    out = np.empty(xout.size, dtype=float)
    offsets = np.arange(q)[None, :]
    chunk = 512
    for lo in range(0, xout.size, chunk):
        xo = xout[lo:lo + chunk][:, None]
        start = np.clip(np.searchsorted(x, xo[:, 0]) - q // 2, 0, n - q)
        idx = start[:, None] + offsets
        xb, yb, wb = x[idx], y[idx], weights[idx]
        dx = xb - xo
        d = np.abs(dx)
        h = d.max(axis=1, keepdims=True)
        u = np.where(h > 0, d / np.where(h > 0, h, 1.0), 0.0)
        w = wb * np.clip(1.0 - u ** 3, 0.0, None) ** 3
        s0 = w.sum(axis=1)
        s1 = (w * dx).sum(axis=1)
        s2 = (w * dx * dx).sum(axis=1)
        t0 = (w * yb).sum(axis=1)
        t1 = (w * dx * yb).sum(axis=1)
        det = s0 * s2 - s1 * s1
        safe_s0 = np.where(s0 > 0, s0, 1.0)
        line = np.where(det > 1e-12 * safe_s0 * safe_s0,
                        (s2 * t0 - s1 * t1) / np.where(det != 0, det, 1.0),
                        t0 / safe_s0)
        out[lo:lo + chunk] = np.where(s0 > 0, line, yb.mean(axis=1))
    return out


def _loess_mean(x: np.ndarray, y: np.ndarray, xout: np.ndarray, q: int,
                weights: np.ndarray) -> np.ndarray:
    """Degree-0 LOESS, vectorised in row chunks: the tricube-weighted mean of the
    ``q`` nearest neighbours of every ``xout`` point."""
    out = np.empty(xout.size, dtype=float)
    chunk = 256
    for lo in range(0, xout.size, chunk):
        xo = xout[lo:lo + chunk]
        dist = np.abs(xo[:, None] - x[None, :])
        h = np.partition(dist, q - 1, axis=1)[:, q - 1]
        safe = np.where(h > 0, h, 1.0)
        u = np.where(h[:, None] > 0, dist / safe[:, None], 0.0)
        tri = np.clip(1.0 - u ** 3, 0.0, None) ** 3
        wmat = tri * weights[None, :]
        s0 = wmat.sum(axis=1)
        num = wmat @ y
        fallback = float(y.mean())
        out[lo:lo + chunk] = np.where(s0 > 0, num / np.where(s0 > 0, s0, 1.0), fallback)
    return out


def _loess_jumped(x: np.ndarray, y: np.ndarray, q: int, weights: np.ndarray,
                  degree: int, jump: int) -> np.ndarray:
    """LOESS evaluated every ``jump`` points and linearly interpolated between
    (R's stl convention), so long series stay fast with the same smoother."""
    if jump <= 1:
        return _loess(x, y, x, q, weights, degree)
    knots = np.unique(np.r_[np.arange(0, x.size, jump), x.size - 1])
    vals = _loess(x, y, x[knots], q, weights, degree)
    return np.interp(x, x[knots], vals)


def _moving_average(values: np.ndarray, k: int) -> np.ndarray:
    return np.convolve(values, np.ones(k) / k, mode="valid")


def _stl_seasonal(detrended: np.ndarray, m: int, s_win: int, l_win: int,
                  rob: np.ndarray) -> np.ndarray:
    """One STL seasonal step: LOESS-smooth every cycle-subseries (extended by
    one point at each end), remove the low-pass component, return the seasonal."""
    n = detrended.size
    ext = np.zeros(n + 2 * m)
    for j in range(m):
        pos = np.arange(j, n, m)
        if pos.size == 0:
            continue
        k = np.arange(pos.size, dtype=float)
        xo = np.arange(-1, pos.size + 1, dtype=float)
        sm = _loess(k, detrended[pos], xo, s_win, rob[pos], degree=0)
        ext[j + m * (np.arange(-1, pos.size + 1) + 1)] = sm
    low = _moving_average(ext, m)
    low = _moving_average(low, m)
    low = _moving_average(low, 3)
    xs = np.arange(n, dtype=float)
    low_smooth = _loess_jumped(xs, low, l_win, np.ones(n), 1, math.ceil(l_win / 10))
    return ext[m:m + n] - low_smooth


def stl_decompose(y: Any, period: int, *, robust: bool = True, seasonal_window: int = 7,
                  trend_window: int | None = None, low_pass_window: int | None = None,
                  inner: int | None = None, outer: int | None = None) -> dict[str, Any]:
    """Seasonal-trend decomposition by LOESS (Cleveland, Cleveland, McRae and
    Terpenning 1990), written in numpy. ``y = trend + seasonal + resid`` holds
    exactly. The seasonal component is centred so that its values over one
    period sum to zero (the removed mean moves into the trend). ``robust`` adds
    bisquare outer iterations (R's defaults: inner 1, outer 15) so isolated
    spikes do not pull the trend or the seasonal. Windows follow the standard
    defaults: trend = nextodd(ceil(1.5 p / (1 - 1.5 / s))), low-pass = nextodd(p)."""
    arr = _clean(y)
    m = int(period)
    n = arr.size
    if m < 2:
        raise ValueError("period must be >= 2")
    if n < 2 * m + 2:
        raise ValueError(f"need at least {2 * m + 2} points for period {m}; got {n}")
    s_win = _odd_at_least(seasonal_window, 3)
    t_win = int(trend_window) if trend_window else _odd_at_least(1.5 * m / (1.0 - 1.5 / s_win))
    l_win = int(low_pass_window) if low_pass_window else _odd_at_least(m)
    n_inner = int(inner) if inner is not None else (1 if robust else 2)
    n_outer = int(outer) if outer is not None else (15 if robust else 0)
    x = np.arange(n, dtype=float)
    trend = np.zeros(n)
    seasonal = np.zeros(n)
    rob = np.ones(n)
    for _ in range(n_outer + 1):
        for _ in range(n_inner):
            seasonal = _stl_seasonal(arr - trend, m, s_win, l_win, rob)
            trend = _loess_jumped(x, arr - seasonal, t_win, rob, 1, math.ceil(t_win / 10))
        resid = arr - trend - seasonal
        if robust:
            h = 6.0 * float(np.median(np.abs(resid)))
            if h > 0:
                u = np.abs(resid) / h
                rob = np.where(u < 1.0, (1.0 - u ** 2) ** 2, 0.0)
    pattern = np.array([float(np.mean(seasonal[j::m])) for j in range(m)])
    pattern = pattern - float(pattern.mean())
    seasonal_centred = np.array([pattern[t % m] for t in range(n)])
    trend = trend + (seasonal - seasonal_centred)
    seasonal = seasonal_centred
    resid = arr - trend - seasonal
    return {
        "trend": trend, "seasonal": seasonal, "resid": resid,
        "seasonal_index": pattern, "robust_weights": rob,
        "windows": {"seasonal": s_win, "trend": t_win, "low_pass": l_win},
        "iterations": {"inner": n_inner, "outer": n_outer if robust else 0},
        "robust": bool(robust),
    }


def _avg_path_c(n: float) -> float:
    """Average path length of an unsuccessful BST search over n points (Liu et
    al. 2008): the normaliser for isolation-forest path lengths."""
    if n <= 1:
        return 0.0
    return 2.0 * (math.log(n - 1.0) + 0.5772156649015329) - 2.0 * (n - 1.0) / n


def _isolation_tree_depths(sample: np.ndarray, query: np.ndarray, rng: np.random.Generator, depth_limit: int) -> np.ndarray:
    """Path length of every query point through one random isolation tree grown
    on ``sample``. Splits are uniform between the node's min and max."""
    depths = np.zeros(query.shape[0])
    # Each stack item: (indices into query, node sample values, depth)
    stack: list[tuple[np.ndarray, np.ndarray, int]] = [(np.arange(query.shape[0]), sample, 0)]
    while stack:
        q_idx, values, depth = stack.pop()
        size = values.size
        lo, hi = (float(values.min()), float(values.max())) if size else (0.0, 0.0)
        if depth >= depth_limit or size <= 1 or hi <= lo:
            depths[q_idx] = depth + _avg_path_c(float(size))
            continue
        split = float(rng.uniform(lo, hi))
        left_vals = values[values < split]
        right_vals = values[values >= split]
        go_left = query[q_idx] < split
        stack.append((q_idx[go_left], left_vals, depth + 1))
        stack.append((q_idx[~go_left], right_vals, depth + 1))
    return depths


def isolation_forest_scores(values: Any, n_trees: int = 100, max_samples: int = 256, seed: int = 42) -> np.ndarray:
    """Anomaly score in (0, 1] per point (Liu, Ting and Zhou 2008). Values near 1
    isolate quickly and are anomalous; values well below 0.5 look normal. The
    forest is univariate on the value itself and seeded, so the same input gives
    the same flags. NaN inputs are never scored."""
    x = np.asarray(values, dtype=float).ravel()
    finite = np.isfinite(x)
    v = x[finite]
    if v.size < 8:
        raise ValueError("need at least 8 finite values for an isolation forest")
    psi = int(min(max(2, max_samples), v.size))
    depth_limit = int(math.ceil(math.log2(psi)))
    rng = np.random.default_rng(seed)
    total = np.zeros(v.size)
    for _ in range(int(n_trees)):
        sub = v[rng.choice(v.size, size=psi, replace=False)]
        total += _isolation_tree_depths(sub, v, rng, depth_limit)
    mean_depth = total / float(n_trees)
    scores = np.full(x.shape, np.nan)
    norm = _avg_path_c(float(psi))
    scores[finite] = np.power(2.0, -mean_depth / norm) if norm > 0 else 0.5
    return scores


def detect_anomalies(values: Any, method: str = "residual_mad", threshold: float | None = None) -> dict[str, Any]:
    """Flag outliers. ``residual_mad``: robust z = 0.6745 (x - median) / MAD,
    flagged when |z| > threshold (default 3.5). ``zscore``: |x - mean| / std
    > threshold (default 3). ``iqr``: outside Tukey fences Q1 - k IQR and
    Q3 + k IQR (k = threshold, default 1.5). NaN inputs are never flagged."""
    x = np.asarray(values, dtype=float).ravel()
    finite = np.isfinite(x)
    if finite.sum() < 8:
        raise ValueError("need at least 8 finite values to flag anomalies")
    v = x[finite]
    scores = np.full(x.shape, np.nan)
    if method == "residual_mad":
        thr = 3.5 if threshold is None else float(threshold)
        med = float(np.median(v))
        mad = float(np.median(np.abs(v - med)))
        if mad == 0:
            raise ValueError("MAD is zero; the residual has no robust spread to score against")
        scores[finite] = 0.6745 * (v - med) / mad
        flags = np.zeros(x.shape, dtype=bool)
        flags[finite] = np.abs(scores[finite]) > thr
    elif method == "zscore":
        thr = 3.0 if threshold is None else float(threshold)
        sd = float(np.std(v, ddof=1))
        if sd == 0:
            raise ValueError("standard deviation is zero; z-scores are undefined")
        scores[finite] = (v - float(np.mean(v))) / sd
        flags = np.zeros(x.shape, dtype=bool)
        flags[finite] = np.abs(scores[finite]) > thr
    elif method == "iqr":
        k = 1.5 if threshold is None else float(threshold)
        q1, q3 = np.percentile(v, [25, 75])
        iqr = q3 - q1
        lo_f, hi_f = q1 - k * iqr, q3 + k * iqr
        scores[finite] = np.where(v > hi_f, (v - q3) / iqr if iqr else np.inf,
                                  np.where(v < lo_f, (v - q1) / iqr if iqr else -np.inf, 0.0))
        flags = np.zeros(x.shape, dtype=bool)
        flags[finite] = (v < lo_f) | (v > hi_f)
        thr = k
    elif method == "isolation_forest":
        # Score cut-off 0.6 is the usual reading of Liu et al.: clearly isolated points.
        thr = 0.6 if threshold is None else float(threshold)
        scores = isolation_forest_scores(x)
        flags = np.zeros(x.shape, dtype=bool)
        flags[finite] = scores[finite] > thr
    else:
        raise ValueError("method must be residual_mad, zscore, iqr or isolation_forest")
    return {"flags": flags, "scores": scores, "threshold": float(thr), "method": method, "count": int(flags.sum())}


# ---------------------------------------------------------------------------
# Stationarity, autocorrelation, serial and normality tests
# ---------------------------------------------------------------------------


def _mackinnon_crit(n: int) -> dict[str, float]:
    """MacKinnon (2010) response surface for the ADF tau statistic with a
    constant and no trend (N = 1 variable)."""
    table = {
        "1%": (-3.43035, -6.5393, -16.786, -79.433),
        "5%": (-2.86154, -2.8903, -4.234, -40.040),
        "10%": (-2.56677, -1.5384, -2.809, 0.0),
    }
    out: dict[str, float] = {}
    for key, (b0, b1, b2, b3) in table.items():
        out[key] = b0 + b1 / n + b2 / n ** 2 + b3 / n ** 3
    return out


def mackinnon_p_value(tau: float) -> float:
    """MacKinnon (1994) approximate p-value for the ADF tau statistic with a
    constant and no trend. Interpolated from the response polynomials, not a
    table lookup: values beyond the tabulated range are clipped to 0 or 1."""
    if not math.isfinite(tau):
        return float("nan")
    if tau > 1e9:
        return 1.0
    if tau < -18.83:
        return 0.0
    if tau <= -1.61:
        z = 2.1659 + 1.4412 * tau + 0.038269 * tau * tau
    else:
        z = 1.7339 + 0.93202 * tau - 0.12745 * tau ** 2 - 0.010368 * tau ** 3
    return float(min(max(norm_cdf(z), 0.0), 1.0))


def adf_test(y: Any, max_lag: int | None = None) -> dict[str, Any]:
    """Augmented Dickey-Fuller test with a constant. Lag order chosen by AIC
    on a common sample. Unit-root null; reject at 5% when tau < critical value."""
    x = _clean(y)
    n = len(x)
    if n < 20:
        raise ValueError(f"ADF needs at least 20 observations; got {n}")
    if max_lag is None:
        max_lag = int(math.ceil(12.0 * (n / 100.0) ** 0.25))
    max_lag = max(0, min(max_lag, n // 4))
    dx = np.diff(x)  # dx[j] = x[j+1] - x[j]
    t_idx = list(range(max_lag + 1, n))
    best: dict[str, Any] | None = None
    for k in range(max_lag + 1):
        rows = t_idx
        cols = [np.ones(len(rows)), np.array([x[t - 1] for t in rows])]
        cols += [np.array([dx[t - 1 - i] for t in rows]) for i in range(1, k + 1)]
        X = np.column_stack(cols)
        target = np.array([dx[t - 1] for t in rows])
        beta, resid, rss = _ols(X, target)
        nobs = len(rows)
        aic = nobs * math.log(max(rss / nobs, 1e-300)) + 2 * X.shape[1]
        if best is None or aic < best["aic"]:
            dof = nobs - X.shape[1]
            sigma2 = rss / dof if dof > 0 else float("nan")
            try:
                cov = sigma2 * np.linalg.inv(X.T @ X)
                se = math.sqrt(cov[1, 1])
            except (np.linalg.LinAlgError, ValueError):
                se = float("nan")
            tau = float(beta[1] / se) if se and np.isfinite(se) and se > 0 else float("nan")
            best = {"aic": aic, "lags": k, "tau": tau, "n_used": nobs}
    if best is None or not np.isfinite(best["tau"]):
        raise ValueError("ADF regression is degenerate (constant or perfectly collinear series)")
    crit = _mackinnon_crit(best["n_used"])
    reject = best["tau"] < crit["5%"]
    return {
        "statistic": best["tau"],
        "lags": best["lags"],
        "n_used": best["n_used"],
        "critical": crit,
        "p_value": mackinnon_p_value(best["tau"]),
        "p_method": "MacKinnon (1994) interpolated",
        "reject_5pct": bool(reject),
        "null": "unit root",
    }


def kpss_test(y: Any, lags: int | None = None) -> dict[str, Any]:
    """KPSS test for level stationarity (null: stationary). Newey-West long-run
    variance with the Bartlett kernel. Reject at 5% when eta > 0.463."""
    x = _clean(y)
    n = len(x)
    if n < 20:
        raise ValueError(f"KPSS needs at least 20 observations; got {n}")
    e = x - x.mean()
    s = np.cumsum(e)
    if lags is None:
        lags = int(math.ceil(4.0 * (n / 100.0) ** 0.25))
    lags = min(lags, n - 1)
    gamma0 = float(e @ e) / n
    lrv = gamma0
    for j in range(1, lags + 1):
        gj = float(e[j:] @ e[:-j]) / n
        lrv += 2.0 * (1.0 - j / (lags + 1.0)) * gj
    if lrv <= 0:
        raise ValueError("KPSS long-run variance is not positive")
    eta = float((s @ s) / (n * n * lrv))
    crit = {"10%": 0.347, "5%": 0.463, "2.5%": 0.574, "1%": 0.739}
    p_value, truncated = _kpss_p_value(eta)
    return {"statistic": eta, "lags": lags, "critical": crit, "p_value": p_value,
            "p_truncated": truncated, "p_method": "interpolated from Kwiatkowski et al. (1992) critical values",
            "reject_5pct": bool(eta > crit["5%"]), "null": "level stationarity"}


_KPSS_STATS = (0.347, 0.463, 0.574, 0.739)
_KPSS_PVALS = (0.10, 0.05, 0.025, 0.01)


def _kpss_p_value(eta: float) -> tuple[float, str | None]:
    """Linear interpolation of the KPSS p-value between the published critical
    values. Outside that range the bound is reported with a truncation flag
    ('greater_than_0.10' or 'less_than_0.01') instead of an extrapolated value."""
    if eta <= _KPSS_STATS[0]:
        return float(_KPSS_PVALS[0]), "greater_than_0.10"
    if eta >= _KPSS_STATS[-1]:
        return float(_KPSS_PVALS[-1]), "less_than_0.01"
    return float(np.interp(eta, _KPSS_STATS, _KPSS_PVALS)), None


def stationarity_verdict(y: Any) -> dict[str, Any]:
    adf = adf_test(y)
    kpss = kpss_test(y)
    if adf["reject_5pct"] and not kpss["reject_5pct"]:
        verdict = "stationary"
    elif not adf["reject_5pct"] and kpss["reject_5pct"]:
        verdict = "unit_root"
    elif adf["reject_5pct"] and kpss["reject_5pct"]:
        verdict = "conflicting"
    else:
        verdict = "inconclusive"
    return {"adf": adf, "kpss": kpss, "verdict": verdict}


def recommended_differencing(y: Any, max_d: int = 2) -> dict[str, Any]:
    """Smallest d <= max_d whose d-times differenced series is stationary by
    the ADF + KPSS verdict; None when no d qualifies."""
    x = _clean(y)
    steps: list[dict[str, Any]] = []
    cur = x
    for d in range(max_d + 1):
        if np.ptp(cur) == 0:
            # A constant series is trivially stationary (e.g. a linear trend after one difference).
            steps.append({"d": d, "verdict": "constant", "n": int(len(cur))})
            return {"d": d, "steps": steps}
        try:
            verdict = stationarity_verdict(cur)["verdict"]
            steps.append({"d": d, "verdict": verdict, "n": int(len(cur))})
        except ValueError as exc:
            steps.append({"d": d, "verdict": "error", "n": int(len(cur)), "error": str(exc)})
            verdict = "error"
        if verdict == "stationary":
            return {"d": d, "steps": steps}
        if d < max_d:
            cur = np.diff(cur)
    return {"d": None, "steps": steps}


def acf_pacf(y: Any, nlags: int = 20) -> dict[str, Any]:
    x = _clean(y)
    n = len(x)
    if n < 10:
        raise ValueError("ACF needs at least 10 observations")
    nlags = max(1, min(nlags, n // 2))
    xm = x - x.mean()
    c0 = float(xm @ xm) / n
    if c0 == 0:
        raise ValueError("series is constant; ACF is undefined")
    acf = np.array([1.0] + [float(xm[k:] @ xm[:-k]) / n / c0 for k in range(1, nlags + 1)])
    # Durbin-Levinson for PACF.
    pacf = np.zeros(nlags + 1)
    pacf[0] = 1.0
    phi_prev = np.zeros(0)
    for k in range(1, nlags + 1):
        if k == 1:
            phi_kk = acf[1]
            phi_new = np.array([phi_kk])
        else:
            num = acf[k] - float(phi_prev @ acf[k - 1:0:-1])
            den = 1.0 - float(phi_prev @ acf[1:k])
            phi_kk = num / den if den != 0 else 0.0
            phi_new = np.concatenate([phi_prev - phi_kk * phi_prev[::-1], [phi_kk]])
        pacf[k] = phi_kk
        phi_prev = phi_new
    band = Z95 / math.sqrt(n)
    # Bartlett (1946) standard error for the ACF at lag k: the variance grows with
    # the squared autocorrelations of the earlier lags. The PACF keeps the
    # white-noise bound (Z95 / sqrt(n)), which is the usual convention for it.
    acf_band = [0.0]
    cum = 0.0
    for k in range(1, nlags + 1):
        acf_band.append(Z95 * math.sqrt((1.0 + 2.0 * cum) / n))
        cum += float(acf[k]) ** 2
    return {"acf": acf, "pacf": pacf, "band": band, "acf_band": np.array(acf_band[1:]), "nlags": nlags, "n": n}


def suggested_order(
    acf: np.ndarray,
    pacf: np.ndarray,
    band: Any,
    max_order: int = 5,
    pacf_band: float | None = None,
) -> dict[str, int]:
    """Heuristic (p, q): last lag before the first insignificant run of PACF
    (p) and ACF (q). ``band`` is a scalar white-noise bound or a per-lag
    Bartlett band array for the ACF (index 0 is lag 1). ``pacf_band`` is the
    PACF bound; it defaults to ``band`` when ``band`` is a scalar. Labelled
    heuristic in the UI."""

    def cutoff(vals: np.ndarray, bounds: Any) -> int:
        k = 0
        for lag in range(1, len(vals)):
            limit = float(bounds[lag - 1]) if np.ndim(bounds) else float(bounds)
            if abs(vals[lag]) > limit:
                k = lag
            else:
                break
        return min(k, max_order)

    if pacf_band is None:
        if np.ndim(band):
            raise ValueError("pacf_band is required when the ACF band is per lag")
        pacf_band = float(band)
    return {"p": cutoff(pacf, pacf_band), "q": cutoff(acf, band)}


def ljung_box(y: Any, lags: int = 10, fitted_params: int = 0) -> dict[str, Any]:
    x = _clean(y)
    n = len(x)
    lags = max(1, min(lags, n - 2))
    ac = acf_pacf(x, nlags=lags)["acf"]
    q = n * (n + 2) * sum(float(ac[k]) ** 2 / (n - k) for k in range(1, lags + 1))
    dof = lags - fitted_params
    if dof <= 0:
        raise ValueError("Ljung-Box degrees of freedom must be positive")
    p = chi2_sf(q, dof)
    return {"statistic": float(q), "lags": lags, "dof": dof, "p_value": float(p), "reject_5pct": bool(p < 0.05)}


def jarque_bera(y: Any) -> dict[str, Any]:
    x = _clean(y)
    n = len(x)
    if n < 8:
        raise ValueError("Jarque-Bera needs at least 8 observations")
    m = x - x.mean()
    m2 = float(np.mean(m ** 2))
    if m2 == 0:
        raise ValueError("series is constant")
    skew = float(np.mean(m ** 3) / m2 ** 1.5)
    kurt = float(np.mean(m ** 4) / m2 ** 2)
    jb = n / 6.0 * (skew ** 2 + (kurt - 3.0) ** 2 / 4.0)
    p = math.exp(-jb / 2.0)
    return {"statistic": float(jb), "p_value": float(p), "skew": skew, "excess_kurtosis": kurt - 3.0,
            "reject_5pct": bool(p < 0.05), "n": n}


def granger_causality(effect: Any, cause: Any, lag: int = 2) -> dict[str, Any]:
    """Does ``cause`` help predict ``effect`` at lags 1..lag? F-test of the
    restricted (own lags) against the unrestricted (own + cause lags) OLS."""
    yv = _clean(effect)
    xv = _clean(cause)
    if yv.size != xv.size:
        raise ValueError("series must be the same length")
    n = yv.size
    lag = int(lag)
    if lag < 1:
        raise ValueError("lag must be >= 1")
    N = n - lag
    if N <= 2 * lag + 5:
        raise ValueError(f"too few observations ({n}) for lag {lag}")
    target = yv[lag:]
    own = [yv[lag - i:n - i] for i in range(1, lag + 1)]
    other = [xv[lag - i:n - i] for i in range(1, lag + 1)]
    ones = np.ones(N)
    Xr = np.column_stack([ones] + own)
    Xu = np.column_stack([ones] + own + other)
    _, _, rss_r = _ols(Xr, target)
    _, _, rss_u = _ols(Xu, target)
    df1 = lag
    df2 = N - (2 * lag + 1)
    if rss_u <= 0 or df2 <= 0:
        raise ValueError("degenerate regression in Granger test")
    f_stat = ((rss_r - rss_u) / df1) / (rss_u / df2)
    p = f_sf(max(f_stat, 0.0), df1, df2)
    return {"statistic": float(f_stat), "df1": df1, "df2": df2, "p_value": float(p),
            "lag": lag, "n": int(N), "reject_5pct": bool(p < 0.05)}


# ---------------------------------------------------------------------------
# Distribution analysis
# ---------------------------------------------------------------------------


def _student_t_logpdf(x: np.ndarray, mu: float, s: float, nu: float) -> np.ndarray:
    z = (x - mu) / s
    return (math.lgamma((nu + 1) / 2) - math.lgamma(nu / 2) - 0.5 * math.log(nu * math.pi) - math.log(s)
            - (nu + 1) / 2 * np.log1p(z * z / nu))


def _student_t_cdf_vec(x: np.ndarray, mu: float, s: float, nu: float) -> np.ndarray:
    return np.array([t_cdf((float(v) - mu) / s, nu) for v in x])


_ERFC_VEC = np.vectorize(math.erfc, otypes=[float])


def _skew_normal_logpdf(x: np.ndarray, xi: float, omega: float, alpha: float) -> np.ndarray:
    """Log density of the skew-normal: (2/omega) phi(z) Phi(alpha z), z = (x - xi) / omega.

    log Phi is evaluated through erfc (no scipy) and floored so deep tails stay finite.
    """
    z = (x - xi) / omega
    log_phi = -0.5 * z * z - 0.5 * math.log(2.0 * math.pi)
    phi_cdf = 0.5 * _ERFC_VEC(-alpha * z / math.sqrt(2.0))
    return math.log(2.0) - math.log(omega) + log_phi + np.log(np.maximum(phi_cdf, 1e-300))


def _skew_normal_cdf(x: np.ndarray, xi: float, omega: float, alpha: float) -> np.ndarray:
    """CDF by cumulative trapezoid integration of the density on a fine grid (no scipy)."""
    lo = min(float(x.min()), xi) - 8.0 * omega
    hi = max(float(x.max()), xi) + 8.0 * omega
    grid = np.linspace(lo, hi, 6001)
    pdf = np.exp(_skew_normal_logpdf(grid, xi, omega, alpha))
    cum = np.concatenate([[0.0], np.cumsum((pdf[1:] + pdf[:-1]) / 2.0 * np.diff(grid))])
    total = float(cum[-1])
    if total <= 0.0 or not math.isfinite(total):
        return np.full(x.shape, np.nan)
    return np.interp(x, grid, cum / total)


def _nelder_mead(f, x0: np.ndarray, steps: np.ndarray, max_iter: int = 1200, tol: float = 1e-9):
    """Derivative-free simplex minimiser (numpy only). Returns (argmin, min value)."""
    n = len(x0)
    simplex = [np.asarray(x0, dtype=float)]
    for i in range(n):
        p = np.asarray(x0, dtype=float).copy()
        p[i] += steps[i]
        simplex.append(p)
    fvals = [f(p) for p in simplex]
    for _ in range(max_iter):
        order = np.argsort(fvals)
        simplex = [simplex[i] for i in order]
        fvals = [fvals[i] for i in order]
        spread = max(float(np.max(np.abs(p - simplex[0]))) for p in simplex[1:])
        if spread < tol and abs(fvals[-1] - fvals[0]) < tol * (1.0 + abs(fvals[0])):
            break
        centroid = np.mean(simplex[:-1], axis=0)
        xr = centroid + (centroid - simplex[-1])
        fr = f(xr)
        if fr < fvals[0]:
            xe = centroid + 2.0 * (centroid - simplex[-1])
            fe = f(xe)
            if fe < fr:
                simplex[-1], fvals[-1] = xe, fe
            else:
                simplex[-1], fvals[-1] = xr, fr
        elif fr < fvals[-2]:
            simplex[-1], fvals[-1] = xr, fr
        else:
            if fr < fvals[-1]:
                xc = centroid + 0.5 * (xr - centroid)
                fc = f(xc)
                if fc <= fr:
                    simplex[-1], fvals[-1] = xc, fc
                    continue
            else:
                xc = centroid + 0.5 * (simplex[-1] - centroid)
                fc = f(xc)
                if fc < fvals[-1]:
                    simplex[-1], fvals[-1] = xc, fc
                    continue
            simplex = [simplex[0]] + [simplex[0] + 0.5 * (p - simplex[0]) for p in simplex[1:]]
            fvals = [fvals[0]] + [f(p) for p in simplex[1:]]
    best = int(np.argmin(fvals))
    return simplex[best], float(fvals[best])


def fit_skew_normal(x: np.ndarray) -> dict[str, float]:
    """Maximum likelihood skew-normal fit (location, scale, shape) by Nelder-Mead.

    Starts from moment estimates: the sign of the sample skewness seeds the shape,
    and the mean and sd seed location and scale. Scale is optimised on a log scale
    so it stays positive.
    """
    x = np.asarray(x, dtype=float)
    mean = float(x.mean())
    sd = float(x.std(ddof=1))
    m = x - mean
    m2 = float(np.mean(m ** 2))
    skew = float(np.mean(m ** 3) / m2 ** 1.5) if m2 > 0 else 0.0
    alpha0 = 2.0 * math.copysign(1.0, skew) if skew != 0.0 else 0.5
    delta0 = alpha0 / math.sqrt(1.0 + alpha0 * alpha0)
    omega0 = sd / math.sqrt(max(1.0 - 2.0 * delta0 * delta0 / math.pi, 1e-6))
    xi0 = mean - omega0 * delta0 * math.sqrt(2.0 / math.pi)

    def nll(theta: np.ndarray) -> float:
        xi, log_w, alpha = float(theta[0]), float(theta[1]), float(theta[2])
        if not (math.isfinite(xi) and math.isfinite(log_w) and math.isfinite(alpha)) or abs(alpha) > 60.0:
            return float("inf")
        value = -float(np.sum(_skew_normal_logpdf(x, xi, math.exp(log_w), alpha)))
        return value if math.isfinite(value) else float("inf")

    best, _ = _nelder_mead(
        nll,
        np.array([xi0, math.log(omega0), alpha0]),
        steps=np.array([0.1 * sd, 0.2, 0.5]),
    )
    xi, omega, alpha = float(best[0]), math.exp(float(best[1])), float(best[2])
    return {"location": xi, "scale": omega, "shape": alpha}


def distribution_fits(y: Any) -> dict[str, Any]:
    """Normal, Student-t (moments) and Laplace (MLE) fits ranked by AIC and
    BIC, each with a KS statistic. The KS p-value is asymptotic and optimistic
    when parameters are estimated from the same sample; it is labelled so."""
    x = _clean(y)
    n = len(x)
    if n < 30:
        raise ValueError(f"distribution fits need at least 30 observations; got {n}")
    mu = float(x.mean())
    sd = float(x.std(ddof=1))
    if sd == 0:
        raise ValueError("series is constant; distribution fits are undefined")
    xs = np.sort(x)
    m = xs - mu
    kurt_ex = float(np.mean(m ** 4) / np.mean(m ** 2) ** 2) - 3.0
    nu_t = 6.0 / kurt_ex + 4.0 if kurt_ex > 0.5 else 100.0
    nu_t = float(min(max(nu_t, 2.5), 100.0))
    s_t = sd * math.sqrt((nu_t - 2.0) / nu_t) if nu_t > 2 else sd
    loc = float(np.median(x))
    b_l = float(np.mean(np.abs(x - loc)))
    specs: list[dict[str, Any]] = []

    def add(name: str, params: dict[str, float], k: int, logpdf: np.ndarray, cdf: np.ndarray) -> None:
        ll = float(np.sum(logpdf))
        aic = 2 * k - 2 * ll
        bic = k * math.log(n) - 2 * ll
        d_stat = float(np.max(np.maximum(np.arange(1, n + 1) / n - cdf, cdf - np.arange(0, n) / n)))
        specs.append({
            "name": name, "params": params, "k": k, "loglik": ll, "aic": aic, "bic": bic,
            "ks_statistic": d_stat, "ks_p_value": ks_pvalue(d_stat, n),
        })

    add("normal", {"mu": mu, "sigma": sd}, 2,
        -0.5 * np.log(2 * math.pi * sd * sd) - (xs - mu) ** 2 / (2 * sd * sd),
        np.array([norm_cdf((v - mu) / sd) for v in xs]))
    add("student_t", {"mu": mu, "scale": s_t, "nu": nu_t}, 3,
        _student_t_logpdf(xs, mu, s_t, nu_t), _student_t_cdf_vec(xs, mu, s_t, nu_t))
    b = max(b_l, 1e-12)
    lap_cdf = np.where(xs < loc, 0.5 * np.exp((xs - loc) / b), 1 - 0.5 * np.exp(-(xs - loc) / b))
    add("laplace", {"loc": loc, "scale": b}, 2, -np.log(2 * b) - np.abs(xs - loc) / b, lap_cdf)
    sn = fit_skew_normal(x)
    add("skew_normal", dict(sn), 3,
        _skew_normal_logpdf(xs, sn["location"], sn["scale"], sn["shape"]),
        _skew_normal_cdf(xs, sn["location"], sn["scale"], sn["shape"]))
    specs.sort(key=lambda r: r["aic"])
    best_aic = specs[0]["name"]
    best_bic = min(specs, key=lambda r: r["bic"])["name"]
    for r in specs:
        r["rank_aic"] = [s["name"] for s in specs].index(r["name"]) + 1
        r["rank_bic"] = sorted(specs, key=lambda s: s["bic"]).index(r) + 1
    return {"n": n, "fits": specs, "best_aic": best_aic, "best_bic": best_bic,
            "ks_note": "KS p-values are asymptotic with parameters estimated from the sample; treat them as indicative."}


def return_moments(y: Any) -> dict[str, Any]:
    x = _clean(y)
    n = len(x)
    if n < 8:
        raise ValueError("need at least 8 observations")
    m = x - x.mean()
    m2 = float(np.mean(m ** 2))
    if m2 == 0:
        raise ValueError("series is constant")
    pct = {f"p{k}": float(np.percentile(x, k)) for k in (5, 25, 50, 75, 95)}
    return {
        "n": n,
        "mean": float(x.mean()),
        "std": float(x.std(ddof=1)),
        "skew": float(np.mean(m ** 3) / m2 ** 1.5),
        "excess_kurtosis": float(np.mean(m ** 4) / m2 ** 2 - 3.0),
        "min": float(x.min()),
        "max": float(x.max()),
        "percentiles": pct,
    }


# ---------------------------------------------------------------------------
# Value at risk: four estimators side by side
# ---------------------------------------------------------------------------


def var_four_ways(
    returns: Any,
    *,
    confidence: float = 0.99,
    horizon: int = 1,
    n_sims: int = 20000,
    seed: int = 42,
    disagreement_ratio: float = 1.25,
) -> dict[str, Any]:
    """Parametric, historical, Monte Carlo VaR and historical CVaR (expected
    shortfall) on the same return sample. Losses are positive numbers.

    Monte Carlo draws Student-t innovations whose mean, scale and tail
    parameter match the sample moments (seeded). h-day horizons use
    non-overlapping block sums for the historical estimate and sqrt(h) scaling
    for the parametric and simulated ones.
    """
    if not 0.5 < confidence < 1.0:
        raise ValueError("confidence must be between 0.5 and 1")
    if horizon < 1:
        raise ValueError("horizon must be >= 1")
    r = _clean(returns)
    n = len(r)
    if n < 60:
        raise ValueError(f"VaR needs at least 60 return observations; got {n}")
    mu = float(r.mean())
    sd = float(r.std(ddof=1))
    if sd == 0:
        raise ValueError("returns are constant; VaR is undefined")
    if horizon > 1:
        nb = n // horizon
        rh = r[: nb * horizon].reshape(nb, horizon).sum(axis=1)
        if rh.size < 30:
            raise ValueError("too few non-overlapping blocks for the requested horizon")
    else:
        rh = r
    mu_h = mu * horizon
    sd_h = sd * math.sqrt(horizon)
    z = norm_ppf(confidence)
    param_var = -mu_h + z * sd_h
    losses = -rh
    hist_var = float(np.quantile(losses, confidence))
    tail = losses[losses >= hist_var]
    hist_es = float(tail.mean()) if tail.size else hist_var
    kurt_ex = float(np.mean((r - mu) ** 4) / sd ** 4) - 3.0
    nu = 6.0 / kurt_ex + 4.0 if kurt_ex > 0.5 else 100.0
    nu = float(min(max(nu, 2.5), 100.0))
    s_t = sd * math.sqrt((nu - 2.0) / nu)
    rng = np.random.default_rng(seed)
    draws = rng.standard_t(nu, size=n_sims) * (s_t * math.sqrt(horizon))
    sim_returns = mu_h + draws
    sim_losses = -sim_returns
    mc_var = float(np.quantile(sim_losses, confidence))
    # Simulated expected shortfall: mean simulated loss beyond the simulated VaR.
    sim_tail = sim_losses[sim_losses >= mc_var]
    mc_cvar = float(sim_tail.mean()) if sim_tail.size else mc_var
    estimates = {"parametric": param_var, "historical": hist_var, "monte_carlo": mc_var}
    lo, hi = min(estimates.values()), max(estimates.values())
    ratio = float(hi / lo) if lo > 0 else float("inf")
    return {
        "confidence": confidence,
        "horizon": horizon,
        "n": int(n),
        "n_blocks": int(rh.size),
        "n_sims": int(n_sims),
        "seed": int(seed),
        "mc_model": "student_t_moments",
        "mc_nu": nu,
        "parametric_var": float(param_var),
        "historical_var": hist_var,
        "monte_carlo_var": mc_var,
        "monte_carlo_cvar": mc_cvar,
        "historical_cvar": hist_es,
        "disagreement_ratio": ratio,
        "disagreement": bool(ratio > disagreement_ratio),
        "disagreement_threshold": disagreement_ratio,
    }


# ---------------------------------------------------------------------------
# Dated stress windows applied to real history
# ---------------------------------------------------------------------------

DATED_WINDOWS: tuple[dict[str, str], ...] = (
    {"id": "gfc_2008", "label": "2008 financial crisis", "start": "2007-10-09", "end": "2009-03-09",
     "basis": "S&P 500 peak to trough, Oct 2007 to Mar 2009"},
    {"id": "dotcom_2000", "label": "Dot-com bust", "start": "2000-03-10", "end": "2002-10-09",
     "basis": "Nasdaq Composite peak (10 Mar 2000) to trough (9 Oct 2002)"},
    {"id": "covid_2020", "label": "COVID-19 crash", "start": "2020-02-19", "end": "2020-03-23",
     "basis": "US equity drawdown, 19 Feb to 23 Mar 2020"},
    {"id": "rates_2022", "label": "Aggressive Fed hikes", "start": "2022-01-03", "end": "2022-10-12",
     "basis": "2022 policy tightening, Jan to Oct 2022"},
    {"id": "stagflation_proxy", "label": "Stagflation (inflation shock proxy)", "start": "2021-11-01", "end": "2022-06-16",
     "basis": "Proxy: inflation surge window; the 1973-74 episode is outside the price history"},
    {"id": "risk_off_2011", "label": "Risk-off flight to quality", "start": "2011-07-22", "end": "2011-10-03",
     "basis": "Euro-area and US downgrade sell-off, Jul to Oct 2011"},
    {"id": "em_crisis_2015", "label": "Emerging-markets crisis", "start": "2015-06-01", "end": "2016-01-20",
     "basis": "China devaluation and EM sell-off, Jun 2015 to Jan 2016"},
    {"id": "mild_recession_2001", "label": "Mild recession", "start": "2001-03-01", "end": "2001-11-30",
     "basis": "NBER recession window, Mar to Nov 2001"},
    {"id": "strong_rally_2020", "label": "Strong rally (upside case)", "start": "2020-03-23", "end": "2020-08-31",
     "basis": "Post-COVID rebound, 23 Mar to 31 Aug 2020"},
)


def window_returns(prices: Any, index: Any, windows: tuple[dict[str, str], ...] = DATED_WINDOWS, tolerance_days: int = 5) -> list[dict[str, Any]]:
    """Realised return and maximum drawdown of a price series over each dated
    window. The first and last close must lie within ``tolerance_days`` of the
    window edges; otherwise the window is reported as no_history, never zero."""
    import pandas as pd

    px = pd.Series(np.asarray(prices, dtype=float), index=pd.to_datetime(index)).sort_index().dropna()
    out: list[dict[str, Any]] = []
    for w in windows:
        start = pd.Timestamp(w["start"])
        end = pd.Timestamp(w["end"])
        seg_start = px[(px.index >= start - pd.Timedelta(days=tolerance_days)) & (px.index <= start + pd.Timedelta(days=tolerance_days))]
        seg_end = px[(px.index >= end - pd.Timedelta(days=tolerance_days)) & (px.index <= end + pd.Timedelta(days=tolerance_days))]
        row: dict[str, Any] = {**w, "return": None, "max_drawdown": None, "status": "no_history"}
        if seg_start.empty or seg_end.empty:
            out.append(row)
            continue
        p0 = float(seg_start.iloc[0])
        p1 = float(seg_end.iloc[-1])
        if p0 <= 0:
            out.append(row)
            continue
        path = px[(px.index >= seg_start.index[0]) & (px.index <= seg_end.index[-1])]
        running_max = path.cummax()
        mdd = float((path / running_max - 1.0).min())
        row.update({"return": p1 / p0 - 1.0, "max_drawdown": mdd, "status": "ok",
                    "first_date": seg_start.index[0].date().isoformat(),
                    "last_date": seg_end.index[-1].date().isoformat()})
        out.append(row)
    return out


__all__ = [
    "Z80", "Z95", "norm_cdf", "norm_ppf", "betainc", "f_sf", "f_cdf", "t_cdf", "gammainc_q", "chi2_sf",
    "ks_pvalue", "ArimaFit", "fit_arima", "select_arima", "forecast_arima", "fan_chart",
    "interval_calibration", "HoltWintersFit", "fit_holt_winters", "forecast_holt_winters",
    "naive_forecast", "seasonal_naive_forecast", "drift_forecast", "backtest_scorecard", "MODEL_NAMES",
    "forecast_with", "classical_decompose", "detect_anomalies", "adf_test", "kpss_test",
    "stationarity_verdict", "recommended_differencing", "acf_pacf", "suggested_order", "ljung_box",
    "jarque_bera", "granger_causality", "distribution_fits", "return_moments", "var_four_ways",
    "DATED_WINDOWS", "window_returns", "ARIMA_MAX_ORDER",
]
