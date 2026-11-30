"""DCFS — DCF sensitivity grid + tornado.

Plan §26.2 bonus.
"""

from __future__ import annotations

import asyncio
from typing import Any

import numpy as np

from showme.analytical.fcfe_paths import simulate_per_share
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.equity.dcf import DCFFunction


@FunctionRegistry.register
class DCFSensitivityFunction(BaseFunction):
    DATA_MODE = "modeled"

    code = "DCFS"
    name = "DCF Sensitivity"
    asset_classes = (AssetClass.EQUITY,)
    category = "equity"
    description = "Discount-rate (cost of equity by default) × terminal-growth grid + ±20% input tornado."

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        if instrument is None:
            raise ValueError("DCFS requires instrument")
        base = DCFFunction(self.deps)
        # DCFS#3: the manifest inputs drive the run. discount_rate (alias wacc)
        # and terminal_growth are the grid centres, growth_rate (alias
        # growth_high) the stage-1 growth, grid_width the cells per axis.
        explicit_rate = _first_number(params, "discount_rate", "wacc")
        explicit_g = _first_number(params, "terminal_growth", "growth_terminal")
        growth_high = _first_number(params, "growth_rate", "growth_high")
        base_params: dict[str, Any] = {
            "years": int(params.get("years", 5)),
            "growth_high": growth_high if growth_high is not None else 0.08,
        }
        if explicit_rate is not None:
            base_params["wacc"] = explicit_rate
        if explicit_g is not None:
            base_params["growth_terminal"] = explicit_g
        for key in ("fcfe", "shares_outstanding"):
            value = params.get(key)
            if value not in (None, ""):
                base_params[key] = float(value)
        if params.get("live_valuation"):
            try:
                base_res = await asyncio.wait_for(
                    base.execute(instrument, **base_params),
                    timeout=max(2.0, min(float(params.get("valuation_timeout", 4)), 8.0)),
                )
            except Exception:
                base_res = await base.execute(instrument, **base_params)
        else:
            base_res = await base.execute(instrument, **base_params)
        base_data = base_res.data or {}
        shared = {
            # DCFS#2: the discount rate actually applied to FCFE (cost of equity by default).
            "wacc": base_data.get("discount_rate"),
            "fcfe": base_data.get("starting_fcfe"),
            "shares_outstanding": base_data.get("shares_outstanding"),
        }
        shared = {k: v for k, v in shared.items() if v is not None}
        base_fv = base_data.get("fair_value_per_share")
        # DCFS#3/#4: the grid is centred on the effective discount rate and
        # terminal growth (50 bp / 25 bp steps), grid_width cells per axis
        # (3/5/7, default 5 -> the manifest's 25 cells). An explicit
        # wacc_range / g_range from the caller still wins.
        width = _grid_width(params.get("grid_width"))
        half = width // 2
        rate_center = explicit_rate if explicit_rate is not None else _finite(base_data.get("discount_rate"))
        g_center = explicit_g if explicit_g is not None else _finite(base_data.get("g_terminal"))
        if g_center is None:
            g_center = 0.025
        wacc_range = params.get("wacc_range") or (
            [round(rate_center + (i - half) * 0.005, 6) for i in range(width)] if rate_center is not None else []
        )
        g_range = params.get("g_range") or [
            round(max(0.0, g_center + (i - half) * 0.0025), 6) for i in range(width)
        ]
        # DCFS#1: a negative base value is not a valuation, so the grid is
        # withheld rather than published as a sensitivity surface of negatives.
        grid_withheld = base_fv is not None and base_fv < 0
        grid: list[dict[str, Any]] = []
        for w in ([] if grid_withheld else wacc_range):
            for g in g_range:
                try:
                    grid_params = {
                        **base_params,
                        **shared,
                        "wacc": float(w),
                        "growth_terminal": float(g),
                    }
                    r = await base.execute(instrument, **grid_params)
                    grid.append({
                        "wacc": w, "g_terminal": g,
                        "fair_value_per_share": (r.data or {}).get("fair_value_per_share"),
                        "equity_value": (r.data or {}).get("equity_value"),
                        "bucket": f"discount rate {float(w):.1%} / g {float(g):.1%}",
                    })
                except Exception:
                    grid.append({"wacc": w, "g_terminal": g,
                                  "fair_value_per_share": None,
                                  "bucket": f"discount rate {float(w):.1%} / g {float(g):.1%}"})
        # Tornado: which input has biggest effect at ±20% perturbation
        tornado: list[dict[str, Any]] = []
        if base_fv is not None and base_fv > 0:
            # HNT-04 fix: the DCF payload publishes ``g_terminal``/``g_high``
            # (dcf.py output keys) — the old growth_terminal/growth_high
            # lookups always returned None → ``continue``, so the two most
            # sensitive DCF inputs silently never rendered a tornado bar.
            # The execute() PARAM names differ for the growth pair
            # (growth_terminal / growth_high), so each entry carries
            # (label, output_key, param_key) separately.
            label_to_keys = [
                ("discount_rate", "discount_rate", "wacc"),
                ("g_terminal", "g_terminal",    "growth_terminal"),
                ("g_high",     "g_high",        "growth_high"),
                ("years",      "years",         "years"),
                ("fcfe",       "starting_fcfe", "fcfe"),
            ]
            for label, out_key, param_key in label_to_keys:
                base_v = base_data.get(out_key) or 0
                if base_v == 0:
                    continue
                try:
                    low = await base.execute(instrument, **{**base_params, **shared, param_key: base_v * 0.8})
                    high = await base.execute(instrument, **{**base_params, **shared, param_key: base_v * 1.2})
                    lv = (low.data or {}).get("fair_value_per_share")
                    hv = (high.data or {}).get("fair_value_per_share")
                    # Skip the perturbation entirely when either endpoint failed
                    # validation (e.g. WACC * 0.8 ≤ g_terminal). Treating a
                    # missing fair-value as zero used to inflate the
                    # corresponding bar and corrupt sort order.
                    if lv is None or hv is None:
                        tornado.append({
                            "input": label,
                            "low_value":  base_v * 0.8,
                            "high_value": base_v * 1.2,
                            "low_fv": lv, "high_fv": hv,
                            "value": None,
                            "delta": None,
                            "status": "invalid_perturbation",
                            "reason": "One side of the ±20% perturbation produced no fair value (e.g. the discount rate fell below terminal growth).",
                        })
                        continue
                    tornado.append({
                        "input": label,
                        "low_value":  base_v * 0.8,
                        "high_value": base_v * 1.2,
                        "low_fv": lv, "high_fv": hv,
                        "value": abs(hv - lv),
                        "delta": hv - lv,
                    })
                except Exception:
                    continue
            tornado.sort(
                key=lambda x: (
                    0 if x.get("delta") is None else abs(x.get("delta") or 0)
                ),
                reverse=True,
            )
        # DCFS#1: the status must describe the base value. A negative or zero
        # fair value is not a live valuation, and the upstream DCF warnings
        # (negative free cash flow, missing shares) must reach the caller.
        warnings = list(base_res.warnings or [])
        if base_fv is None or base_fv == 0:
            status = "needs_input"
        elif base_fv < 0:
            status = "negative_value"
            warnings.append(
                "base_fair_value: the DCF implies a negative value per share at these inputs; "
                "no sensitivity grid or tornado is reported for it."
            )
        elif base_data.get("status", "ok") != "ok":
            status = "needs_input"
        else:
            status = "ok"
        bridge = await _net_debt_bridge(self.deps, instrument)
        # DCFS#5: echo the base assumptions the grid and tornado were computed from.
        assumptions = {
            "net_debt_millions": bridge["net_debt"],
            "net_debt_source": bridge["source"],
            "net_debt_reason": bridge["reason"],
            "wacc": base_data.get("discount_rate"),
            "discount_rate": base_data.get("discount_rate"),
            "discount_rate_data_state": base_data.get("discount_rate_data_state"),
            "erp_source": base_data.get("erp_source"),
            "wacc_reference": base_data.get("wacc"),
            "g_terminal": base_data.get("g_terminal"),
            "g_high": base_data.get("g_high"),
            "years": base_data.get("years"),
            "growth_fade": base_data.get("growth_fade"),
            "starting_fcfe": base_data.get("starting_fcfe"),
            "shares_outstanding": base_data.get("shares_outstanding"),
            "wacc_override": "wacc" in base_params,
            "fcfe_override": "fcfe" in base_params,
        }
        simulation = _simulation_band(params, base_data, base_params["growth_high"])
        return FunctionResult(
            code=self.code, instrument=instrument,
            data={
                "status": status,
                "assumptions": assumptions,
                "base_fair_value": base_fv,
                "wacc_range": wacc_range, "g_range": g_range,
                "grid_width": width,
                "grid_center": {"discount_rate": rate_center, "terminal_growth": g_center},
                "surface": grid,
                "grid": grid, "tornado": tornado,
                "simulation": simulation,
                "rows": tornado or grid,
                "methodology": "DCFS runs the DCF engine across a discount rate (cost of equity by default, or a caller override) x terminal-growth grid, then perturbs key assumptions by +/-20% for a tornado sensitivity. Heatmap cells are fair value per share.",
                "field_dictionary": {
                    "fair_value_per_share": "DCF-implied value per share at the selected discount rate and terminal-growth pair.",
                    "discount_rate": "Discount rate applied to FCFE in the grid: the cost of equity by default, or a caller override. Grid rows keep the value under the key wacc for compatibility.",
                    "wacc": "Same value as discount_rate in each grid row (kept for compatibility; not the WACC model's WACC).",
                    "g_terminal": "Terminal growth assumption in the grid.",
                    "delta": "High-case fair value minus low-case fair value for a perturbed input.",
                },
            },
            sources=base_res.sources,
            warnings=warnings,
        )


_NET_DEBT_TIMEOUT_S = 4.0


async def _net_debt_bridge(deps: Any, instrument: Instrument | None) -> dict[str, Any]:
    """Total debt less total cash from the keyless reference-data provider, in millions.

    Provider totals are in reporting currency; the football-field LBO band reads them as
    millions beside its EBITDA. A missing provider or a missing total is a gap with its
    reason, never a zero.
    """
    provider = getattr(deps, "yfinance", None)
    if provider is None or instrument is None:
        return {"net_debt": None, "source": None,
                "reason": "no balance-sheet provider is configured for this instrument"}
    try:
        from showme.engine.core.base_data_source import DataKind, DataRequest

        rd = await asyncio.wait_for(
            provider.fetch(DataRequest(kind=DataKind.REFDATA, instrument=instrument)),
            timeout=_NET_DEBT_TIMEOUT_S,
        )
        raw = (rd.extras or {}).get("raw", {}) if hasattr(rd, "extras") else {}
    except Exception as exc:  # the provider failing is a gap, not a DCFS failure
        return {"net_debt": None, "source": None,
                "reason": f"balance-sheet provider did not answer ({str(exc) or type(exc).__name__})"}
    info = raw if isinstance(raw, dict) else {}
    debt = _finite_number(info.get("totalDebt"))
    cash = _finite_number(info.get("totalCash"))
    if debt is None or cash is None:
        return {"net_debt": None, "source": "yfinance reference data",
                "reason": "the provider did not return both total debt and total cash"}
    price_ccy = str(info.get("currency") or "").strip().upper()
    book_ccy = str(info.get("financialCurrency") or "").strip().upper()
    if not price_ccy or not book_ccy:
        return {"net_debt": None, "source": "yfinance reference data",
                "reason": "the provider did not say which currency the balance sheet is in"}
    if book_ccy != price_ccy:
        # No FX conversion is made: a balance sheet in another currency would be read as the price currency.
        return {"net_debt": None, "source": "yfinance reference data",
                "reason": f"the balance sheet is in {book_ccy} and the price in {price_ccy}; "
                          f"enter net debt in {price_ccy} millions on the football tab"}
    return {"net_debt": round((debt - cash) / 1e6, 3),
            "source": f"yfinance reference data: totalDebt less totalCash, {price_ccy} millions",
            "reason": None}


def _finite_number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if value == value and abs(float(value)) != float("inf") else None


def _first_number(params: dict[str, Any], *keys: str) -> float | None:
    for key in keys:
        value = params.get(key)
        if value in (None, ""):
            continue
        try:
            number = float(value)
        except (TypeError, ValueError):
            continue
        if number == number and abs(number) != float("inf"):
            return number
    return None


def _finite(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if number == number and abs(number) != float("inf") else None


def _grid_width(value: Any) -> int:
    try:
        width = int(float(value))
    except (TypeError, ValueError):
        return 5
    return width if width in (3, 5, 7) else 5


MC_SEED_DEFAULT = 42
MC_SAMPLES_DEFAULT = 2000
MC_GROWTH_SD_DEFAULT = 0.02
MC_MARGIN_SD_DEFAULT = 0.0
MC_PERCENTILES = (5, 25, 50, 75, 95)


def _simulation_band(params: dict[str, Any], base_data: dict[str, Any], growth_high: float | None) -> dict[str, Any]:
    """Seeded percentile band of the per-share value under stage-1 growth and margin uncertainty.

    Each draw of stage-1 growth (normal around the base growth, floored at -100%) is valued
    with the same per-share path the DCF uses. When a margin is given (``margin_base``, the
    FCFE margin the starting FCFE implies, as a decimal of revenue), each draw also samples a
    margin (normal around ``mc_margin_mean``, default ``margin_base``, spread ``mc_margin_sd``,
    default 0) that scales the starting FCFE. The seed, sample size and spreads are returned,
    and each spread's source says whether the caller set it.
    """
    seed = int(_first_number(params, "mc_seed") if _first_number(params, "mc_seed") is not None else MC_SEED_DEFAULT)
    samples_raw = _first_number(params, "mc_samples")
    samples = int(samples_raw) if samples_raw is not None else MC_SAMPLES_DEFAULT
    sd_raw = _first_number(params, "mc_growth_sd")
    sd = sd_raw if sd_raw is not None else MC_GROWTH_SD_DEFAULT
    sd_source = "input" if sd_raw is not None else "default"
    # A base margin of 0 (or blank) keeps the band growth-only, as the manifest says.
    margin_base_raw = _first_number(params, "margin_base")
    margin_base = margin_base_raw if margin_base_raw is not None and margin_base_raw > 0 else None
    margin_mean_raw = _first_number(params, "mc_margin_mean")
    margin_sd_raw = _first_number(params, "mc_margin_sd")
    margin_on = margin_base is not None or margin_mean_raw is not None or margin_sd_raw is not None
    margin_mean = margin_mean_raw if margin_mean_raw is not None else margin_base
    margin_sd = margin_sd_raw if margin_sd_raw is not None else MC_MARGIN_SD_DEFAULT
    margin_sd_source = "input" if margin_sd_raw is not None else "default"
    dimensions = ["growth", "margin"] if margin_on else ["growth"]
    base = {
        "label": "Seeded Monte Carlo over stage-1 growth"
        + (" and margin" if margin_on else "")
        + "; a simulation of the assumptions, not a forecast.",
        "seed": seed,
        "samples": samples,
        "growth_mean": growth_high,
        "growth_sd": sd,
        "growth_sd_source": sd_source,
        "dimensions": dimensions,
        "margin_sampled": margin_on,
        "margin_base": margin_base if margin_on else None,
        "margin_mean": margin_mean if margin_on else None,
        "margin_sd": margin_sd if margin_on else None,
        "margin_sd_source": margin_sd_source if margin_on else None,
        "method": (
            "normal draws of stage-1 growth per year around the DCF growth path, floored at -100%"
            + (
                "; normal draws of margin (clipped to -100%..100%) scale the starting FCFE by margin / margin_base"
                if margin_on
                else ""
            )
            + ", valued with the DCF per-share path"
        ),
    }
    fcfe0 = _finite(base_data.get("starting_fcfe"))
    shares = _finite(base_data.get("shares_outstanding"))
    rate = _finite(base_data.get("discount_rate"))
    g_term = _finite(base_data.get("g_terminal"))
    years = int(base_data.get("years") or 0)
    if fcfe0 is None or fcfe0 <= 0:
        return {**base, "status": "not_applicable", "reason": "The starting FCFE is not positive, so a per-share band is not defined.", "percentiles": None, "samples_per_share": None}
    if shares is None or shares <= 0 or rate is None or g_term is None or growth_high is None or years < 1:
        return {**base, "status": "needs_input", "reason": "The share count, discount rate or growth inputs are missing from the DCF base case.", "percentiles": None, "samples_per_share": None}
    if rate <= g_term:
        return {**base, "status": "not_applicable", "reason": "The discount rate does not exceed terminal growth, so the terminal value is undefined.", "percentiles": None, "samples_per_share": None}
    if margin_on and margin_base is None:
        return {**base, "status": "needs_input", "reason": "The margin band needs margin_base: the FCFE margin (a decimal share of revenue) that the starting FCFE implies. Enter it to sample margin.", "percentiles": None, "samples_per_share": None}
    if margin_base_raw is not None and margin_base_raw < 0:
        return {**base, "status": "input_error", "reason": "margin_base must be a decimal share of revenue, 0 or greater; 0 keeps the band growth-only.", "percentiles": None, "samples_per_share": None}
    if margin_on and margin_base is not None and margin_base > 1:
        return {**base, "status": "input_error", "reason": "margin_base must be a decimal share of revenue no greater than 1.", "percentiles": None, "samples_per_share": None}
    if margin_on and margin_base is not None and margin_sd > margin_base:
        # The starting FCFE is scaled by margin / margin_base, so a spread above the base
        # margin makes the scale swing through zero and beyond; the band would not be meaningful.
        return {**base, "status": "input_error", "reason": "The margin spread must not exceed the base margin; a spread above it swings the scaled FCFE through zero. Lower mc_margin_sd or raise margin_base.", "percentiles": None, "samples_per_share": None}
    if not (1 <= samples <= 20000) or sd < 0 or sd > 1:
        return {**base, "status": "input_error", "reason": "mc_samples must be 1 to 20000 and mc_growth_sd 0 to 1.", "percentiles": None, "samples_per_share": None}
    if margin_on and (margin_mean is None or not (-1 <= margin_mean <= 1) or not (0 <= margin_sd <= 1)):
        return {**base, "status": "input_error", "reason": "mc_margin_mean must be -1 to 1 and mc_margin_sd 0 to 1.", "percentiles": None, "samples_per_share": None}
    draws = simulate_per_share(
        fcfe0=fcfe0, years=years, growth_mean=float(growth_high), growth_sd=float(sd),
        g_terminal=g_term, discount_rate=rate, shares=shares, seed=seed, samples=samples,
        fade=bool(base_data.get("growth_fade")),
        margin_base=float(margin_base) if margin_on else None,
        margin_mean=float(margin_mean) if margin_on else None,
        margin_sd=float(margin_sd),
    )["per_share"]
    values = [float(v) for v in draws]
    arr = np.asarray(values, dtype=float)
    qs = np.percentile(arr, list(MC_PERCENTILES))
    percentiles = {f"p{q}": float(v) for q, v in zip(MC_PERCENTILES, qs)}
    return {
        **base,
        "status": "ok",
        "reason": None,
        "percentiles": percentiles,
        "probability_value_positive": float((arr > 0).mean()),
        "samples_per_share": [round(v, 4) for v in values],
    }
