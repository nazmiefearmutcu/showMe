"""FA analytics — pure calculations over normalised statement series.

Everything here is a pure function of the canonical per-period series that
``fa.py`` already gets from SEC EDGAR (or the yfinance fallback). Rules that
hold across the module:

* A value that is not reported is ``None``; it is never zero-filled.
* A score or ratio is produced only when every input it needs is present.
  Otherwise the result carries ``missing_inputs`` naming what was absent.
* A test or index that cannot be evaluated is ``unknown``; it is never
  counted as a pass or a fail.

Series shape: ``{canonical_key: {"YYYY-MM-DD": value}}``.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
import math
from typing import Any

import pandas as pd

Series = dict[str, dict[str, float]]

# SEC canonical key (adapter output) -> analytics key.
_SEC_KEYS: dict[str, str] = {
    "revenue": "revenue",
    "grossProfit": "gross_profit",
    "costOfRevenue": "cost_of_revenue",
    "operating_income": "operating_income",
    "net_income": "net_income",
    "incomeTaxExpenseBenefit": "income_tax_expense",
    "interestExpense": "interest_expense",
    "depreciationAndAmortization": "depreciation_amortization",
    "sellingGeneralAndAdministrativeExpense": "sga",
    "total_assets": "total_assets",
    "assetsCurrent": "current_assets",
    "liabilitiesCurrent": "current_liabilities",
    "total_liabilities": "total_liabilities",
    "total_equity": "total_equity",
    "retainedEarningsAccumulatedDeficit": "retained_earnings",
    "long_term_debt": "long_term_debt",
    "cash": "cash",
    "inventoryNet": "inventory",
    "accountsReceivableNetCurrent": "accounts_receivable",
    "accountsPayableCurrent": "accounts_payable",
    "propertyPlantAndEquipmentNet": "ppe_net",
    "cfo": "cfo",
    "cfi": "cfi",
    "cff": "cff",
    "capex": "capex",
}

# yfinance statement label (normalised: lowercase, alphanumerics only) -> analytics key.
_YF_KEYS: dict[str, str] = {
    "totalrevenue": "revenue",
    "revenue": "revenue",
    "grossprofit": "gross_profit",
    "costofrevenue": "cost_of_revenue",
    "operatingincome": "operating_income",
    "operatingincomeloss": "operating_income",
    "netincome": "net_income",
    "netincomeloss": "net_income",
    "incometaxexpense": "income_tax_expense",
    "interestexpense": "interest_expense",
    "depreciationandamortization": "depreciation_amortization",
    "depreciation": "depreciation_amortization",
    "sellinggeneralandadministration": "sga",
    "totalassets": "total_assets",
    "currentassets": "current_assets",
    "totalcurrentassets": "current_assets",
    "totalliabilitiesnetminorityinterest": "total_liabilities",
    "totalliab": "total_liabilities",
    "currentliabilities": "current_liabilities",
    "totalcurrentliabilities": "current_liabilities",
    "stockholdersequity": "total_equity",
    "totalstockholderequity": "total_equity",
    "commonstockequity": "total_equity",
    "retainedearnings": "retained_earnings",
    "cashandcashequivalents": "cash",
    "cashcashequivalentsandshortterminvestments": "cash",
    "longtermdebt": "long_term_debt",
    "inventory": "inventory",
    "accountsreceivable": "accounts_receivable",
    "netreceivables": "accounts_receivable",
    "accountspayable": "accounts_payable",
    "netppe": "ppe_net",
    "propertyplantequipmentnet": "ppe_net",
    "operatingcashflow": "cfo",
    "totalcashfromoperatingactivities": "cfo",
    "investingcashflow": "cfi",
    "totalcashfrominvestingactivities": "cfi",
    "financingcashflow": "cff",
    "totalcashfromfinancingactivities": "cff",
    "capitalexpenditure": "capex",
    "capitalexpenditures": "capex",
}

# Standard published thresholds (Altman 1968 / 1995, Piotroski 2000, Beneish 1999).
ALTMAN_Z_ZONES = {"safe": 2.99, "distress": 1.81}
ALTMAN_Z2_ZONES = {"safe": 2.60, "distress": 1.10}
ALTMAN_EM_ZONES = {"safe": 5.85, "distress": 4.35}
ALTMAN_EM_CONSTANT = 3.25
BENEISH_THRESHOLD = -1.78

# Sectors (yfinance ``sector``) scored with the manufacturing Z model.
# Everything else non-financial uses Z''. Financial Services is not scored.
_MANUFACTURING_SECTORS = {"industrials", "basic materials", "energy", "consumer defensive"}
_FINANCIAL_SECTORS = {"financial services", "financials", "financial"}


# --------------------------------------------------------------------------- #
# Series construction
# --------------------------------------------------------------------------- #


def _finite(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if math.isnan(number) or math.isinf(number):
        return None
    return number


def _date_key(value: Any) -> str | None:
    try:
        stamp = pd.to_datetime(value, errors="coerce", utc=True)
    except (TypeError, ValueError):
        return None
    if stamp is None or pd.isna(stamp):
        return None
    return stamp.tz_localize(None).date().isoformat()


def series_from_sec(sec_data: Mapping[str, Any] | None) -> Series:
    """Analytics series from the SEC adapter output (``{key: pd.Series}``)."""
    out: Series = {}
    if not isinstance(sec_data, Mapping):
        return out
    for raw_key, value in sec_data.items():
        key = _SEC_KEYS.get(raw_key)
        if key is None or not hasattr(value, "items"):
            continue
        points: dict[str, float] = {}
        for idx, item in value.items():
            number = _finite(item)
            day = _date_key(idx)
            if number is not None and day is not None:
                points[day] = number
        if points:
            out[key] = points
    return out


def _normalise_label(label: str) -> str:
    return "".join(ch for ch in label.lower() if ch.isalnum())


def series_from_yfinance(yfin_data: Mapping[str, Any] | None) -> Series:
    """Analytics series from yfinance frames (rows = line items, columns = dates)."""
    out: Series = {}
    if not isinstance(yfin_data, Mapping):
        return out
    for frame_key in ("income", "balance", "cashflow"):
        frame = yfin_data.get(frame_key)
        if frame is None or not hasattr(frame, "iterrows") or getattr(frame, "empty", True):
            continue
        for metric, row in frame.iterrows():
            key = _YF_KEYS.get(_normalise_label(str(metric)))
            if key is None:
                continue
            points = out.setdefault(key, {})
            for column, item in row.items():
                number = _finite(item)
                day = _date_key(column)
                if number is not None and day is not None:
                    points[day] = number
        # Drop series that ended up empty after normalisation.
    return {k: v for k, v in out.items() if v}


def merge_series(primary: Series, secondary: Series | None = None) -> Series:
    """Union of two series sets; ``primary`` wins where both carry a date."""
    merged: Series = {k: dict(v) for k, v in (secondary or {}).items()}
    for key, points in primary.items():
        merged.setdefault(key, {}).update(points)
    return merged


def period_ends(series: Series, keys: Iterable[str] = ("revenue", "total_assets", "net_income")) -> list[str]:
    """Sorted distinct period ends that carry at least one of ``keys``."""
    ends: set[str] = set()
    for key in keys:
        ends.update(series.get(key, {}).keys())
    return sorted(ends)


def values_at(series: Series, end: str) -> dict[str, float]:
    """Canonical values reported at ``end``; absent keys are simply not present."""
    return {key: points[end] for key, points in series.items() if end in points}


# --------------------------------------------------------------------------- #
# Ratios and trends
# --------------------------------------------------------------------------- #


def _div(numerator: float | None, denominator: float | None) -> float | None:
    if numerator is None or denominator is None or denominator == 0:
        return None
    return numerator / denominator


def free_cash_flow(v: Mapping[str, float]) -> float | None:
    """Operating cash flow less capital expenditure (magnitude), or None."""
    cfo = v.get("cfo")
    capex = v.get("capex")
    if cfo is None or capex is None:
        return None
    return cfo - abs(capex)


def ebitda(v: Mapping[str, float]) -> float | None:
    op = v.get("operating_income")
    da = v.get("depreciation_amortization")
    if op is None or da is None:
        return None
    return op + da


def effective_tax_rate(v: Mapping[str, float]) -> float | None:
    """Tax / pre-tax income, where pre-tax is net income plus tax expense."""
    tax = v.get("income_tax_expense")
    ni = v.get("net_income")
    if tax is None or ni is None:
        return None
    pretax = ni + tax
    if pretax <= 0 or tax < 0:
        return None
    return tax / pretax


def compute_ratios(v: Mapping[str, float]) -> dict[str, float]:
    """All ratios derivable from ``v``; each one needs its own inputs present."""
    revenue = v.get("revenue")
    gross_profit = v.get("gross_profit")
    operating_income = v.get("operating_income")
    net_income = v.get("net_income")
    total_assets = v.get("total_assets")
    total_equity = v.get("total_equity")
    current_assets = v.get("current_assets")
    current_liabilities = v.get("current_liabilities")
    long_term_debt = v.get("long_term_debt")
    cash = v.get("cash")
    inventory = v.get("inventory")
    interest_expense = v.get("interest_expense")
    fcf = free_cash_flow(v)
    ebitda_value = ebitda(v)

    ratios: dict[str, float | None] = {
        "gross_margin": _div(gross_profit, revenue),
        "operating_margin": _div(operating_income, revenue),
        "net_margin": _div(net_income, revenue),
        "return_on_assets": _div(net_income, total_assets),
        "return_on_equity": _div(net_income, total_equity),
        # debt_to_equity is long-term debt only (no total-liabilities fallback).
        "debt_to_equity": _div(long_term_debt, total_equity),
        "current_ratio": _div(current_assets, current_liabilities),
        "quick_ratio": (
            _div(current_assets - inventory, current_liabilities)
            if current_assets is not None and inventory is not None
            else None
        ),
        "debt_to_assets": _div(long_term_debt, total_assets),
        "interest_coverage": (
            _div(operating_income, abs(interest_expense))
            if interest_expense not in (None, 0)
            else None
        ),
        "ebitda_margin": _div(ebitda_value, revenue),
        "asset_turnover": _div(revenue, total_assets),
        "roce": (
            _div(operating_income, total_assets - current_liabilities)
            if operating_income is not None
            and total_assets is not None
            and current_liabilities is not None
            else None
        ),
    }
    tax_rate = effective_tax_rate(v)
    invested_capital = (
        long_term_debt + total_equity - (cash or 0.0)
        if long_term_debt is not None and total_equity is not None and cash is not None
        else None
    )
    if operating_income is not None and tax_rate is not None and invested_capital:
        ratios["roic"] = _div(operating_income * (1.0 - tax_rate), invested_capital)
    if fcf is not None:
        ratios["free_cash_flow_margin"] = _div(fcf, revenue)
    return {key: round(value, 4) for key, value in ratios.items() if value is not None}


TREND_KEYS: tuple[str, ...] = (
    "revenue",
    "gross_profit",
    "operating_income",
    "net_income",
    "free_cash_flow",
    "cfo",
    "cfi",
    "cff",
    "total_assets",
    "total_liabilities",
    "total_equity",
    "gross_margin",
    "operating_margin",
    "net_margin",
    "return_on_equity",
    "return_on_assets",
)


def build_trends(series: Series, periods: list[str]) -> dict[str, Any]:
    """Per-key value lists aligned to ``periods``; gaps are ``None``."""
    rows: dict[str, list[float | None]] = {key: [] for key in TREND_KEYS}
    for end in periods:
        v = values_at(series, end)
        derived = dict(v)
        fcf = free_cash_flow(v)
        if fcf is not None:
            derived["free_cash_flow"] = fcf
        ratios = compute_ratios(v)
        for key in TREND_KEYS:
            rows[key].append(derived[key] if key in derived else ratios.get(key))
    not_reported = [key for key, values in rows.items() if all(value is None for value in values)]
    return {"periods": periods, "rows": rows, "not_reported": not_reported}


# --------------------------------------------------------------------------- #
# DuPont
# --------------------------------------------------------------------------- #


def dupont(v: Mapping[str, float]) -> dict[str, Any]:
    """Three-step and five-step ROE decomposition for one period."""
    revenue = v.get("revenue")
    net_income = v.get("net_income")
    total_assets = v.get("total_assets")
    total_equity = v.get("total_equity")
    operating_income = v.get("operating_income")
    tax = v.get("income_tax_expense")

    net_margin = _div(net_income, revenue)
    asset_turnover = _div(revenue, total_assets)
    equity_multiplier = _div(total_assets, total_equity)
    three_step_roe = (
        net_margin * asset_turnover * equity_multiplier
        if None not in (net_margin, asset_turnover, equity_multiplier)
        else None
    )
    reported_roe = _div(net_income, total_equity)

    pretax = net_income + tax if net_income is not None and tax is not None else None
    tax_burden = _div(net_income, pretax)
    interest_burden = _div(pretax, operating_income)
    ebit_margin = _div(operating_income, revenue)
    five_step_roe = (
        tax_burden * interest_burden * ebit_margin * asset_turnover * equity_multiplier
        if None not in (tax_burden, interest_burden, ebit_margin, asset_turnover, equity_multiplier)
        else None
    )

    reconciles: bool | None
    if three_step_roe is None or reported_roe is None:
        reconciles = None
    else:
        reconciles = abs(three_step_roe - reported_roe) <= 0.0005

    three_inputs = {"revenue": revenue, "net_income": net_income, "total_assets": total_assets, "total_equity": total_equity}
    five_inputs = {**three_inputs, "operating_income": operating_income, "income_tax_expense": tax}
    return {
        "three_step": {
            "net_margin": _round(net_margin),
            "asset_turnover": _round(asset_turnover),
            "equity_multiplier": _round(equity_multiplier),
            "roe": _round(three_step_roe),
            "missing_inputs": _missing(three_inputs),
        },
        "five_step": {
            "tax_burden": _round(tax_burden),
            "interest_burden": _round(interest_burden),
            "ebit_margin": _round(ebit_margin),
            "asset_turnover": _round(asset_turnover),
            "equity_multiplier": _round(equity_multiplier),
            "roe": _round(five_step_roe),
            "missing_inputs": _missing(five_inputs),
        },
        "reported_roe": _round(reported_roe),
        "reconciles": reconciles,
        "note": (
            "Pretax income is derived as net income plus income tax expense (no separate pretax line in the "
            "canonical set). reported_roe is net income / total equity from the same statement values, so the "
            "check confirms the decomposition arithmetic; it is not an independent reported ROE figure."
        ),
    }


def _round(value: float | None, digits: int = 4) -> float | None:
    return None if value is None else round(value, digits)


def _missing(inputs: Mapping[str, float | None]) -> list[str]:
    return sorted(key for key, value in inputs.items() if value is None)


# --------------------------------------------------------------------------- #
# Altman Z
# --------------------------------------------------------------------------- #


def altman_model_for_sector(sector: str | None) -> tuple[str, str]:
    """Return ``(model, reason)``: manufacturing | non_manufacturing | not_applicable."""
    label = (sector or "").strip().lower()
    if not label:
        return "non_manufacturing", "Sector not reported by the provider; the non-manufacturing Z'' model is used."
    if label in _FINANCIAL_SECTORS:
        return "not_applicable", f"Sector '{sector}' is financial; Altman Z is not scored for banks and insurers."
    if label in _MANUFACTURING_SECTORS:
        return "manufacturing", f"Sector '{sector}' is scored with the manufacturing Z model."
    return "non_manufacturing", f"Sector '{sector}' is scored with the non-manufacturing Z'' model."


def altman(v: Mapping[str, float], *, sector: str | None, market_value_equity: float | None) -> dict[str, Any]:
    """Altman Z for the sector-selected model, plus the Z'' emerging-market reference."""
    model, reason = altman_model_for_sector(sector)
    base_inputs = {
        "working_capital": _working_capital(v),
        "retained_earnings": v.get("retained_earnings"),
        "operating_income": v.get("operating_income"),
        "total_assets": v.get("total_assets"),
        "total_liabilities": v.get("total_liabilities"),
        "revenue": v.get("revenue"),
        "total_equity": v.get("total_equity"),
    }
    result: dict[str, Any] = {
        "model": model,
        "model_reason": reason,
        "status": "ok",
        "score": None,
        "zone": None,
        "components": [],
        "missing_inputs": [],
        "reference_emerging": _altman_emerging(base_inputs),
    }
    if model == "not_applicable":
        result["status"] = "not_applicable"
        return result

    inputs = dict(base_inputs)
    inputs["market_value_equity"] = market_value_equity
    if model == "manufacturing":
        required = [
            "working_capital", "retained_earnings", "operating_income", "total_assets",
            "total_liabilities", "revenue", "market_value_equity",
        ]
    else:
        required = ["working_capital", "retained_earnings", "operating_income", "total_assets", "total_liabilities", "total_equity"]
    missing = [key for key in required if inputs.get(key) is None]
    result["missing_inputs"] = sorted(missing)
    total_assets = inputs.get("total_assets")
    if missing or not total_assets or (inputs.get("total_liabilities") in (None, 0)):
        result["status"] = "unavailable"
        result["reason"] = "Altman Z needs every input listed; it is not estimated from defaults."
        return result

    ta = float(total_assets)
    tl = float(inputs["total_liabilities"])
    x1 = inputs["working_capital"] / ta
    x2 = inputs["retained_earnings"] / ta
    x3 = inputs["operating_income"] / ta
    if model == "manufacturing":
        x4 = inputs["market_value_equity"] / tl
        x5 = inputs["revenue"] / ta
        weights = [("x1", "Working capital / total assets", 1.2, x1), ("x2", "Retained earnings / total assets", 1.4, x2),
                   ("x3", "EBIT / total assets", 3.3, x3), ("x4", "Market value of equity / total liabilities", 0.6, x4),
                   ("x5", "Sales / total assets", 1.0, x5)]
        zones = ALTMAN_Z_ZONES
        result["model_name"] = "Altman Z (1968, manufacturing)"
    else:
        x4 = inputs["total_equity"] / tl
        weights = [("x1", "Working capital / total assets", 6.56, x1), ("x2", "Retained earnings / total assets", 3.26, x2),
                   ("x3", "EBIT / total assets", 6.72, x3), ("x4", "Book equity / total liabilities", 1.05, x4)]
        zones = ALTMAN_Z2_ZONES
        result["model_name"] = "Altman Z'' (1995, non-manufacturing)"

    components = [
        {"key": key, "label": label, "ratio": round(ratio, 4), "weight": weight, "contribution": round(weight * ratio, 4)}
        for key, label, weight, ratio in weights
    ]
    score = sum(component["contribution"] for component in components)
    result["components"] = components
    result["score"] = round(score, 4)
    result["zone"] = _zone(score, zones)
    result["zone_thresholds"] = zones
    result["inputs_used"] = sorted(key for key, value in inputs.items() if value is not None)
    result["operating_income_used_as"] = "EBIT"
    return result


def _altman_emerging(base: Mapping[str, float | None]) -> dict[str, Any]:
    required = ["working_capital", "retained_earnings", "operating_income", "total_assets", "total_liabilities", "total_equity"]
    missing = sorted(key for key in required if base.get(key) is None)
    if missing or not base.get("total_assets") or not base.get("total_liabilities"):
        return {"status": "unavailable", "score": None, "zone": None, "missing_inputs": missing}
    ta = float(base["total_assets"])  # type: ignore[arg-type]
    tl = float(base["total_liabilities"])  # type: ignore[arg-type]
    score = (
        ALTMAN_EM_CONSTANT
        + 6.56 * (float(base["working_capital"]) / ta)  # type: ignore[arg-type]
        + 3.26 * (float(base["retained_earnings"]) / ta)  # type: ignore[arg-type]
        + 6.72 * (float(base["operating_income"]) / ta)  # type: ignore[arg-type]
        + 1.05 * (float(base["total_equity"]) / tl)  # type: ignore[arg-type]
    )
    return {
        "status": "ok",
        "model_name": "Altman Z'' emerging-market variant (1995)",
        "score": round(score, 4),
        "zone": _zone(score, ALTMAN_EM_ZONES),
        "zone_thresholds": ALTMAN_EM_ZONES,
        "missing_inputs": [],
    }


def _working_capital(v: Mapping[str, float]) -> float | None:
    ca = v.get("current_assets")
    cl = v.get("current_liabilities")
    return ca - cl if ca is not None and cl is not None else None


def _zone(score: float, thresholds: Mapping[str, float]) -> str:
    if score > thresholds["safe"]:
        return "safe"
    if score < thresholds["distress"]:
        return "distress"
    return "grey"


# --------------------------------------------------------------------------- #
# Piotroski F-score
# --------------------------------------------------------------------------- #


def piotroski(cur: Mapping[str, float], prev: Mapping[str, float]) -> dict[str, Any]:
    """Nine binary tests. Each is pass, fail or unknown; unknown is never counted as a fail."""
    def roa(v: Mapping[str, float]) -> float | None:
        return _div(v.get("net_income"), v.get("total_assets"))

    def leverage(v: Mapping[str, float]) -> float | None:
        return _div(v.get("long_term_debt"), v.get("total_assets"))

    def current(v: Mapping[str, float]) -> float | None:
        return _div(v.get("current_assets"), v.get("current_liabilities"))

    def gross_margin(v: Mapping[str, float]) -> float | None:
        return _div(v.get("gross_profit"), v.get("revenue"))

    def asset_turnover(v: Mapping[str, float]) -> float | None:
        return _div(v.get("revenue"), v.get("total_assets"))

    cur_roa, prev_roa = roa(cur), roa(prev)
    cur_lev, prev_lev = leverage(cur), leverage(prev)
    cur_cr, prev_cr = current(cur), current(prev)
    cur_gm, prev_gm = gross_margin(cur), gross_margin(prev)
    cur_at, prev_at = asset_turnover(cur), asset_turnover(prev)
    cfo_scaled = _div(cur.get("cfo"), cur.get("total_assets"))

    tests: list[dict[str, Any]] = [
        _test("roa_positive", "Return on assets is positive", "profitability",
              _sign_test(cur_roa, lambda x: x > 0), cur_roa, None, ["net_income", "total_assets"]),
        _test("cfo_positive", "Operating cash flow is positive", "profitability",
              _sign_test(cur.get("cfo"), lambda x: x > 0), cur.get("cfo"), None, ["cfo"]),
        _test("roa_improved", "ROA improved year over year", "profitability",
              _cmp(cur_roa, prev_roa, lambda a, b: a > b), cur_roa, prev_roa, ["net_income", "total_assets"]),
        _test("accrual", "Operating cash flow exceeds ROA (cash-backed earnings)", "profitability",
              _cmp(cfo_scaled, cur_roa, lambda a, b: a > b), cfo_scaled, cur_roa, ["cfo", "total_assets", "net_income"]),
        _test("leverage_down", "Long-term debt / assets fell", "leverage",
              _cmp(cur_lev, prev_lev, lambda a, b: a < b), cur_lev, prev_lev, ["long_term_debt", "total_assets"]),
        _test("liquidity_up", "Current ratio improved", "leverage",
              _cmp(cur_cr, prev_cr, lambda a, b: a > b), cur_cr, prev_cr, ["current_assets", "current_liabilities"]),
        _test("no_new_shares", "No new shares issued", "efficiency",
              "unknown", None, None, ["share count history"],
              note="Share-count history is not in the statement source, so this test is not evaluated."),
        _test("gross_margin_up", "Gross margin improved", "efficiency",
              _cmp(cur_gm, prev_gm, lambda a, b: a > b), cur_gm, prev_gm, ["gross_profit", "revenue"]),
        _test("asset_turnover_up", "Asset turnover improved (end-of-period assets)", "efficiency",
              _cmp(cur_at, prev_at, lambda a, b: a > b), cur_at, prev_at, ["revenue", "total_assets"]),
    ]
    passes = sum(1 for t in tests if t["result"] == "pass")
    fails = sum(1 for t in tests if t["result"] == "fail")
    unknown = sum(1 for t in tests if t["result"] == "unknown")
    return {
        "status": "ok" if passes + fails > 0 else "unavailable",
        "score": passes,
        "evaluated": passes + fails,
        "unknown": unknown,
        "max_score": 9,
        "tests": tests,
        "reason": None if passes + fails else "No F-score test could be evaluated from the reported statements.",
    }


def _test(key: str, label: str, group: str, result: Any, current: Any, prior: Any, inputs: list[str], note: str | None = None) -> dict[str, Any]:
    if result == "unknown" or result is None:
        outcome = "unknown"
    else:
        outcome = "pass" if result else "fail"
    return {
        "key": key,
        "label": label,
        "group": group,
        "result": outcome,
        "current": _round(current) if isinstance(current, float) else current,
        "prior": _round(prior) if isinstance(prior, float) else prior,
        "inputs": inputs,
        "note": note,
    }


def _sign_test(value: float | None, predicate: Any) -> bool | None:
    if value is None:
        return None
    return bool(predicate(value))


def _cmp(a: float | None, b: float | None, predicate: Any) -> bool | None:
    if a is None or b is None:
        return None
    return bool(predicate(a, b))


# --------------------------------------------------------------------------- #
# Beneish M-score
# --------------------------------------------------------------------------- #


def beneish(cur: Mapping[str, float], prev: Mapping[str, float]) -> dict[str, Any]:
    """Eight-variable M-score. Any missing index makes the M-score unavailable."""
    def gm(v: Mapping[str, float]) -> float | None:
        return _div(v.get("gross_profit"), v.get("revenue"))

    def aqi_raw(v: Mapping[str, float]) -> float | None:
        ca, ppe, ta = v.get("current_assets"), v.get("ppe_net"), v.get("total_assets")
        if ca is None or ppe is None or ta in (None, 0):
            return None
        return 1.0 - (ca + ppe) / ta

    def dep_rate(v: Mapping[str, float]) -> float | None:
        dep, ppe = v.get("depreciation_amortization"), v.get("ppe_net")
        if dep is None or ppe is None or dep + ppe == 0:
            return None
        return dep / (dep + ppe)

    def lev(v: Mapping[str, float]) -> float | None:
        cl, ltd, ta = v.get("current_liabilities"), v.get("long_term_debt"), v.get("total_assets")
        if cl is None or ltd is None or ta in (None, 0):
            return None
        return (cl + ltd) / ta

    def sga_ratio(v: Mapping[str, float]) -> float | None:
        return _div(v.get("sga"), v.get("revenue"))

    def ar_ratio(v: Mapping[str, float]) -> float | None:
        return _div(v.get("accounts_receivable"), v.get("revenue"))

    indices: list[dict[str, Any]] = []

    def add(key: str, label: str, value: float | None, inputs: list[str], note: str) -> None:
        indices.append({"key": key, "label": label, "value": _round(value), "inputs": inputs, "note": note,
                        "status": "ok" if value is not None else "unavailable"})

    dsri = _div(ar_ratio(cur), ar_ratio(prev))
    add("dsri", "Days sales in receivables index", dsri, ["accounts_receivable", "revenue"],
        "Receivables growing faster than sales raises the index.")
    gmi = _div(gm(prev), gm(cur))
    add("gmi", "Gross margin index", gmi, ["gross_profit", "revenue"],
        "Above 1 means gross margin fell.")
    aqi = _div(aqi_raw(cur), aqi_raw(prev))
    add("aqi", "Asset quality index", aqi, ["current_assets", "ppe_net", "total_assets"],
        "Non-current assets other than PP&E are not in the source; the index uses current assets and PP&E only.")
    sgi = _div(cur.get("revenue"), prev.get("revenue"))
    add("sgi", "Sales growth index", sgi, ["revenue"], "Growth itself is not manipulation; it raises the risk input.")
    depi = _div(dep_rate(prev), dep_rate(cur))
    add("depi", "Depreciation index", depi, ["depreciation_amortization", "ppe_net"],
        "Above 1 means the depreciation rate slowed.")
    sgai = _div(sga_ratio(cur), sga_ratio(prev))
    add("sgai", "SG&A index", sgai, ["sga", "revenue"], "SG&A growing faster than sales.")
    lvgi = _div(lev(cur), lev(prev))
    add("lvgi", "Leverage index", lvgi, ["current_liabilities", "long_term_debt", "total_assets"],
        "Above 1 means leverage rose.")
    accruals = (
        cur["net_income"] - cur["cfo"]
        if cur.get("net_income") is not None and cur.get("cfo") is not None
        else None
    )
    tata = _div(accruals, cur.get("total_assets"))
    add("tata", "Total accruals to total assets", tata, ["net_income", "cfo", "total_assets"],
        "Accruals are net income less operating cash flow, scaled by assets.")

    missing = sorted({key for item in indices if item["value"] is None for key in item["inputs"]})
    unavailable = [item["key"] for item in indices if item["value"] is None]
    m_score: float | None = None
    if not unavailable:
        values = {item["key"]: item["value"] for item in indices}
        m_score = (
            -4.84
            + 0.920 * values["dsri"]
            + 0.528 * values["gmi"]
            + 0.404 * values["aqi"]
            + 0.892 * values["sgi"]
            + 0.115 * values["depi"]
            - 0.172 * values["sgai"]
            + 4.679 * values["tata"]
            - 0.327 * values["lvgi"]
        )
        m_score = round(m_score, 4)
    return {
        "status": "ok" if m_score is not None else "unavailable",
        "m_score": m_score,
        "threshold": BENEISH_THRESHOLD,
        "flag": None if m_score is None else ("above_threshold" if m_score > BENEISH_THRESHOLD else "below_threshold"),
        "indices": indices,
        "missing_inputs": missing,
        "unavailable_indices": unavailable,
        "reason": None if m_score is not None else "The M-score needs all eight indices; it is not computed from defaults.",
        "model": "Beneish (1999) eight-variable model",
    }


# --------------------------------------------------------------------------- #
# Valuation
# --------------------------------------------------------------------------- #


def valuation(v: Mapping[str, float], market: Mapping[str, Any] | None) -> dict[str, Any]:
    """Graham number and trailing multiples. Market inputs come from the provider snapshot."""
    market = dict(market or {})
    price = _finite(market.get("price"))
    shares = _finite(market.get("shares_outstanding"))
    market_cap = _finite(market.get("market_cap"))
    if market_cap is None and price is not None and shares:
        market_cap = price * shares
    if price is None and market_cap is None:
        return {
            "status": "provider_unavailable",
            "reason": "No market snapshot (price, shares or market cap) was returned, so valuation multiples are not shown.",
            "missing_inputs": ["price", "market_cap"],
        }

    debt = v.get("long_term_debt")
    cash = v.get("cash")
    ev = None
    ev_missing: list[str] = []
    if market_cap is None:
        ev_missing.append("market_cap")
    if debt is None:
        ev_missing.append("long_term_debt")
    if cash is None:
        ev_missing.append("cash")
    if not ev_missing:
        ev = market_cap + debt - cash  # type: ignore[operator]

    ebitda_value = ebitda(v)
    fcf = free_cash_flow(v)
    market_missing = [] if market_cap is not None else ["market_cap"]
    multiples: dict[str, Any] = {
        "ev_ebitda": _multiple(
            ev, ebitda_value, ["enterprise_value", "operating_income", "depreciation_amortization"],
            ev_missing, _missing_keys(v, ["operating_income", "depreciation_amortization"]),
        ),
        "ev_revenue": _multiple(ev, v.get("revenue"), ["enterprise_value", "revenue"], ev_missing, _missing_keys(v, ["revenue"])),
        "price_to_sales": _multiple(market_cap, v.get("revenue"), ["market_cap", "revenue"], market_missing, _missing_keys(v, ["revenue"])),
        "fcf_yield": _multiple(fcf, market_cap, ["free_cash_flow", "market_cap"], _missing_keys(v, ["cfo", "capex"]), market_missing),
    }

    eps = _div(v.get("net_income"), shares)
    bvps = _div(v.get("total_equity"), shares)
    graham_missing = sorted(set(_missing_keys(v, ["net_income", "total_equity"])) | ({"shares_outstanding"} if not shares else set()))
    graham_value = None
    if eps is not None and bvps is not None and eps > 0 and bvps > 0:
        graham_value = math.sqrt(22.5 * eps * bvps)
    graham = {
        "value": _round(graham_value, 2),
        "eps": _round(eps, 4),
        "book_value_per_share": _round(bvps, 4),
        "price": price,
        "premium_to_price": _round(_div(graham_value, price) - 1.0, 4) if graham_value and price else None,
        "status": "ok" if graham_value is not None and price else "unavailable",
        "missing_inputs": graham_missing if graham_value is None or not price else [],
        "reason": None if graham_value is not None else "Graham number needs positive EPS and book value per share.",
    }
    return {
        "status": "ok",
        "market": {
            "price": price,
            "shares_outstanding": shares,
            "market_cap": market_cap,
            "enterprise_value": _round(ev, 2),
            "sector": market.get("sector"),
            "industry": market.get("industry"),
        },
        "multiples": multiples,
        "graham": graham,
        "note": "Enterprise value uses long-term debt only (current debt is not in the canonical set) and no minorities or preferreds.",
    }


def _missing_keys(source: Mapping[str, Any], keys: list[str]) -> list[str]:
    return [key for key in keys if source.get(key) is None]


def _multiple(
    numerator: float | None,
    denominator: float | None,
    inputs: list[str],
    num_missing: list[str],
    den_missing: list[str],
) -> dict[str, Any]:
    """Ratio of two valuation inputs; a missing or non-positive denominator yields no value."""
    missing = sorted(set(num_missing) | set(den_missing))
    if missing:
        return {"value": None, "inputs": inputs, "missing_inputs": missing, "status": "unavailable",
                "reason": "Missing input(s); not estimated."}
    if denominator is not None and denominator <= 0:
        return {"value": None, "inputs": inputs, "missing_inputs": [], "status": "unavailable",
                "reason": "Non-positive denominator; the multiple is not meaningful."}
    value = _div(numerator, denominator)
    return {"value": _round(value, 4), "inputs": inputs, "missing_inputs": [], "status": "ok" if value is not None else "unavailable"}


# --------------------------------------------------------------------------- #
# Orchestration
# --------------------------------------------------------------------------- #


def build_analytics(
    series: Series,
    *,
    annual: bool,
    market: Mapping[str, Any] | None,
    window: int = 5,
) -> dict[str, Any]:
    """Assemble every FA panel from one series set.

    ``annual`` gates the scores: Altman, Piotroski and Beneish are annual-statement
    models, so a quarterly request reports them as not applicable instead of
    comparing consecutive quarters.
    """
    ends = period_ends(series)
    latest = ends[-1] if ends else None
    prior = ends[-2] if len(ends) >= 2 else None
    window_ends = ends[-window:] if ends else []
    v_latest = values_at(series, latest) if latest else {}
    v_prior = values_at(series, prior) if prior else {}
    market = dict(market or {})
    sector = market.get("sector") if isinstance(market.get("sector"), str) else None
    market_cap = _finite(market.get("market_cap"))
    if market_cap is None:
        price, shares = _finite(market.get("price")), _finite(market.get("shares_outstanding"))
        market_cap = price * shares if price is not None and shares else None

    ratios = compute_ratios(v_latest) if v_latest else {}
    scores: dict[str, Any]
    if annual and latest and prior:
        scores = {
            "altman": altman(v_latest, sector=sector, market_value_equity=market_cap),
            "piotroski": piotroski(v_latest, v_prior),
            "beneish": beneish(v_latest, v_prior),
        }
    else:
        reason = (
            "Altman, Piotroski and Beneish use annual statements; switch the period to annual."
            if not annual
            else "Fewer than two annual periods are available, so year-over-year scores cannot be computed."
        )
        scores = {
            "altman": {"status": "not_applicable" if not annual else "unavailable", "reason": reason},
            "piotroski": {"status": "not_applicable" if not annual else "unavailable", "reason": reason},
            "beneish": {"status": "not_applicable" if not annual else "unavailable", "reason": reason},
        }

    return {
        "latest_period_end": latest,
        "prior_period_end": prior,
        "ratios": ratios,
        "trends": build_trends(series, window_ends),
        "dupont": dupont(v_latest) if v_latest else None,
        "scores": scores,
        "valuation": valuation(v_latest, market) if v_latest else {"status": "unavailable", "reason": "No statement values for the latest period."},
    }

