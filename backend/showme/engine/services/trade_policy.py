"""Partial-equilibrium trade-policy arithmetic (small-country tariff model), with the formulas kept.

Every number here is derived from the inputs the caller supplies. Nothing is looked up or
assumed silently: elasticity has no default (it is an assumption the user must set), and
pass-through defaults to 1.0 only as the textbook full pass-through baseline, which the
result labels as an assumption.

Model (import value M0 at world price, tariff t, pass-through p, import demand elasticity e):

* import volume change      dM/M0 = -e * p * t            (clamped so M1 >= 0)
* post-tariff imports       M1 = M0 * (1 - e * p * t)
* tariff revenue            R = t * M1                    (tariff times imports at world price)
* deadweight loss           DWL = 0.5 * p * t * (M0 - M1)  (triangle: domestic price wedge p*t over the quantity lost)
* domestic price rise       dP = p * t                    (share of the tariff passed to buyers)
"""

from __future__ import annotations

from typing import Any

TARIFF_GRID_PCT = (5.0, 10.0, 20.0, 30.0, 50.0)
ELASTICITY_GRID = (0.5, 1.0, 1.5, 2.0, 3.0)

FORMULAS = [
    "Import volume change: dM/M0 = -e * p * t",
    "Post-tariff imports: M1 = M0 * (1 - e * p * t), floored at 0",
    "Tariff revenue: R = t * M1",
    "Deadweight loss: DWL = 0.5 * p * t * (M0 - M1)",
    "Domestic price rise: dP = p * t",
]


def _clean_float(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if out == out and out not in (float("inf"), float("-inf")) else None


def scenario(import_value: float, tariff_pct: float, elasticity: float, pass_through: float) -> dict[str, Any]:
    """Outcome of one tariff rate. ``tariff_pct`` is a percentage (25 means 25 percent)."""
    t = tariff_pct / 100.0
    raw_response = elasticity * pass_through * t
    m1 = max(0.0, import_value * (1.0 - raw_response))
    clamped = raw_response >= 1.0
    revenue = t * m1
    dwl = 0.5 * (pass_through * t) * (import_value - m1)
    return {
        "tariff_pct": tariff_pct,
        "imports_before_usd": round(import_value, 2),
        "imports_after_usd": round(m1, 2),
        "import_change_pct": round(-(import_value - m1) / import_value * 100.0, 4) if import_value else None,
        "domestic_price_rise_pct": round(pass_through * t * 100.0, 4),
        "tariff_revenue_usd": round(revenue, 2),
        "deadweight_loss_usd": round(dwl, 2),
        "clamped": clamped,
    }


def calculate(
    import_value: Any,
    tariff_pct: Any,
    elasticity: Any,
    pass_through: Any = None,
) -> dict[str, Any]:
    """Validate inputs and compute the tariff scenario, its removal case and the sensitivity grid.

    Returns ``{"status": "ok"|"needs_input"|"input_error", ...}``. Missing elasticity or import
    value is ``needs_input``, never a default.
    """
    m0 = _clean_float(import_value)
    t_pct = _clean_float(tariff_pct)
    e = _clean_float(elasticity)
    p_given = _clean_float(pass_through)
    missing = [
        name
        for name, val in (("import_value_usd", m0), ("tariff_pct", t_pct), ("elasticity", e))
        if val is None
    ]
    if missing:
        return {
            "status": "needs_input",
            "reason": "Set " + ", ".join(missing) + ". No default value is assumed for these inputs.",
            "missing": missing,
        }
    if m0 <= 0:
        return {"status": "input_error", "reason": "import_value_usd must be greater than zero."}
    if t_pct < 0 or t_pct > 500:
        return {"status": "input_error", "reason": "tariff_pct must be between 0 and 500."}
    if e <= 0 or e > 20:
        return {"status": "input_error", "reason": "elasticity must be greater than 0 and at most 20."}
    p_source = "user" if p_given is not None else "assumption"
    p = 1.0 if p_given is None else p_given
    if p < 0 or p > 1:
        return {"status": "input_error", "reason": "pass_through must be between 0 and 1."}

    main = scenario(m0, t_pct, e, p)
    removed = scenario(m0, 0.0, e, p)
    grid = [
        {
            "tariff_pct": tp,
            "cells": [
                {
                    "elasticity": ee,
                    "deadweight_loss_usd": scenario(m0, tp, ee, p)["deadweight_loss_usd"],
                    "tariff_revenue_usd": scenario(m0, tp, ee, p)["tariff_revenue_usd"],
                }
                for ee in ELASTICITY_GRID
            ],
        }
        for tp in TARIFF_GRID_PCT
    ]
    return {
        "status": "ok",
        "inputs": [
            {"key": "import_value_usd", "value": m0, "source": "user"},
            {"key": "tariff_pct", "value": t_pct, "source": "user"},
            {"key": "elasticity", "value": e, "source": "user"},
            {"key": "pass_through", "value": p, "source": p_source},
        ],
        "scenario": main,
        "removal": removed,
        "barrier_removal_efficiency_gain_usd": main["deadweight_loss_usd"],
        "grid": grid,
        "grid_axes": {"tariff_pct": list(TARIFF_GRID_PCT), "elasticity": list(ELASTICITY_GRID)},
        "formulas": FORMULAS,
        "notes": [
            "Small-country partial equilibrium: world prices unchanged, no retaliation, no general-equilibrium effects.",
            "Barrier removal efficiency gain is the deadweight loss avoided; the tariff revenue is a transfer "
            "from government and buyers, not a net gain.",
            "The sensitivity axes are fixed display steps, not data.",
            "Demand response is the linear first-order form M1 = M0 * (1 - e*p*t); it is an approximation for large tariffs.",
        ],
    }
