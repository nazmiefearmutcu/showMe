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
    margin_base: float | None = None,
    margin_mean: float | None = None,
    margin_sd: float = 0.0,
) -> dict[str, Any]:
    """Seeded draws of stage-1 growth (and optionally margin) and the per-share value.

    Each year's growth draw is normal around that year's DCF growth (the same ``growth_path``
    the DCF uses, so the fade flag matches the base case), floored at -100%. The growth
    draws are taken first, so a run without margin sampling is unchanged.

    Margin sampling is on when ``margin_base`` is given. The starting FCFE implies the
    margin ``margin_base`` (a decimal share of revenue). Each draw of margin is normal
    around ``margin_mean`` (default ``margin_base``), clipped to [-1, 1], and scales the
    starting FCFE by ``margin_draw / margin_base``. The margin draws come after the growth
    draws on the same generator.
    """
    rng = np.random.default_rng(seed)
    mean = growth_path(growth_mean, years, g_terminal, fade)
    growth = np.maximum(rng.normal(mean, growth_sd, size=(samples, years)), -1.0)
    start: Any = float(fcfe0)
    margins: np.ndarray | None = None
    if margin_base is not None:
        centre = float(margin_base if margin_mean is None else margin_mean)
        margins = np.clip(rng.normal(centre, margin_sd, size=samples), -1.0, 1.0)
        start = float(fcfe0) * margins / float(margin_base)
    res = value_per_share_paths(start, growth, g_terminal=g_terminal,
                                discount_rate=discount_rate, shares=shares)
    out: dict[str, Any] = {"per_share": res["per_share"], "growth": growth}
    if margins is not None:
        out["margin"] = margins
    return out


__all__ = [
    "REVERSE_GROWTH_BOUNDS",
    "growth_path",
    "reverse_bounds",
    "simulate_per_share",
    "value_per_share_paths",
]
