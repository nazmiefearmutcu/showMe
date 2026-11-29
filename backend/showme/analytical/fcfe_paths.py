"""Per-share FCFE valuation paths shared by the DCF engine, its reverse solver
and the seeded Monte Carlo.

One function turns a starting free cash flow to equity and a growth path into
a value per share: explicit cash flows discounted at the cost of equity plus a
Gordon terminal value. ``showme.engine.functions.equity.dcf`` calls it for the
forward DCF and the reverse-DCF bounds; the M&A Monte Carlo and the DCFS band
call it once per simulated draw (vectorised over draws). Because every caller
goes through the same arithmetic, a deterministic run agrees with the DCF.

Pure numpy: no fetching, no defaults. Callers validate their own inputs.
"""

from __future__ import annotations

from typing import Any

import numpy as np

# Stage-1 growth bounds for the reverse solver. Outside them the market price
# cannot be explained by the model, so callers report that instead of clamping.
REVERSE_GROWTH_BOUNDS: tuple[float, float] = (-0.20, 0.60)


def growth_path(g_high: float, years: int, g_terminal: float, fade: bool) -> np.ndarray:
    """Per-year stage-1 growth. Without fade every year grows at ``g_high``.

    With fade, year ``t`` grows at ``g_high + (g_terminal - g_high) * t / years``,
    so the last projected year already grows at the terminal rate.
    """
    t = np.arange(1, years + 1, dtype=float)
    if fade:
        return g_high + (g_terminal - g_high) * (t / years)
    return np.full(years, float(g_high))


def value_per_share_paths(
    fcfe0: Any,
    growth: Any,
    *,
    g_terminal: float,
    discount_rate: float,
    shares: Any,
) -> dict[str, np.ndarray]:
    """Value per share for one or many growth paths.

    ``growth`` has shape ``(years,)`` for one path or ``(draws, years)`` for many.
    ``fcfe0`` is a scalar or a ``(draws,)`` array. ``shares`` is a scalar or
    ``(draws,)``. Returns arrays (0-d for one path) under ``per_share``,
    ``equity_value``, ``pv_explicit``, ``pv_terminal`` and ``terminal_value_share``.
    """
    g = np.asarray(growth, dtype=float)
    years = g.shape[-1]
    if years < 1:
        raise ValueError("at least one projection year is required")
    base = np.asarray(fcfe0, dtype=float)[..., None]
    cf = base * np.cumprod(1.0 + g, axis=-1)
    t = np.arange(1, years + 1, dtype=float)
    disc = (1.0 + discount_rate) ** t
    pv_explicit = (cf / disc).sum(axis=-1)
    last = cf[..., -1]
    pv_terminal = (last * (1.0 + g_terminal)) / (discount_rate - g_terminal) / disc[-1]
    equity = pv_explicit + pv_terminal
    with np.errstate(divide="ignore", invalid="ignore"):
        share = np.where(equity != 0, pv_terminal / equity, np.nan)
        per_share = equity / np.asarray(shares, dtype=float)
    return {
        "per_share": per_share,
        "equity_value": equity,
        "pv_explicit": pv_explicit,
        "pv_terminal": pv_terminal,
        "terminal_value_share": share,
    }


def reverse_bounds(
    *,
    fcfe: float,
    years: int,
    g_terminal: float,
    discount_rate: float,
    shares: float,
    fade: bool = False,
) -> dict[str, float]:
    """Value per share at the two reverse-solver growth bounds (the DCF path)."""
    low_g, high_g = REVERSE_GROWTH_BOUNDS
    out = {}
    for label, g in (("low", low_g), ("high", high_g)):
        path = growth_path(g, years, g_terminal, fade)
        res = value_per_share_paths(fcfe, path, g_terminal=g_terminal,
                                    discount_rate=discount_rate, shares=shares)
        out[f"{label}_growth"] = g
        out[f"{label}_value"] = float(res["per_share"])
    return out


def simulate_per_share(
    *,
    fcfe0: float,
    years: int,
    growth_mean: float,
    growth_sd: float,
    g_terminal: float,
    discount_rate: float,
    shares: float,
    seed: int,
    samples: int,
    fade: bool = False,
) -> dict[str, Any]:
    """Seeded draws of stage-1 growth and the per-share value.

    Each year's draw is normal around that year's DCF growth (the same ``growth_path``
    the DCF uses, so the fade flag matches the base case), floored at -100%.
    """
    rng = np.random.default_rng(seed)
    mean = growth_path(growth_mean, years, g_terminal, fade)
    growth = np.maximum(rng.normal(mean, growth_sd, size=(samples, years)), -1.0)
    res = value_per_share_paths(fcfe0, growth, g_terminal=g_terminal,
                                discount_rate=discount_rate, shares=shares)
    return {"per_share": res["per_share"], "growth": growth}


__all__ = [
    "REVERSE_GROWTH_BOUNDS",
    "growth_path",
    "reverse_bounds",
    "simulate_per_share",
    "value_per_share_paths",
]
