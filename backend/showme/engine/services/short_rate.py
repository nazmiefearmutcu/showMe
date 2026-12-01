"""Closed-form Vasicek and CIR zero-coupon bond prices and continuously compounded yields.

Pure functions, no I/O and no dependency beyond the standard library. Both models
describe the instantaneous short rate ``r`` under the risk-neutral measure:

* Vasicek (1977): ``dr = a (b - r) dt + sigma dW``. Rates can go negative.
* CIR (1985): ``dr = a (b - r) dt + sigma sqrt(r) dW``. Rates stay non-negative
  when the Feller condition ``2 a b >= sigma^2`` holds (reported, not enforced).

Parameters: ``a`` mean reversion speed (per year), ``b`` long-run level (decimal),
``sigma`` volatility (Vasicek: absolute per sqrt-year; CIR: per sqrt-year of
sqrt(r)), ``r0`` the current short rate (decimal) and ``tau`` the time to maturity
in years. A bad input returns ``None``; a missing value is never a zero.
"""

from __future__ import annotations

import math


def _finite(*values: float) -> bool:
    return all(isinstance(v, (int, float)) and math.isfinite(v) for v in values)


def vasicek_b(a: float, tau: float) -> float:
    """Vasicek B(tau) = (1 - exp(-a tau)) / a, with the a -> 0 limit tau."""
    if abs(a) < 1e-12:
        return tau
    return (1.0 - math.exp(-a * tau)) / a


def vasicek_zero_price(r0: float, a: float, b: float, sigma: float, tau: float) -> float | None:
    """Zero-coupon bond price P(0, tau) under Vasicek. None when inputs are invalid."""
    if not _finite(r0, a, b, sigma, tau) or a <= 0 or sigma < 0 or tau < 0:
        return None
    if tau == 0:
        return 1.0
    big_b = vasicek_b(a, tau)
    ln_a = (b - sigma * sigma / (2.0 * a * a)) * (big_b - tau) - sigma * sigma * big_b * big_b / (4.0 * a)
    return math.exp(ln_a - big_b * r0)


def cir_zero_price(r0: float, a: float, b: float, sigma: float, tau: float) -> float | None:
    """Zero-coupon bond price P(0, tau) under CIR. None when inputs are invalid."""
    if not _finite(r0, a, b, sigma, tau) or a <= 0 or sigma <= 0 or tau < 0 or r0 < 0:
        return None
    if tau == 0:
        return 1.0
    h = math.sqrt(a * a + 2.0 * sigma * sigma)
    e = math.exp(h * tau) - 1.0
    denom = (h + a) * e + 2.0 * h
    big_b = 2.0 * e / denom
    base = 2.0 * h * math.exp((a + h) * tau / 2.0) / denom
    ln_a = (2.0 * a * b / (sigma * sigma)) * math.log(base)
    return math.exp(ln_a - big_b * r0)


def yield_from_price(price: float | None, tau: float) -> float | None:
    """Continuously compounded zero yield -ln(P)/tau. None for a missing price or tau <= 0."""
    if price is None or not _finite(price, tau) or price <= 0 or tau <= 0:
        return None
    return -math.log(price) / tau


def vasicek_yield(r0: float, a: float, b: float, sigma: float, tau: float) -> float | None:
    return yield_from_price(vasicek_zero_price(r0, a, b, sigma, tau), tau)


def cir_yield(r0: float, a: float, b: float, sigma: float, tau: float) -> float | None:
    return yield_from_price(cir_zero_price(r0, a, b, sigma, tau), tau)


def feller_satisfied(a: float, b: float, sigma: float) -> bool | None:
    """True when 2ab >= sigma^2 (CIR short rate cannot reach zero). None for invalid inputs."""
    if not _finite(a, b, sigma) or sigma <= 0:
        return None
    return 2.0 * a * b >= sigma * sigma


def yield_curve(
    model: str,
    r0: float,
    a: float,
    b: float,
    sigma: float,
    maturities: list[float],
) -> list[dict[str, float | None]]:
    """Yield and price per maturity for ``model`` ("vasicek" or "cir"); None where undefined."""
    fn_price = vasicek_zero_price if model == "vasicek" else cir_zero_price
    out: list[dict[str, float | None]] = []
    for tau in maturities:
        price = fn_price(r0, a, b, sigma, tau)
        out.append({"tau": tau, "price": price, "yield": yield_from_price(price, tau)})
    return out


__all__ = [
    "vasicek_zero_price",
    "cir_zero_price",
    "vasicek_yield",
    "cir_yield",
    "yield_from_price",
    "feller_satisfied",
    "yield_curve",
]
