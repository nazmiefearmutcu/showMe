"""SABR smile fit per expiry and a Dupire local-volatility grid.

Pure functions, no I/O. Inputs are the provider's implied vols on one chain
snapshot (see ``vol_surface.build_surface_analytics``). Honesty rules:

* A SABR fit needs at least ``MIN_FIT_POINTS`` observed strikes inside the
  moneyness band ``|ln(K/F)| <= MONEYNESS_BAND``; otherwise the expiry has no
  fit and every fitted value is ``None`` (a gap, never a zero).
* Dupire local vol is computed on the provider IV grid by finite differences in
  total variance. Cells with a missing neighbour, a non-positive denominator or
  a non-positive time derivative are ``None`` and are never extrapolated. The
  result is an approximation from a sparse, noisy grid.

Model: Hagan, Kumar, Lesniewski and Woodward (2002) lognormal implied-vol
approximation, with beta fixed (default 0.5) and (alpha, rho, nu) calibrated by
Levenberg-Marquardt on the implied-vol residuals.
"""

from __future__ import annotations

import math
from typing import Any, Sequence

MIN_FIT_POINTS = 4
MONEYNESS_BAND = 0.5  # |ln(K/F)| limit for the points used in a fit
MIN_OI = 10  # open-interest floor (contracts) for a strike to enter a fit when OI is supplied
MAX_FIT_RMSE = 0.02  # 2 vol points: a converged fit above this RMSE is reported as poor_fit
DEFAULT_BETA = 0.5
_ATM_EPS = 1e-12


def sabr_vol(
    forward: float,
    strike: float,
    t: float,
    alpha: float,
    beta: float,
    rho: float,
    nu: float,
) -> float | None:
    """Hagan (2002) lognormal implied volatility. None when an input is invalid."""
    if not all(math.isfinite(v) for v in (forward, strike, t, alpha, beta, rho, nu)):
        return None
    if forward <= 0 or strike <= 0 or t <= 0 or alpha <= 0 or nu <= 0:
        return None
    if not -1.0 < rho < 1.0 or not 0.0 <= beta <= 1.0:
        return None
    one_b = 1.0 - beta
    f_pow = forward**one_b
    if abs(forward - strike) <= _ATM_EPS * forward:
        corr = (
            (one_b**2 / 24.0) * alpha**2 / (f_pow**2)
            + rho * beta * nu * alpha / (4.0 * f_pow)
            + (2.0 - 3.0 * rho**2) / 24.0 * nu**2
        )
        return (alpha / f_pow) * (1.0 + corr * t)
    fk = forward * strike
    fk_pow = fk ** (one_b / 2.0)
    log_fk = math.log(forward / strike)
    z = (nu / alpha) * fk_pow * log_fk
    if abs(z) < 1e-7:
        ratio = 1.0 - 0.5 * rho * z
    else:
        root = math.sqrt(1.0 - 2.0 * rho * z + z * z)
        x_z = math.log((root + z - rho) / (1.0 - rho))
        # x(z) -> 0 only as z -> 0, where z / x(z) -> 1; a float-zero x(z) is that limit, not a division.
        ratio = 1.0 if abs(x_z) < 1e-14 else z / x_z
    denom = fk_pow * (1.0 + (one_b**2 / 24.0) * log_fk**2 + (one_b**4 / 1920.0) * log_fk**4)
    corr = (
        (one_b**2 / 24.0) * alpha**2 / (fk_pow**2)
        + rho * beta * nu * alpha / (4.0 * fk_pow)
        + (2.0 - 3.0 * rho**2) / 24.0 * nu**2
    )
    return (alpha / denom) * ratio * (1.0 + corr * t)


def _unpack(p: Sequence[float]) -> tuple[float, float, float]:
    # alpha and nu live in log space, rho in atanh space: the fit stays in bounds.
    return math.exp(p[0]), math.tanh(p[1]), math.exp(p[2])


def _residuals(
    p: Sequence[float],
    forward: float,
    t: float,
    beta: float,
    strikes: Sequence[float],
    vols: Sequence[float],
) -> list[float] | None:
    alpha, rho, nu = _unpack(p)
    out: list[float] = []
    for k, v in zip(strikes, vols):
        try:
            m = sabr_vol(forward, k, t, alpha, beta, rho, nu)
        except (ArithmeticError, ValueError):
            # An optimiser step can leave the model's domain; that step is rejected, never raised.
            return None
        if m is None:
            return None
        out.append(m - v)
    return out


def _solve3(a: list[list[float]], b: list[float]) -> list[float] | None:
    """Gaussian elimination with partial pivoting for a 3x3 system."""
    n = 3
    m = [a[i][:] + [b[i]] for i in range(n)]
    for col in range(n):
        piv = max(range(col, n), key=lambda r: abs(m[r][col]))
        if abs(m[piv][col]) < 1e-300:
            return None
        m[col], m[piv] = m[piv], m[col]
        for r in range(col + 1, n):
            f = m[r][col] / m[col][col]
            for c in range(col, n + 1):
                m[r][c] -= f * m[col][c]
    x = [0.0] * n
    for r in range(n - 1, -1, -1):
        s = m[r][n] - sum(m[r][c] * x[c] for c in range(r + 1, n))
        x[r] = s / m[r][r]
    return x


def _failed(base: dict[str, Any], status: str) -> dict[str, Any]:
    return {
        **base,
        "status": status,
        "quality": None,
        "alpha": None,
        "rho": None,
        "nu": None,
        "rmse": None,
        "max_abs_error": None,
        "residuals": [],
    }


def _finite_or_none(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def calibrate_sabr(
    forward: float,
    t: float,
    strikes: Sequence[float],
    vols: Sequence[float],
    *,
    beta: float = DEFAULT_BETA,
    max_iter: int = 200,
    open_interest: Sequence[float | None] | None = None,
    max_rmse: float = MAX_FIT_RMSE,
) -> dict[str, Any]:
    """Fit (alpha, rho, nu) with beta fixed, by Levenberg-Marquardt on IV residuals.

    ``open_interest``, when given, aligns with ``strikes``: a strike whose open
    interest is missing or below ``MIN_OI`` is excluded from the fit and listed in
    ``excluded_low_oi`` with its reason. Without it, no strike is excluded for
    liquidity.

    Returns ``status`` = ``ok`` | ``poor_fit`` | ``insufficient_points`` |
    ``fit_failed``. ``poor_fit`` means the calibration converged but its RMSE is
    above ``max_rmse`` (vol units); its parameters are reported for inspection but
    are not drawn on the SABR grid. ``quality`` is ``good`` or ``poor`` for a fit
    that ran. A failed or under-determined fit never reports parameters.
    """
    strike_list = [float(k) for k in strikes]
    vol_list = [float(v) for v in vols]
    use_oi = open_interest is not None
    oi_list = list(open_interest) if use_oi else []
    pts: list[tuple[float, float]] = []
    excluded: list[dict[str, Any]] = []
    observed = 0
    for idx, (k, v) in enumerate(zip(strike_list, vol_list)):
        if not (
            math.isfinite(k) and math.isfinite(v) and k > 0 and v > 0
            and forward > 0 and abs(math.log(k / forward)) <= MONEYNESS_BAND
        ):
            continue
        observed += 1
        if use_oi:
            oi = _finite_or_none(oi_list[idx]) if idx < len(oi_list) else None
            if oi is None:
                excluded.append({"strike": k, "open_interest": None, "reason": "open interest not reported"})
                continue
            if oi < MIN_OI:
                excluded.append(
                    {"strike": k, "open_interest": oi, "reason": f"open interest below {MIN_OI:g}"}
                )
                continue
        pts.append((k, v))
    base: dict[str, Any] = {
        "beta": beta,
        "n_points": len(pts),
        "n_observed": observed,
        "min_open_interest": MIN_OI if use_oi else None,
        "excluded_low_oi": excluded,
        "max_rmse": max_rmse,
        "quality": None,
    }
    if len(pts) < MIN_FIT_POINTS or forward <= 0 or t <= 0:
        return _failed(base, "insufficient_points")
    ks = [k for k, _ in pts]
    vs = [v for _, v in pts]
    atm = min(pts, key=lambda kv: abs(math.log(kv[0] / forward)))[1]
    alpha0 = max(atm * forward ** (1.0 - beta), 1e-4)
    p = [math.log(alpha0), math.atanh(-0.3), math.log(0.5)]
    res = _residuals(p, forward, t, beta, ks, vs)
    if res is None:
        return _failed(base, "fit_failed")

    def cost(r: list[float]) -> float:
        return sum(x * x for x in r)

    lam = 1e-3
    c = cost(res)
    converged = False
    for _ in range(max_iter):
        jac: list[list[float]] = [[0.0] * 3 for _ in ks]
        for j in range(3):
            h = 1e-6 * max(1.0, abs(p[j]))
            q = p[:]
            q[j] += h
            rq = _residuals(q, forward, t, beta, ks, vs)
            if rq is None:
                return _failed(base, "fit_failed")
            for i in range(len(ks)):
                jac[i][j] = (rq[i] - res[i]) / h
        jtj = [[sum(jac[i][a] * jac[i][b] for i in range(len(ks))) for b in range(3)] for a in range(3)]
        jtr = [sum(jac[i][a] * res[i] for i in range(len(ks))) for a in range(3)]
        improved = False
        for _ in range(20):
            damped = [
                [jtj[a][b] + (lam * (1.0 + jtj[a][a]) if a == b else 0.0) for b in range(3)]
                for a in range(3)
            ]
            step = _solve3(damped, [-g for g in jtr])
            if step is None:
                lam *= 10.0
                continue
            cand = [p[i] + step[i] for i in range(3)]
            rc = _residuals(cand, forward, t, beta, ks, vs)
            if rc is not None and cost(rc) < c:
                p, res, c = cand, rc, cost(rc)
                lam = max(lam / 10.0, 1e-12)
                improved = True
                break
            lam *= 10.0
        if not improved or math.sqrt(c / len(ks)) < 1e-10:
            converged = True
            break
    alpha, rho, nu = _unpack(p)
    rmse = math.sqrt(c / len(ks))
    if not all(math.isfinite(x) for x in (alpha, rho, nu, rmse)):
        return _failed(base, "fit_failed")
    good = rmse <= max_rmse
    return {
        **base,
        "status": "ok" if good else "poor_fit",
        "quality": "good" if good else "poor",
        "converged": converged,
        "alpha": round(alpha, 8),
        "rho": round(rho, 8),
        "nu": round(nu, 8),
        "rmse": round(rmse, 8),
        "max_abs_error": round(max(abs(r) for r in res), 8),
        "residuals": [{"strike": k, "residual": round(r, 8)} for k, r in zip(ks, res)],
    }


def sabr_grid(
    forwards: Sequence[float],
    expiry_t: Sequence[float],
    strikes: Sequence[float],
    fits: Sequence[dict[str, Any]],
) -> list[list[float | None]]:
    """SABR implied vol on the strike grid per expiry.

    None where no fit exists and outside the moneyness band the fit used: the model
    is not evaluated in the wings it was never calibrated on (no extrapolation).
    """
    out: list[list[float | None]] = []
    for f, t, fit in zip(forwards, expiry_t, fits):
        if fit.get("status") != "ok":
            out.append([None] * len(strikes))
            continue
        line: list[float | None] = []
        for k in strikes:
            if not (f > 0 and k > 0) or abs(math.log(k / f)) > MONEYNESS_BAND:
                line.append(None)
                continue
            v = sabr_vol(f, k, t, fit["alpha"], fit["beta"], fit["rho"], fit["nu"])
            line.append(round(v, 8) if v is not None and math.isfinite(v) else None)
        out.append(line)
    return out


def _interp_at(xs: Sequence[float], ys: Sequence[float | None], x: float) -> float | None:
    """Linear interpolation between two adjacent grid cells that are both present.

    A missing cell next to the bracket returns None: a neighbouring expiry with a
    hole is a gap, not something to bridge. Outside the grid range is None too.
    """
    for j in range(len(xs) - 1):
        x0, x1 = xs[j], xs[j + 1]
        if x0 <= x <= x1:
            y0, y1 = ys[j], ys[j + 1]
            if y0 is None or y1 is None:
                return None
            if x1 == x0:
                return y0
            return y0 + (y1 - y0) * (x - x0) / (x1 - x0)
    return None


def _d1_nonuniform(x: Sequence[float], y: Sequence[float | None], j: int) -> float | None:
    if j <= 0 or j >= len(x) - 1 or y[j - 1] is None or y[j] is None or y[j + 1] is None:
        return None
    h0, h1 = x[j] - x[j - 1], x[j + 1] - x[j]
    return (
        (-h1 / (h0 * (h0 + h1))) * y[j - 1]
        + ((h1 - h0) / (h0 * h1)) * y[j]
        + (h0 / (h1 * (h0 + h1))) * y[j + 1]
    )


def _d2_nonuniform(x: Sequence[float], y: Sequence[float | None], j: int) -> float | None:
    if j <= 0 or j >= len(x) - 1 or y[j - 1] is None or y[j] is None or y[j + 1] is None:
        return None
    h0, h1 = x[j] - x[j - 1], x[j + 1] - x[j]
    return 2.0 * (h1 * y[j - 1] - (h0 + h1) * y[j] + h0 * y[j + 1]) / (h0 * h1 * (h0 + h1))


def dupire_local_vol(
    spot: float,
    risk_free: float,
    dividend_yield: float,
    expiry_t: Sequence[float],
    strikes: Sequence[float],
    iv_grid: Sequence[Sequence[float | None]],
) -> list[list[float | None]]:
    """Dupire local vol (annualised, decimal) on the IV grid; None where undefined.

    Gatheral's form in log-moneyness x = ln(K / F(T)) with total variance
    w = iv^2 T. The time derivative is taken at fixed K: dw/dT|K = dw/dT|x -
    (r - q) dw/dx, where dw/dT|x is the 3-point non-uniform derivative over the
    neighbouring expiries read at the same x (expiries are unevenly spaced, so a
    plain central difference would be biased). Edge expiries, cells without both neighbours
    and cells with a non-positive denominator are None.
    """
    n_t = len(expiry_t)
    out: list[list[float | None]] = [[None] * len(strikes) for _ in range(n_t)]
    if not (math.isfinite(spot) and spot > 0) or n_t < 3 or len(strikes) < 3:
        return out
    drift = risk_free - dividend_yield
    fwd = [spot * math.exp(drift * t) for t in expiry_t]
    xs: list[list[float]] = [[math.log(k / f) for k in strikes] for f in fwd]
    ws: list[list[float | None]] = []
    for i in range(n_t):
        ws.append(
            [
                (v * v * expiry_t[i]) if (v is not None and math.isfinite(v) and v > 0) else None
                for v in iv_grid[i]
            ]
        )
    for i in range(1, n_t - 1):
        t_prev, t_next, t_here = expiry_t[i - 1], expiry_t[i + 1], expiry_t[i]
        if not (t_prev < t_here < t_next):
            continue
        # Non-uniform 3-point derivative in T at the middle expiry (the expiries are uneven).
        h0, h1 = t_here - t_prev, t_next - t_here
        for j in range(len(strikes)):
            w = ws[i][j]
            if w is None or w <= 0:
                continue
            x = xs[i][j]
            w_prev = _interp_at(xs[i - 1], ws[i - 1], x)
            w_next = _interp_at(xs[i + 1], ws[i + 1], x)
            if w_prev is None or w_next is None:
                continue
            dw_dt_x = (
                (-h1 / (h0 * (h0 + h1))) * w_prev
                + ((h1 - h0) / (h0 * h1)) * w
                + (h0 / (h1 * (h0 + h1))) * w_next
            )
            dw_dx = _d1_nonuniform(xs[i], ws[i], j)
            d2w_dx2 = _d2_nonuniform(xs[i], ws[i], j)
            if dw_dx is None or d2w_dx2 is None:
                continue
            dw_dt_k = dw_dt_x - drift * dw_dx
            denom = (
                1.0
                - (x / w) * dw_dx
                + 0.25 * (-0.25 - 1.0 / w + x * x / (w * w)) * dw_dx * dw_dx
                + 0.5 * d2w_dx2
            )
            if not (math.isfinite(denom) and denom > 1e-9) or dw_dt_k <= 0:
                continue
            local_var = dw_dt_k / denom
            if math.isfinite(local_var) and local_var > 0:
                out[i][j] = round(math.sqrt(local_var), 8)
    return out
