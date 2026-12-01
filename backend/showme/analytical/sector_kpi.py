"""Sector-specific valuation KPIs, pure maths.

Each KPI takes explicit numbers (user-entered or sourced by the caller) and
returns a result dict: ``status`` (ok, not_meaningful or insufficient_input),
the ``value`` (None when not computed), the ``inputs`` it used and the
``missing`` input names. Nothing is estimated: a missing input is listed, never
replaced with zero. Sector applicability (not_applicable outside a KPI's sector)
is decided by the caller, which knows the classification.

Units: money inputs must share one currency unit (per-share prices with per-share
book values; ARR, S&M spend and pipeline values with the same unit).
"""

from __future__ import annotations

import math
from typing import Any, Mapping, Sequence

# Rule of 40 threshold. Kept equal to des_overview.VERDICT_THRESHOLDS["rule_of_40"];
# a test pins the two together.
RULE_OF_40_THRESHOLD = 0.40

KPI_KINDS: dict[str, str] = {
    "p_tbv": "banks",
    "efficiency_ratio": "banks",
    "insurer_pb": "insurance",
    "rule_of_40": "software",
    "ltv_cac": "software",
    "biotech_pipeline": "biotech",
}

KPI_LABELS: dict[str, str] = {
    "p_tbv": "Price / tangible book",
    "efficiency_ratio": "Efficiency ratio",
    "insurer_pb": "Price / book (insurer)",
    "rule_of_40": "Rule of 40",
    "ltv_cac": "LTV / CAC",
    "biotech_pipeline": "Risk-adjusted pipeline value",
}

KIND_LABELS: dict[str, str] = {
    "banks": "bank",
    "insurance": "insurer",
    "software": "software",
    "biotech": "biotech",
    "reit": "REIT",
}


def _finite(value: Any) -> float | None:
    if value is None or isinstance(value, bool) or value == "":
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if math.isfinite(out) else None


def _result(kpi: str, *, status: str, value: float | None, unit: str, inputs: dict[str, Any],
            missing: list[str], reason: str | None, formula: str) -> dict[str, Any]:
    return {
        "kpi": kpi,
        "label": KPI_LABELS[kpi],
        "status": status,
        "value": value,
        "unit": unit,
        "inputs": inputs,
        "missing": missing,
        "reason": reason,
        "formula": formula,
    }


def p_tbv(*, price: Any, book_equity: Any, intangibles: Any, shares: Any) -> dict[str, Any]:
    """Price to tangible book: price / ((book equity - intangibles) / shares)."""
    p_, be, intang, sh = _finite(price), _finite(book_equity), _finite(intangibles), _finite(shares)
    inputs = {"price": p_, "book_equity": be, "intangibles": intang, "shares": sh}
    missing = [k for k, v in (("price", p_), ("book_equity", be), ("intangibles", intang), ("shares", sh)) if v is None]
    formula = "P/TBV = price / ((book equity - intangibles) / shares)"
    if missing:
        return _result("p_tbv", status="insufficient_input", value=None, unit="x", inputs=inputs,
                       missing=missing, reason=f"missing: {', '.join(missing)}.", formula=formula)
    if sh <= 0 or p_ <= 0:
        return _result("p_tbv", status="insufficient_input", value=None, unit="x", inputs=inputs,
                       missing=[], reason="price and shares must be positive.", formula=formula)
    tangible = (be - intang) / sh
    if tangible <= 0:
        return _result("p_tbv", status="not_meaningful", value=None, unit="x", inputs=inputs,
                       missing=[], reason="tangible book value per share is not positive, so P/TBV is not meaningful.",
                       formula=formula)
    return _result("p_tbv", status="ok", value=p_ / tangible, unit="x", inputs={**inputs,
                   "tangible_book_per_share": tangible}, missing=[], reason=None, formula=formula)


def efficiency_ratio(*, non_interest_expense: Any, revenue: Any) -> dict[str, Any]:
    """Bank efficiency ratio: non-interest expense over revenue (net interest income plus non-interest income)."""
    nie, rev = _finite(non_interest_expense), _finite(revenue)
    inputs = {"non_interest_expense": nie, "revenue": rev}
    missing = [k for k, v in (("non_interest_expense", nie), ("revenue", rev)) if v is None]
    formula = "efficiency ratio = non-interest expense / revenue"
    if missing:
        return _result("efficiency_ratio", status="insufficient_input", value=None, unit="pct",
                       inputs=inputs, missing=missing, reason=f"missing: {', '.join(missing)}.", formula=formula)
    if rev <= 0:
        return _result("efficiency_ratio", status="not_meaningful", value=None, unit="pct", inputs=inputs,
                       missing=[], reason="revenue is not positive, so the efficiency ratio is not meaningful.",
                       formula=formula)
    if nie < 0:
        return _result("efficiency_ratio", status="insufficient_input", value=None, unit="pct", inputs=inputs,
                       missing=[], reason="non-interest expense must not be negative.", formula=formula)
    return _result("efficiency_ratio", status="ok", value=nie / rev, unit="pct", inputs=inputs, missing=[],
                   reason=None, formula=formula)


def insurer_pb(*, price: Any, book_equity: Any, shares: Any) -> dict[str, Any]:
    """Insurer price to book: price / (book equity / shares)."""
    p_, be, sh = _finite(price), _finite(book_equity), _finite(shares)
    inputs = {"price": p_, "book_equity": be, "shares": sh}
    missing = [k for k, v in (("price", p_), ("book_equity", be), ("shares", sh)) if v is None]
    formula = "P/B = price / (book equity / shares)"
    if missing:
        return _result("insurer_pb", status="insufficient_input", value=None, unit="x", inputs=inputs,
                       missing=missing, reason=f"missing: {', '.join(missing)}.", formula=formula)
    if sh <= 0 or p_ <= 0:
        return _result("insurer_pb", status="insufficient_input", value=None, unit="x", inputs=inputs,
                       missing=[], reason="price and shares must be positive.", formula=formula)
    if be <= 0:
        return _result("insurer_pb", status="not_meaningful", value=None, unit="x", inputs=inputs,
                       missing=[], reason="book equity is not positive, so P/B is not meaningful.", formula=formula)
    bvps = be / sh
    return _result("insurer_pb", status="ok", value=p_ / bvps, unit="x",
                   inputs={**inputs, "book_value_per_share": bvps}, missing=[], reason=None, formula=formula)


def rule_of_40(*, revenue_growth: Any, margin: Any, threshold: float = RULE_OF_40_THRESHOLD) -> dict[str, Any]:
    """Rule of 40: revenue growth plus profit margin (as decimal fractions), against 40%."""
    g, m = _finite(revenue_growth), _finite(margin)
    inputs = {"revenue_growth": g, "margin": m}
    missing = [k for k, v in (("revenue_growth", g), ("margin", m)) if v is None]
    formula = "Rule of 40 = revenue growth + profit margin (EBITDA or FCF margin)"
    if missing:
        return _result("rule_of_40", status="insufficient_input", value=None, unit="pct", inputs=inputs,
                       missing=missing, reason=f"missing: {', '.join(missing)}.", formula=formula)
    score = g + m
    return _result("rule_of_40", status="ok", value=score, unit="pct",
                   inputs={**inputs, "threshold": threshold, "passes": score >= threshold},
                   missing=[], reason=None, formula=formula)


def ltv_cac(*, arr: Any, customers: Any, churn: Any, gross_margin: Any, sm_spend: Any,
            new_customers: Any) -> dict[str, Any]:
    """Customer lifetime value over acquisition cost.

    ARPA = ARR / customers. LTV = ARPA x gross margin / annual churn. CAC = S&M spend /
    new customers. ARR and S&M spend must share one currency unit.
    """
    a, c, ch, gm = _finite(arr), _finite(customers), _finite(churn), _finite(gross_margin)
    sm, nc = _finite(sm_spend), _finite(new_customers)
    inputs = {"arr": a, "customers": c, "annual_churn": ch, "gross_margin": gm,
              "sm_spend": sm, "new_customers": nc}
    named = [("arr", a), ("customers", c), ("annual_churn", ch), ("gross_margin", gm),
             ("sm_spend", sm), ("new_customers", nc)]
    missing = [k for k, v in named if v is None]
    formula = "LTV/CAC = (ARR / customers x gross margin / churn) / (S&M spend / new customers)"
    if missing:
        return _result("ltv_cac", status="insufficient_input", value=None, unit="x", inputs=inputs,
                       missing=missing, reason=f"missing: {', '.join(missing)}.", formula=formula)
    if c <= 0 or nc <= 0 or a < 0 or sm < 0:
        return _result("ltv_cac", status="insufficient_input", value=None, unit="x", inputs=inputs,
                       missing=[], reason="customers and new customers must be positive; ARR and S&M spend not negative.",
                       formula=formula)
    if not (0.0 < ch <= 1.0) or not (0.0 <= gm <= 1.0):
        return _result("ltv_cac", status="insufficient_input", value=None, unit="x", inputs=inputs,
                       missing=[], reason="annual churn must be above 0 and at most 1; gross margin between 0 and 1.",
                       formula=formula)
    if sm == 0:
        return _result("ltv_cac", status="not_meaningful", value=None, unit="x", inputs=inputs,
                       missing=[], reason="S&M spend is zero, so CAC and LTV/CAC are not meaningful.", formula=formula)
    arpa = a / c
    ltv = arpa * gm / ch
    cac = sm / nc
    return _result("ltv_cac", status="ok", value=ltv / cac, unit="x",
                   inputs={**inputs, "arpa": arpa, "ltv": ltv, "cac": cac},
                   missing=[], reason=None, formula=formula)


def biotech_pipeline(*, assets: Sequence[Mapping[str, Any]], shares: Any = None) -> dict[str, Any]:
    """Sum of user-entered risk-adjusted NPVs across pipeline assets; per share when shares given.

    Each asset is ``{name, risk_adjusted_npv}`` in full currency units; ``shares`` is an
    absolute share count (the provider's count when the caller leaves it blank), so the
    per-share value is total / shares in the same currency. An asset without a numeric
    value is named and makes the total a gap.
    """
    rows: list[dict[str, Any]] = []
    bad: list[str] = []
    for i, a in enumerate(assets):
        name = str(a.get("name") or f"asset {i + 1}").strip()
        v = _finite(a.get("risk_adjusted_npv"))
        rows.append({"name": name, "risk_adjusted_npv": v})
        if v is None:
            bad.append(name)
    formula = "pipeline value = sum of risk-adjusted NPV (NPV x probability of success, entered by the user)"
    sh = _finite(shares)
    inputs = {"assets": rows, "shares": sh}
    if not rows:
        return _result("biotech_pipeline", status="insufficient_input", value=None, unit="money", inputs=inputs,
                       missing=["assets"], reason="enter at least one pipeline asset with a risk-adjusted NPV.",
                       formula=formula)
    if bad:
        return _result("biotech_pipeline", status="insufficient_input", value=None, unit="money", inputs=inputs,
                       missing=bad, reason=f"risk-adjusted NPV missing for: {', '.join(bad)}.", formula=formula)
    total = sum(r["risk_adjusted_npv"] for r in rows)
    per_share = (total / sh) if (sh is not None and sh > 0) else None
    return _result("biotech_pipeline", status="ok", value=total, unit="money",
                   inputs={**inputs, "per_share": per_share, "asset_count": len(rows)},
                   missing=[], reason=None if per_share is not None else "enter a positive share count to see the value per share.",
                   formula=formula)


__all__ = [
    "KIND_LABELS",
    "KPI_KINDS",
    "KPI_LABELS",
    "RULE_OF_40_THRESHOLD",
    "biotech_pipeline",
    "efficiency_ratio",
    "insurer_pb",
    "ltv_cac",
    "p_tbv",
    "rule_of_40",
]
