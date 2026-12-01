"""Implied volatility solver — Newton-Raphson with bisection fallback.

D03-2026-05-24: prior derivative pipeline relied on caller-supplied IV (or
the chain's listed IV). For per-leg OSA fairness, vol-skew aware GEX, and
generally anywhere we have a market price but no vol, we now have a
self-contained hybrid solver.

Algorithm:
1. Initial guess from Brenner-Subrahmanyam (1988):
       sigma_0 = sqrt(2*pi/T) * (price / S)
   This is the ATM-asymptotic closed-form approximation.
2. Newton-Raphson loop, max ``max_iter`` iterations:
       sigma_{n+1} = sigma_n - (BS(sigma_n) - market) / vega(sigma_n)
   Stop if |residual| < tol, or vega collapses below ``vega_floor``
   (deep ITM/OTM region — vega -> 0 makes Newton unstable).
3. Bisection fallback over [sigma_low, sigma_high] for any path Newton
   didn't converge on.

Method choice (``method=``), added for the IVOL solver selector:
    "newton"    default; Newton-Raphson, then bisection for what Newton did not solve.
    "bisection" bisection only (no Newton step); slow but never overshoots.
    "brent"     Brent-Dekker root finder on the price residual over the same bracket.

Result:
    {"iv": float, "iterations": int, "method": "newton"|"bisection"|"brent"|"intrinsic",
     "residual": float, "converged": bool}
"""

from __future__ import annotations

import math
from typing import Any, Callable

IV_METHODS: tuple[str, ...] = ("newton", "bisection", "brent")


def _bs_price_local(S: float, K: float, T: float, r: float, sigma: float,
                    q: float, is_call: bool) -> float:
    """Stand-alone BS price (no greeks dict). Avoids circular import."""
    if sigma <= 0 or T <= 0:
        return max(S - K, 0.0) if is_call else max(K - S, 0.0)
    d1 = (math.log(S / K) + (r - q + 0.5 * sigma * sigma) * T) / (sigma * math.sqrt(T))
    d2 = d1 - sigma * math.sqrt(T)
    def n_cdf(x: float) -> float:
        return 0.5 * (1 + math.erf(x / math.sqrt(2)))
    if is_call:
        return S * math.exp(-q * T) * n_cdf(d1) - K * math.exp(-r * T) * n_cdf(d2)
    return K * math.exp(-r * T) * n_cdf(-d2) - S * math.exp(-q * T) * n_cdf(-d1)


def _bs_vega_raw(S: float, K: float, T: float, r: float, sigma: float,
                 q: float) -> float:
    """Vega per 1.0 vol (NOT per 1%). Used internally by Newton."""
    if sigma <= 0 or T <= 0:
        return 0.0
    d1 = (math.log(S / K) + (r - q + 0.5 * sigma * sigma) * T) / (sigma * math.sqrt(T))
    pdf = math.exp(-0.5 * d1 * d1) / math.sqrt(2 * math.pi)
    return S * math.exp(-q * T) * pdf * math.sqrt(T)


def _brent_root(f: Callable[[float], float], a: float, b: float,
                tol: float, max_iter: int = 200) -> tuple[float, int, bool]:
    """Brent-Dekker root finder on a sign-changing bracket [a, b].

    Returns (root, iterations, converged). Converged when |f(root)| < tol, or the
    bracket collapses below ``tol`` * 1e-3 with a residual within 10x tol.
    Returns (nan, 0, False) when f(a) and f(b) share a sign (no root in bracket).
    """
    fa, fb = f(a), f(b)
    if fa * fb > 0:
        return float("nan"), 0, False
    if abs(fa) < abs(fb):
        a, b, fa, fb = b, a, fb, fa
    c, fc = a, fa
    d = b - a
    mflag = True
    for i in range(max_iter):
        if abs(fb) < tol:
            return b, i, True
        if fa != fc and fb != fc:
            # Inverse quadratic interpolation.
            s = (a * fb * fc / ((fa - fb) * (fa - fc))
                 + b * fa * fc / ((fb - fa) * (fb - fc))
                 + c * fa * fb / ((fc - fa) * (fc - fb)))
        else:
            # Secant step.
            s = b - fb * (b - a) / (fb - fa)
        lo, hi = sorted(((3 * a + b) / 4.0, b))
        bad = (not (lo < s < hi)
               or (mflag and abs(s - b) >= abs(b - c) / 2.0)
               or (not mflag and abs(s - b) >= abs(c - d) / 2.0)
               or (mflag and abs(b - c) < tol * 1e-3)
               or (not mflag and abs(c - d) < tol * 1e-3))
        if bad:
            s = (a + b) / 2.0
            mflag = True
        else:
            mflag = False
        fs = f(s)
        d, c, fc = c, b, fb
        if fa * fs < 0:
            b, fb = s, fs
        else:
            a, fa = s, fs
        if abs(fa) < abs(fb):
            a, b, fa, fb = b, a, fb, fa
        if fb == 0.0 or abs(b - a) < tol * 1e-3:
            break
    converged = abs(fb) < tol or (abs(b - a) < tol * 1e-3 and abs(fb) < tol * 10.0)
    return b, i + 1, converged


def implied_vol(
    *,
    market_price: float,
    S: float,
    K: float,
    T: float,
    r: float = 0.04,
    q: float = 0.0,
    is_call: bool = True,
    initial_guess: float | None = None,
    max_iter: int = 50,
    tol: float = 1e-6,
    vega_floor: float = 1e-9,
    sigma_low: float = 0.01,
    sigma_high: float = 5.0,
    method: str = "newton",
) -> dict[str, Any]:
    """Solve for implied vol given a market price.

    Args:
        market_price: Observed option premium (per-share).
        S: Spot price (>0).
        K: Strike (>0).
        T: Time to expiry in years (>0). T<=0 returns the intrinsic case.
        r: Risk-free rate (decimal annual).
        q: Continuous dividend yield (decimal annual).
        is_call: True for calls, False for puts.
        initial_guess: Override the Brenner-Subrahmanyam starting point.
        max_iter: Newton iterations cap.
        tol: |BS(sigma) - market| convergence threshold.
        vega_floor: Newton bails out when vega drops below this; we hand
            off to bisection instead of dividing by ~0.
        sigma_low, sigma_high: Bisection bracket.
        method: "newton" (default, Newton then bisection), "bisection" or "brent".

    Returns dict with:
        iv: solved implied vol, decimal annual.
        iterations: total iterations (Newton + bisection).
        method: "newton" if converged via Newton, "bisection" if fallback
            kicked in, "intrinsic" if price equals (or is below) intrinsic
            value (T<=0 or deep-ITM degenerate case).
        residual: |BS(iv) - market|, final absolute residual.
        converged: True if residual < tol.
    """
    if S <= 0 or K <= 0:
        raise ValueError(f"S and K must be positive; got S={S}, K={K}")
    method = str(method or "newton").strip().lower()
    if method not in IV_METHODS:
        raise ValueError(f"unknown IV method {method!r}; use one of {', '.join(IV_METHODS)}")
    intrinsic = max(S - K, 0.0) if is_call else max(K - S, 0.0)
    if T <= 0:
        return {"iv": 0.0, "iterations": 0, "method": "intrinsic",
                "residual": abs(market_price - intrinsic),
                "converged": abs(market_price - intrinsic) < tol}
    if market_price <= intrinsic + tol:
        # At-or-below intrinsic. No positive vol can replicate this; the
        # market is either mispriced, stale, or the option is so deep ITM
        # the time value is below precision. Return 0 vol and flag intrinsic.
        return {"iv": 0.0, "iterations": 0, "method": "intrinsic",
                "residual": abs(market_price - intrinsic),
                "converged": False}
    # Brenner-Subrahmanyam ATM-asymptotic initial guess.
    if initial_guess is not None and initial_guess > 0:
        sigma = float(initial_guess)
    else:
        sigma = max(math.sqrt(2 * math.pi / T) * (market_price / S), 0.05)
        sigma = min(max(sigma, sigma_low), sigma_high)
    if method == "brent":
        root, brent_iters, ok = _brent_root(
            lambda v: _bs_price_local(S, K, T, r, v, q, is_call) - market_price,
            sigma_low, sigma_high, tol,
        )
        if root != root:  # NaN: the bracket holds no root for this price
            return {"iv": float("nan"), "iterations": 0, "method": "brent",
                    "residual": float("nan"), "converged": False}
        residual = abs(_bs_price_local(S, K, T, r, root, q, is_call) - market_price)
        return {"iv": root, "iterations": brent_iters, "method": "brent",
                "residual": residual, "converged": ok}
    # ----- Newton-Raphson (skipped for method="bisection") -----
    iters = 0
    for i in range(max_iter if method == "newton" else 0):
        iters = i + 1
        price = _bs_price_local(S, K, T, r, sigma, q, is_call)
        residual = price - market_price
        if abs(residual) < tol:
            return {"iv": sigma, "iterations": iters, "method": "newton",
                    "residual": abs(residual), "converged": True}
        vega = _bs_vega_raw(S, K, T, r, sigma, q)
        if vega < vega_floor:
            break  # hand off to bisection
        step = residual / vega
        sigma_new = sigma - step
        # Divergence guard: clamp to bracket so wild Newton steps don't
        # escape to negative vol or infinity.
        if sigma_new <= sigma_low or sigma_new >= sigma_high:
            break  # hand off to bisection
        sigma = sigma_new
    # ----- Bisection fallback -----
    lo, hi = sigma_low, sigma_high
    price_lo = _bs_price_local(S, K, T, r, lo, q, is_call) - market_price
    price_hi = _bs_price_local(S, K, T, r, hi, q, is_call) - market_price
    if price_lo * price_hi > 0:
        # Same sign at both endpoints: bracket doesn't contain a root.
        # This usually means market_price is outside [intrinsic, S].
        return {"iv": sigma, "iterations": iters, "method": "bisection",
                "residual": abs(price_lo if abs(price_lo) < abs(price_hi) else price_hi),
                "converged": False}
    bisect_iters = 0
    f_mid = price_lo
    for j in range(200):
        bisect_iters = j + 1
        mid = 0.5 * (lo + hi)
        f_mid = _bs_price_local(S, K, T, r, mid, q, is_call) - market_price
        # Two exit conditions: residual under tolerance, OR bracket has
        # collapsed so tightly that any further iteration is below numeric
        # precision. In both cases we treat it as converged provided the
        # residual is within ~10x tolerance (bracket-collapse can leave a
        # tiny residual that still rounds to "good enough" for IV use).
        if abs(f_mid) < tol:
            return {"iv": mid, "iterations": iters + bisect_iters,
                    "method": "bisection",
                    "residual": abs(f_mid), "converged": True}
        if (hi - lo) < tol:
            return {"iv": mid, "iterations": iters + bisect_iters,
                    "method": "bisection",
                    "residual": abs(f_mid),
                    "converged": abs(f_mid) < tol * 10.0}
        if price_lo * f_mid < 0:
            hi = mid
            price_hi = f_mid
        else:
            lo = mid
            price_lo = f_mid
    return {"iv": 0.5 * (lo + hi), "iterations": iters + bisect_iters,
            "method": "bisection", "residual": abs(f_mid), "converged": False}
