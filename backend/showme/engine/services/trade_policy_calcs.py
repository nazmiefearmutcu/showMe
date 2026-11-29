"""Trade-policy calculators beyond the tariff model: trade openness, Viner, quota, subsidy and NTB.

Pure arithmetic over user-set inputs. Nothing is fetched and no economic constant is assumed:
a missing input is ``needs_input`` and an out-of-range input is ``input_error``. Every result
carries its formulas and tags each input as ``user`` or ``assumption``. Outputs are null when the
inputs cannot support them, never zero.

Formulas (V = value in USD at world price, p = pass-through, e = elasticity):

* trade openness            T/Y * 100                       (trade and GDP both user-set)
* Viner (one partner)       switch iff r <= 1 + t, where r = member cost / non-member cost
                            resource change  = V_B * (r - 1)        (positive = loss, diversion)
                            tariff revenue   = -t * V_B             (when switching)
                            creation gain    = 0.5 * V_c * d        (d = domestic cost premium)
* quota equivalent          dP = s / e, tariff equivalent = dP / p, quota rent = dP * M1
* production subsidy        V1 = V0 * (1 + e_s * s), fiscal cost = s * V1, DWL = 0.5 * s^2 * e_s * V0
"""

from __future__ import annotations

from typing import Any

from showme.engine.services import trade_policy as tp


def _num(value: Any) -> float | None:
    """Finite float or None. Booleans and non-numbers are not values."""
    if isinstance(value, bool) or value is None:
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if out == out and out not in (float("inf"), float("-inf")) else None


def _needs(missing: list[str]) -> dict[str, Any]:
    return {
        "status": "needs_input",
        "reason": "Set " + ", ".join(missing) + ". No default value is assumed for these inputs.",
        "missing": missing,
    }


def _bad(reason: str) -> dict[str, Any]:
    return {"status": "input_error", "reason": reason}


def _check(values: dict[str, Any], required: tuple[str, ...]) -> tuple[dict[str, float | None], dict[str, Any] | None]:
    parsed = {k: _num(v) for k, v in values.items()}
    missing = [k for k in required if parsed.get(k) is None]
    return parsed, (_needs(missing) if missing else None)


def trade_openness(trade_usd: Any, gdp_usd: Any) -> dict[str, Any]:
    vals, problem = _check({"trade_usd": trade_usd, "gdp_usd": gdp_usd}, ("trade_usd", "gdp_usd"))
    if problem:
        return problem
    trade, gdp = vals["trade_usd"], vals["gdp_usd"]
    if trade is None or gdp is None or trade < 0 or gdp <= 0:
        return _bad("trade_usd must be zero or more and gdp_usd greater than zero.")
    return {
        "status": "ok",
        "trade_to_gdp_pct": round(trade / gdp * 100.0, 4),
        "inputs": [
            {"key": "trade_usd", "value": trade, "source": "user"},
            {"key": "gdp_usd", "value": gdp, "source": "user"},
        ],
        "formulas": ["Trade openness: trade-to-GDP = T / Y * 100"],
        "notes": [
            "Enter trade and GDP for the same year and currency. Values are not fetched; the World Bank "
            "series NE.TRD.GNFS.ZS is the published equivalent and is not used here.",
        ],
    }


def viner(
    nonmember_imports_usd: Any,
    cost_ratio: Any,
    tariff_pct: Any,
    creation_volume_usd: Any,
    domestic_premium_pct: Any,
) -> dict[str, Any]:
    """One-partner Viner creation and diversion. ``cost_ratio`` is member world price / non-member world price."""
    vals, problem = _check(
        {"nonmember_imports_usd": nonmember_imports_usd, "cost_ratio": cost_ratio, "tariff_pct": tariff_pct},
        ("nonmember_imports_usd", "cost_ratio", "tariff_pct"),
    )
    if problem:
        return problem
    v_b, r, t_pct = vals["nonmember_imports_usd"], vals["cost_ratio"], vals["tariff_pct"]
    if v_b is None or r is None or t_pct is None:
        return _bad("Inputs must be numbers.")
    if v_b < 0:
        return _bad("nonmember_imports_usd must be zero or more.")
    if r <= 0 or r > 20:
        return _bad("cost_ratio must be greater than 0 and at most 20.")
    if t_pct < 0 or t_pct > 500:
        return _bad("tariff_pct must be between 0 and 500.")
    v_c = _num(creation_volume_usd)
    premium = _num(domestic_premium_pct)
    if v_c is not None and v_c < 0:
        return _bad("creation_volume_usd must be zero or more.")
    if premium is not None and (premium < 0 or premium > 500):
        return _bad("domestic_premium_pct must be between 0 and 500.")
    t = t_pct / 100.0
    switch = r <= 1.0 + t
    resource_change = v_b * (r - 1.0) if switch else 0.0
    revenue_change = -t * v_b if switch else 0.0
    gap_notes: list[str] = []
    if not switch:
        # No imports move to the member, so no trade is created: a real zero, not a missing value.
        creation = 0.0
    elif v_c is None or premium is None:
        creation = None
        if v_c is None:
            gap_notes.append("Trade creation volume not given: trade creation gain is null, not zero.")
        if premium is None:
            gap_notes.append("Domestic cost premium not given: trade creation gain is null, not zero.")
    else:
        creation = 0.5 * v_c * (premium / 100.0)
    return {
        "status": "ok",
        "switch_to_member": switch,
        "switch_rule": "Imports move to the member when cost_ratio <= 1 + tariff.",
        "diversion_cost_usd": round(resource_change, 2) if r > 1.0 and switch else 0.0,
        "resource_saving_usd": round(-resource_change, 2) if r < 1.0 and switch else 0.0,
        "resource_change_usd": round(resource_change, 2),
        "tariff_revenue_change_usd": round(revenue_change, 2),
        "trade_creation_gain_usd": round(creation, 2) if creation is not None else None,
        "net_welfare_usd": (
            round(creation - resource_change, 2) if creation is not None else None
        ),
        "inputs": [
            {"key": "nonmember_imports_usd", "value": v_b, "source": "user"},
            {"key": "cost_ratio", "value": r, "source": "user"},
            {"key": "tariff_pct", "value": t_pct, "source": "user"},
            {"key": "creation_volume_usd", "value": v_c, "source": "user" if v_c is not None else "missing"},
            {"key": "domestic_premium_pct", "value": premium, "source": "user" if premium is not None else "missing"},
        ],
        "formulas": [
            "Switch: r <= 1 + t",
            "Resource change (diversion if r > 1): V_B * (r - 1), when switching",
            "Tariff revenue change: -t * V_B, when switching",
            "Trade creation gain: 0.5 * V_c * d",
        ],
        "notes": [
            "Partial equilibrium on one partner pair. Diversion is the resource loss from buying the "
            "costlier member's goods, measured at world prices.",
            *gap_notes,
        ],
    }


def quota(import_value_usd: Any, elasticity: Any, cut_pct: Any, pass_through: Any = None) -> dict[str, Any]:
    vals, problem = _check(
        {"import_value_usd": import_value_usd, "elasticity": elasticity, "cut_pct": cut_pct},
        ("import_value_usd", "elasticity", "cut_pct"),
    )
    if problem:
        return problem
    m0, e, s_pct = vals["import_value_usd"], vals["elasticity"], vals["cut_pct"]
    if m0 is None or e is None or s_pct is None:
        return _bad("Inputs must be numbers.")
    if m0 <= 0:
        return _bad("import_value_usd must be greater than zero.")
    if e <= 0 or e > 20:
        return _bad("elasticity must be greater than 0 and at most 20.")
    if s_pct <= 0 or s_pct >= 100:
        return _bad("cut_pct must be greater than 0 and below 100.")
    p_given = _num(pass_through)
    if p_given is not None and (p_given <= 0 or p_given > 1):
        return _bad("pass_through must be above 0 and at most 1.")
    p = 1.0 if p_given is None else p_given
    s = s_pct / 100.0
    m1 = m0 * (1.0 - s)
    dp = s / e  # price rise, as a share of world price, that cuts imports by s under linear demand
    return {
        "status": "ok",
        "imports_after_usd": round(m1, 2),
        "price_rise_pct": round(dp * 100.0, 4),
        "tariff_equivalent_pct": round(dp / p * 100.0, 4),
        "quota_rent_usd": round(dp * m1, 2),
        "inputs": [
            {"key": "import_value_usd", "value": m0, "source": "user"},
            {"key": "elasticity", "value": e, "source": "user"},
            {"key": "cut_pct", "value": s_pct, "source": "user"},
            {"key": "pass_through", "value": p, "source": "user" if p_given is not None else "assumption"},
        ],
        "formulas": [
            "Imports after quota: M1 = M0 * (1 - s)",
            "Price rise: dP = s / e",
            "Tariff equivalent: dP / p",
            "Quota rent (to licence holders or exporters): dP * M1",
        ],
        "notes": [
            "Quota rent is a transfer; whether it accrues to the importing country depends on how licences "
            "are allocated. The tariff equivalent holds only under linear demand.",
        ],
    }


def subsidy(output_value_usd: Any, supply_elasticity: Any, subsidy_pct: Any) -> dict[str, Any]:
    vals, problem = _check(
        {"output_value_usd": output_value_usd, "supply_elasticity": supply_elasticity, "subsidy_pct": subsidy_pct},
        ("output_value_usd", "supply_elasticity", "subsidy_pct"),
    )
    if problem:
        return problem
    v0, es, s_pct = vals["output_value_usd"], vals["supply_elasticity"], vals["subsidy_pct"]
    if v0 is None or es is None or s_pct is None:
        return _bad("Inputs must be numbers.")
    if v0 <= 0:
        return _bad("output_value_usd must be greater than zero.")
    if es <= 0 or es > 20:
        return _bad("supply_elasticity must be greater than 0 and at most 20.")
    if s_pct < 0 or s_pct > 100:
        return _bad("subsidy_pct must be between 0 and 100.")
    s = s_pct / 100.0
    v1 = v0 * (1.0 + es * s)
    return {
        "status": "ok",
        "output_after_usd": round(v1, 2),
        "output_change_usd": round(v1 - v0, 2),
        "fiscal_cost_usd": round(s * v1, 2),
        "deadweight_loss_usd": round(0.5 * s * s * es * v0, 2),
        "inputs": [
            {"key": "output_value_usd", "value": v0, "source": "user"},
            {"key": "supply_elasticity", "value": es, "source": "user"},
            {"key": "subsidy_pct", "value": s_pct, "source": "user"},
        ],
        "formulas": [
            "Output after subsidy: V1 = V0 * (1 + e_s * s)",
            "Fiscal cost: s * V1",
            "Deadweight loss: 0.5 * s^2 * e_s * V0",
        ],
        "notes": [
            "Linear supply response, world prices fixed. The deadweight loss is the output the subsidy "
            "induces beyond the efficient level.",
        ],
    }


def ntb(import_value_usd: Any, elasticity: Any, ave_pct: Any, pass_through: Any = None) -> dict[str, Any]:
    """Non-tariff barrier: the user's ad valorem equivalent, run through the same tariff arithmetic."""
    vals, problem = _check(
        {"import_value_usd": import_value_usd, "elasticity": elasticity, "ave_pct": ave_pct},
        ("import_value_usd", "elasticity", "ave_pct"),
    )
    if problem:
        return problem
    m0, e, ave = vals["import_value_usd"], vals["elasticity"], vals["ave_pct"]
    if m0 is None or e is None or ave is None:
        return _bad("Inputs must be numbers.")
    if m0 <= 0 or e <= 0 or e > 20 or ave < 0 or ave > 500:
        return _bad("import_value_usd > 0, elasticity in (0, 20], ave_pct in [0, 500] are required.")
    p_given = _num(pass_through)
    if p_given is not None and (p_given < 0 or p_given > 1):
        return _bad("pass_through must be between 0 and 1.")
    p = 1.0 if p_given is None else p_given
    main = tp.scenario(m0, ave, e, p)
    return {
        "status": "ok",
        "ave_pct": ave,
        "scenario": main,
        "inputs": [
            {"key": "import_value_usd", "value": m0, "source": "user"},
            {"key": "elasticity", "value": e, "source": "user"},
            {"key": "ave_pct", "value": ave, "source": "user"},
            {"key": "pass_through", "value": p, "source": "user" if p_given is not None else "assumption"},
        ],
        "formulas": tp.FORMULAS,
        "notes": [
            "The ad valorem equivalent of a non-tariff barrier is an estimate the user supplies; it is not "
            "derived from any database. Treated exactly like a tariff of the same size.",
        ],
    }
