"""Pure option-pricing and implied-volatility math used by OVME.

Models: Black-76 (options on forwards and futures), Bachelier (normal
volatility), Cox-Ross-Rubinstein binomial tree (American or European) with an
early-exercise boundary, and a bounded implied-volatility solver (Newton with
a bisection fallback).

Conventions match the OVME output: vega and rho are per one volatility point
and one rate point (divided by 100), theta is per calendar day (divided by
365). Invalid inputs never raise: they return a result whose prices are NaN and
whose ``error`` field says why, so the caller can show a structured state.
"""

from __future__ import annotations

import math
from typing import Any, Callable

NAN = float("nan")
_SQRT2 = math.sqrt(2.0)
_SQRT2PI = math.sqrt(2.0 * math.pi)


def n_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / _SQRT2))


def n_pdf(x: float) -> float:
    return math.exp(-0.5 * x * x) / _SQRT2PI


def _nan(error: str) -> dict[str, Any]:
    return {
        "price": NAN, "delta": NAN, "gamma": NAN, "theta": NAN,
        "vega": NAN, "rho": NAN, "d1": NAN, "d2": NAN, "error": error,
    }


def _intrinsic(x: float, k: float, is_call: bool) -> float:
    return max(x - k, 0.0) if is_call else max(k - x, 0.0)


def _expired_result(F: float, K: float, df: float, is_call: bool) -> dict[str, Any]:
    intrinsic = _intrinsic(F, K, is_call)
    if is_call:
        delta = df if F > K else 0.0
    else:
        delta = -df if F < K else 0.0
    return {"price": df * intrinsic, "delta": delta, "gamma": 0.0, "theta": 0.0,
            "vega": 0.0, "rho": 0.0, "d1": NAN, "d2": NAN, "error": None}


def black76(F: float, K: float, T: float, r: float, sigma: float, is_call: bool) -> dict[str, Any]:
    """Black-76 price and Greeks with the forward F held fixed for theta.

    ``r`` is the discount rate. Delta is with respect to the forward.
    """
    if F <= 0 or K <= 0:
        return _nan(f"invalid_inputs: forward and strike must be > 0 (got F={F}, K={K})")
    df = math.exp(-r * T) if T > 0 else 1.0
    if T <= 0 or sigma <= 0:
        return _expired_result(F, K, df, is_call)
    sd = sigma * math.sqrt(T)
    d1 = (math.log(F / K) + 0.5 * sd * sd) / sd
    d2 = d1 - sd
    call_price = df * (F * n_cdf(d1) - K * n_cdf(d2))
    price = call_price if is_call else call_price - df * (F - K)
    delta = df * n_cdf(d1) if is_call else -df * n_cdf(-d1)
    gamma = df * n_pdf(d1) / (F * sd)
    vega = df * F * n_pdf(d1) * math.sqrt(T) / 100.0
    # dC/dT with F fixed: -r*C + df*F*n(d1)*sigma/(2*sqrt(T)); the put follows by parity.
    call_dt = -r * call_price + df * F * n_pdf(d1) * sigma / (2.0 * math.sqrt(T))
    dt = call_dt if is_call else call_dt + r * df * (F - K)
    return {"price": price, "delta": delta, "gamma": gamma, "theta": -dt / 365.0,
            "vega": vega, "rho": -T * price / 100.0, "d1": d1, "d2": d2, "error": None}


def bachelier(F: float, K: float, T: float, r: float, sigma_n: float, is_call: bool) -> dict[str, Any]:
    """Bachelier (normal model). ``sigma_n`` is an absolute volatility in price units."""
    df = math.exp(-r * T) if T > 0 else 1.0
    if T <= 0 or sigma_n <= 0:
        return _expired_result(F, K, df, is_call)
    sd = sigma_n * math.sqrt(T)
    d = (F - K) / sd
    call_price = df * ((F - K) * n_cdf(d) + sd * n_pdf(d))
    price = call_price if is_call else call_price - df * (F - K)
    delta = df * n_cdf(d) if is_call else -df * n_cdf(-d)
    gamma = df * n_pdf(d) / sd
    vega = df * math.sqrt(T) * n_pdf(d) / 100.0
    call_dt = -r * call_price + df * n_pdf(d) * sigma_n / (2.0 * math.sqrt(T))
    dt = call_dt if is_call else call_dt + r * df * (F - K)
    return {"price": price, "delta": delta, "gamma": gamma, "theta": -dt / 365.0,
            "vega": vega, "rho": -T * price / 100.0, "d1": d, "d2": d - sd, "error": None}


def _tree_value(S: float, K: float, T: float, r: float, sigma: float, q: float,
                is_call: bool, steps: int, american: bool, keep_layers: bool) -> dict[str, Any]:
    dt = T / steps
    up = math.exp(sigma * math.sqrt(dt))
    growth = math.exp((r - q) * dt)
    p = (growth - 1.0 / up) / (up - 1.0 / up)
    if not 0.0 <= p <= 1.0:
        return {"error": "risk-neutral probability outside [0, 1]; the tree is too coarse for this volatility and rate"}
    disc = math.exp(-r * dt)
    sig_dt = sigma * math.sqrt(dt)
    values = [_intrinsic(S * math.exp(sig_dt * (2 * j - steps)), K, is_call) for j in range(steps + 1)]
    layers: dict[int, list[float]] = {}
    boundary_by_step: dict[int, float | None] = {}
    for i in range(steps - 1, -1, -1):
        new_values: list[float] = []
        exercised: list[float] = []
        for j in range(i + 1):
            cont = disc * (p * values[j + 1] + (1.0 - p) * values[j])
            if american:
                s = S * math.exp(sig_dt * (2 * j - i))
                ex = _intrinsic(s, K, is_call)
                if ex > cont and ex > 0.0:
                    new_values.append(ex)
                    exercised.append(s)
                else:
                    new_values.append(cont)
            else:
                new_values.append(cont)
        values = new_values
        if keep_layers and i <= 2:
            layers[i] = list(values)
        if american and i >= 1:
            if exercised:
                # Put: the exercise region lies below the boundary (take the largest
                # exercised spot). Call: it lies above (take the smallest).
                boundary_by_step[i] = min(exercised) if is_call else max(exercised)
            else:
                boundary_by_step[i] = None
    return {"price": values[0], "layers": layers, "dt": dt, "up": up,
            "boundary_by_step": boundary_by_step, "p": p, "error": None}


def binomial_price(S: float, K: float, T: float, r: float, sigma: float, q: float,
                   is_call: bool, steps: int = 200, american: bool = True) -> float:
    """Tree price only (no Greeks, no boundary). NaN when the inputs are invalid."""
    if S <= 0 or K <= 0 or sigma <= 0 or T <= 0 or steps < 1:
        return NAN
    out = _tree_value(S, K, T, r, sigma, q, is_call, steps, american, keep_layers=False)
    return NAN if out.get("error") else float(out["price"])


def crr_binomial(S: float, K: float, T: float, r: float, sigma: float, q: float,
                 is_call: bool, steps: int = 200, american: bool = True) -> dict[str, Any]:
    """Cox-Ross-Rubinstein tree price, tree Greeks and the early-exercise boundary.

    The boundary lists, per time step, the spot at which immediate exercise was
    optimal (the largest such spot for a put, the smallest for a call with a
    dividend yield). Delta and gamma come from the first two layers of the tree,
    theta from the middle node of layer two, and vega and rho from central
    finite differences on the tree.
    """
    if S <= 0 or K <= 0:
        return _nan(f"invalid_inputs: S and K must be > 0 (got S={S}, K={K})")
    if T <= 0 or sigma <= 0:
        intrinsic = _intrinsic(S, K, is_call)
        if is_call:
            delta = 1.0 if S > K else 0.0
        else:
            delta = -1.0 if S < K else 0.0
        return {"price": intrinsic, "delta": delta, "gamma": 0.0, "theta": 0.0,
                "vega": 0.0, "rho": 0.0, "d1": NAN, "d2": NAN, "boundary": [], "steps": 0, "error": None}
    if steps < 2:
        return _nan("invalid_inputs: the binomial tree needs at least 2 steps")
    out = _tree_value(S, K, T, r, sigma, q, is_call, steps, american, keep_layers=True)
    if out.get("error"):
        return _nan(out["error"])
    dt, up = out["dt"], out["up"]
    v1 = out["layers"][1]
    v2 = out["layers"][2]
    s_u, s_d = S * up, S / up
    delta = (v1[1] - v1[0]) / (s_u - s_d)
    s_uu, s_dd = S * up * up, S / (up * up)
    du = (v2[2] - v2[1]) / (s_uu - S)
    dd = (v2[1] - v2[0]) / (S - s_dd)
    gamma = (du - dd) / (0.5 * (s_uu - s_dd))
    theta = (v2[1] - out["price"]) / (2.0 * dt) / 365.0
    h = 1e-4
    vol_up = float(_tree_value(S, K, T, r, sigma + h, q, is_call, steps, american, False)["price"])
    vol_dn = float(_tree_value(S, K, T, r, sigma - h, q, is_call, steps, american, False)["price"])
    rate_up = float(_tree_value(S, K, T, r + h, sigma, q, is_call, steps, american, False)["price"])
    rate_dn = float(_tree_value(S, K, T, r - h, sigma, q, is_call, steps, american, False)["price"])
    vega = (vol_up - vol_dn) / (2 * h) / 100.0
    rho = (rate_up - rate_dn) / (2 * h) / 100.0
    boundary = [{"time_to_expiry": T - i * dt, "spot": out["boundary_by_step"][i]}
                for i in sorted(out["boundary_by_step"])]
    boundary.sort(key=lambda row: row["time_to_expiry"])
    return {"price": float(out["price"]), "delta": delta, "gamma": gamma, "theta": theta,
            "vega": vega, "rho": rho, "d1": NAN, "d2": NAN, "boundary": boundary,
            "steps": steps, "error": None}


def implied_vol(
    target: float,
    price_fn: Callable[[float], float],
    *,
    lower_bound: float,
    upper_bound: float | None,
    vega_fn: Callable[[float], float] | None = None,
    guess: float = 0.3,
    lo: float = 1e-6,
    hi: float = 5.0,
    tol: float = 1e-10,
    max_newton: int = 50,
    max_bisect: int = 200,
) -> dict[str, Any]:
    """Solve ``price_fn(sigma) == target`` for sigma.

    Newton iteration from ``guess`` when ``vega_fn`` is given, falling back to
    bisection on ``[lo, hi]`` when Newton leaves the bracket or stalls. The
    result always reports convergence, the method, the iteration count and the
    no-arbitrage bounds, so a price outside them is an explicit no-solution.
    """
    out: dict[str, Any] = {
        "vol": None, "converged": False, "iterations": 0, "method": None,
        "lower_bound": lower_bound, "upper_bound": upper_bound, "reason": None,
        "residual": None,
    }
    if not math.isfinite(target) or target <= 0:
        out["reason"] = "market price must be a positive number"
        return out
    if target < lower_bound - 1e-12:
        out["reason"] = "market price is below the no-arbitrage lower bound (discounted intrinsic); no volatility fits"
        return out
    if upper_bound is not None and target > upper_bound + 1e-12:
        out["reason"] = "market price is above the no-arbitrage upper bound; no volatility fits"
        return out
    if abs(target - lower_bound) <= 1e-12:
        out["reason"] = "market price equals intrinsic value; the implied volatility is zero"
        return out
    f_lo = price_fn(lo) - target
    # A tree is undefined below the volatility where its probability leaves [0, 1]
    # (NaN price). Move the lower bracket up until the pricer is defined there.
    for _ in range(60):
        if math.isfinite(f_lo) or lo * 2 >= hi:
            break
        lo *= 2.0
        f_lo = price_fn(lo) - target
    f_hi = price_fn(hi) - target
    if not (math.isfinite(f_lo) and math.isfinite(f_hi)) or f_lo * f_hi > 0:
        out["reason"] = f"no volatility in [{lo:g}, {hi:g}] reproduces the market price"
        return out

    iterations = 0
    sigma = min(max(guess, lo * 2), hi / 2)
    if vega_fn is not None:
        for step in range(1, max_newton + 1):
            iterations = step
            f = price_fn(sigma) - target
            if abs(f) < tol:
                out.update(vol=sigma, converged=True, method="newton", iterations=iterations, residual=f)
                return out
            v = vega_fn(sigma)
            if not math.isfinite(v) or v <= 1e-12:
                break
            nxt = sigma - f / v
            if not lo < nxt < hi:
                break
            sigma = nxt

    a, b = lo, hi
    fa = f_lo
    mid = 0.5 * (a + b)
    fm = fa
    for _ in range(max_bisect):
        iterations += 1
        mid = 0.5 * (a + b)
        fm = price_fn(mid) - target
        if abs(fm) < tol or (b - a) < tol:
            out.update(vol=mid, converged=True, method="bisection", iterations=iterations, residual=fm)
            return out
        if fa * fm < 0:
            b = mid
        else:
            a = mid
            fa = fm
    out.update(iterations=iterations, method="bisection", residual=fm)
    out["reason"] = "the solver did not converge within the iteration limit"
    return out
