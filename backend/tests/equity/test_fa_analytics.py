"""FA analytics — trends, DuPont, extended ratios, Altman Z, Piotroski F, Beneish M, valuation.

Every test uses hand-built statement values (no provider, no network). The
rules under test are the honesty rules: unreported values stay None, a score
is produced only from complete inputs, and an unevaluable test is "unknown"
rather than a fail.
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
ENGINE = ROOT / "backend"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

from showme.engine.functions.equity import fa_analytics as fa  # noqa: E402
from showme.engine.functions.equity.fa import (  # noqa: E402
    _market_from_refdata,
    _normalise_fa_payload,
)

Y1 = "2023-12-31"
Y2 = "2024-12-31"


def _base(ta: float = 100.0) -> dict[str, float]:
    return {
        "revenue": 120.0,
        "gross_profit": 48.0,
        "operating_income": 15.0,
        "net_income": 10.0,
        "income_tax_expense": 2.5,
        "total_assets": ta,
        "total_equity": 50.0,
        "total_liabilities": 50.0,
        "current_assets": 40.0,
        "current_liabilities": 25.0,
        "long_term_debt": 20.0,
        "cash": 10.0,
        "cfo": 14.0,
        "capex": -4.0,
    }


# --------------------------------------------------------------------------- #
# Series construction
# --------------------------------------------------------------------------- #


def test_series_from_sec_keeps_reported_points_and_drops_nan() -> None:
    idx = pd.to_datetime([Y1, Y2])
    sec = {
        "revenue": pd.Series([100.0, float("nan")], index=idx),
        "assetsCurrent": pd.Series([40.0, 45.0], index=idx),
        "unknownTag": pd.Series([1.0, 2.0], index=idx),
    }
    series = fa.series_from_sec(sec)
    assert series["revenue"] == {Y1: 100.0}
    assert series["current_assets"] == {Y1: 40.0, Y2: 45.0}
    assert "unknownTag" not in series


def test_series_from_yfinance_maps_labels_and_dates() -> None:
    cols = [pd.Timestamp(Y2), pd.Timestamp(Y1)]
    yf = {
        "income": pd.DataFrame([[120.0, None]], index=["Total Revenue"], columns=cols),
        "cashflow": pd.DataFrame([[-4.0, -3.0]], index=["Capital Expenditure"], columns=cols),
    }
    series = fa.series_from_yfinance(yf)
    assert series["revenue"] == {Y2: 120.0}
    assert series["capex"] == {Y2: -4.0, Y1: -3.0}


# --------------------------------------------------------------------------- #
# Ratios
# --------------------------------------------------------------------------- #


def test_debt_to_equity_uses_long_term_debt_only() -> None:
    v = _base()
    v.pop("long_term_debt")
    assert "debt_to_equity" not in fa.compute_ratios(v)


def test_quick_ratio_omitted_when_inventory_not_reported() -> None:
    ratios = fa.compute_ratios(_base())
    assert "quick_ratio" not in ratios
    with_inventory = {**_base(), "inventory": 10.0}
    assert fa.compute_ratios(with_inventory)["quick_ratio"] == round((40 - 10) / 25, 4)


def test_interest_coverage_omitted_when_interest_is_zero_or_missing() -> None:
    assert "interest_coverage" not in fa.compute_ratios({**_base(), "interest_expense": 0.0})
    assert "interest_coverage" not in fa.compute_ratios(_base())
    ratios = fa.compute_ratios({**_base(), "interest_expense": -3.0})
    assert ratios["interest_coverage"] == round(15 / 3, 4)


def test_roic_needs_a_tax_rate_and_positive_invested_capital() -> None:
    ratios = fa.compute_ratios(_base())
    # tax rate = 2.5 / (10 + 2.5) = 0.2; NOPAT = 15 * 0.8 = 12; IC = 20 + 50 - 10 = 60
    assert ratios["roic"] == round(12 / 60, 4)
    no_tax = {**_base()}
    no_tax.pop("income_tax_expense")
    assert "roic" not in fa.compute_ratios(no_tax)


def test_free_cash_flow_is_cfo_less_capex_magnitude() -> None:
    assert fa.free_cash_flow({"cfo": 14.0, "capex": -4.0}) == 10.0
    assert fa.free_cash_flow({"cfo": 14.0, "capex": 4.0}) == 10.0
    assert fa.free_cash_flow({"cfo": 14.0}) is None


# --------------------------------------------------------------------------- #
# Trends
# --------------------------------------------------------------------------- #


def test_trends_keep_gaps_as_none_never_zero() -> None:
    series = {
        "revenue": {Y1: 100.0, Y2: 120.0},
        "net_income": {Y2: 12.0},
    }
    trends = fa.build_trends(series, [Y1, Y2])
    assert trends["rows"]["revenue"] == [100.0, 120.0]
    assert trends["rows"]["net_income"] == [None, 12.0]
    assert trends["rows"]["net_margin"] == [None, 0.1]


def test_trends_list_series_that_are_entirely_unreported() -> None:
    trends = fa.build_trends({"revenue": {Y1: 1.0}}, [Y1])
    assert "cfo" in trends["not_reported"]
    assert "revenue" not in trends["not_reported"]


# --------------------------------------------------------------------------- #
# DuPont
# --------------------------------------------------------------------------- #


def test_dupont_three_step_reconciles_with_reported_roe() -> None:
    result = fa.dupont(_base())
    three = result["three_step"]
    assert three["roe"] == round((10 / 120) * (120 / 100) * (100 / 50), 4)
    assert result["reported_roe"] == round(10 / 50, 4)
    assert result["reconciles"] is True
    assert three["missing_inputs"] == []
    # reported_roe is computed from the same statement values; the note must say so.
    assert "not an independent" in result["note"]


def test_dupont_five_step_names_missing_inputs() -> None:
    v = _base()
    v.pop("operating_income")
    result = fa.dupont(v)
    assert result["five_step"]["roe"] is None
    assert "operating_income" in result["five_step"]["missing_inputs"]
    assert result["three_step"]["roe"] is not None


# --------------------------------------------------------------------------- #
# Altman Z
# --------------------------------------------------------------------------- #


def _altman_values() -> dict[str, float]:
    return {
        "current_assets": 20.0,
        "current_liabilities": 10.0,
        "retained_earnings": 20.0,
        "operating_income": 15.0,
        "total_assets": 100.0,
        "total_liabilities": 50.0,
        "total_equity": 50.0,
        "revenue": 120.0,
    }


def test_altman_sector_selects_model() -> None:
    assert fa.altman_model_for_sector("Industrials")[0] == "manufacturing"
    assert fa.altman_model_for_sector("Technology")[0] == "non_manufacturing"
    assert fa.altman_model_for_sector("Financial Services")[0] == "not_applicable"
    assert fa.altman_model_for_sector(None)[0] == "non_manufacturing"


def test_altman_manufacturing_score_and_zone() -> None:
    result = fa.altman(_altman_values(), sector="Industrials", market_value_equity=80.0)
    # 1.2*0.1 + 1.4*0.2 + 3.3*0.15 + 0.6*(80/50) + 1.0*1.2 = 3.055
    assert result["status"] == "ok"
    assert math.isclose(result["score"], 3.055, abs_tol=1e-3)
    assert result["zone"] == "safe"
    assert result["model"] == "manufacturing"


def test_altman_non_manufacturing_and_emerging_reference() -> None:
    result = fa.altman(_altman_values(), sector="Technology", market_value_equity=None)
    # 6.56*0.1 + 3.26*0.2 + 6.72*0.15 + 1.05*1.0 = 3.366
    assert result["status"] == "ok"
    assert math.isclose(result["score"], 3.366, abs_tol=1e-3)
    assert result["zone"] == "safe"  # above the Z'' safe cutoff of 2.60
    emerging = result["reference_emerging"]
    assert math.isclose(emerging["score"], 3.366 + 3.25, abs_tol=1e-3)


def test_altman_manufacturing_without_market_value_is_unavailable() -> None:
    result = fa.altman(_altman_values(), sector="Industrials", market_value_equity=None)
    assert result["status"] == "unavailable"
    assert result["score"] is None
    assert "market_value_equity" in result["missing_inputs"]


def test_altman_financial_sector_is_not_applicable() -> None:
    result = fa.altman(_altman_values(), sector="Financial Services", market_value_equity=80.0)
    assert result["status"] == "not_applicable"
    assert result["score"] is None


# --------------------------------------------------------------------------- #
# Piotroski F-score
# --------------------------------------------------------------------------- #


def _prev() -> dict[str, float]:
    return {
        "net_income": 5.0,
        "total_assets": 100.0,
        "cfo": 4.0,
        "long_term_debt": 30.0,
        "current_assets": 30.0,
        "current_liabilities": 20.0,
        "gross_profit": 30.0,
        "revenue": 100.0,
    }


def test_piotroski_improving_company_scores_eight_of_eight_known() -> None:
    cur = _base()
    result = fa.piotroski(cur, _prev())
    by_key = {t["key"]: t for t in result["tests"]}
    assert by_key["roa_positive"]["result"] == "pass"
    assert by_key["roa_improved"]["result"] == "pass"
    assert by_key["leverage_down"]["result"] == "pass"  # 20/100 < 30/100
    assert by_key["liquidity_up"]["result"] == "pass"  # 1.6 > 1.5
    assert by_key["gross_margin_up"]["result"] == "pass"  # 0.4 > 0.3
    assert by_key["asset_turnover_up"]["result"] == "pass"  # 1.2 > 1.0
    assert by_key["accrual"]["result"] == "pass"  # cfo/ta 0.14 > roa 0.10
    assert result["unknown"] == 1
    assert result["evaluated"] == 8
    assert result["score"] == 8


def test_piotroski_share_issuance_is_unknown_not_fail() -> None:
    result = fa.piotroski(_base(), _prev())
    by_key = {t["key"]: t for t in result["tests"]}
    assert by_key["no_new_shares"]["result"] == "unknown"
    assert by_key["no_new_shares"]["note"]


def test_piotroski_missing_prior_debt_makes_leverage_unknown() -> None:
    prev = _prev()
    prev.pop("long_term_debt")
    by_key = {t["key"]: t for t in fa.piotroski(_base(), prev)["tests"]}
    assert by_key["leverage_down"]["result"] == "unknown"


# --------------------------------------------------------------------------- #
# Beneish M-score
# --------------------------------------------------------------------------- #


def _beneish_values() -> dict[str, float]:
    return {
        "revenue": 100.0,
        "gross_profit": 40.0,
        "accounts_receivable": 20.0,
        "current_assets": 30.0,
        "ppe_net": 40.0,
        "total_assets": 100.0,
        "depreciation_amortization": 5.0,
        "sga": 10.0,
        "current_liabilities": 20.0,
        "long_term_debt": 20.0,
        "net_income": 8.0,
        "cfo": 8.0,
    }


def test_beneish_identical_years_give_the_known_constant() -> None:
    cur = _beneish_values()
    result = fa.beneish(cur, dict(cur))
    assert result["status"] == "ok"
    # All indices are 1 and TATA is 0 when NI equals CFO:
    # -4.84 + 0.920 + 0.528 + 0.404 + 0.892 + 0.115 - 0.172 - 0.327 = -2.48
    assert math.isclose(result["m_score"], -2.48, abs_tol=1e-4)
    assert result["flag"] == "below_threshold"
    assert len(result["indices"]) == 8


def test_beneish_missing_sga_makes_mscore_unavailable_with_named_inputs() -> None:
    cur = _beneish_values()
    cur.pop("sga")
    result = fa.beneish(cur, _beneish_values())
    assert result["status"] == "unavailable"
    assert result["m_score"] is None
    assert "sgai" in result["unavailable_indices"]
    assert "sga" in result["missing_inputs"]


# --------------------------------------------------------------------------- #
# Valuation
# --------------------------------------------------------------------------- #


def test_graham_number_and_premium_to_price() -> None:
    v = {"net_income": 100.0, "total_equity": 1000.0}
    result = fa.valuation(v, {"price": 25.0, "shares_outstanding": 50.0})
    graham = result["graham"]
    # eps 2, bvps 20 -> sqrt(22.5 * 2 * 20) = 30
    assert graham["value"] == 30.0
    assert graham["premium_to_price"] == round(30 / 25 - 1, 4)


def test_graham_without_shares_is_unavailable() -> None:
    v = {"net_income": 100.0, "total_equity": 1000.0}
    result = fa.valuation(v, {"price": 25.0})
    assert result["graham"]["value"] is None
    assert "shares_outstanding" in result["graham"]["missing_inputs"]


def test_ev_multiples_use_market_cap_plus_debt_less_cash() -> None:
    v = {
        "revenue": 500.0,
        "operating_income": 150.0,
        "depreciation_amortization": 50.0,
        "long_term_debt": 200.0,
        "cash": 100.0,
        "cfo": 220.0,
        "capex": -20.0,
        "net_income": 100.0,
        "total_equity": 1000.0,
    }
    result = fa.valuation(v, {"price": 10.0, "shares_outstanding": 100.0, "market_cap": 1000.0})
    multiples = result["multiples"]
    assert result["market"]["enterprise_value"] == 1100.0
    assert multiples["ev_ebitda"]["value"] == 5.5
    assert multiples["ev_revenue"]["value"] == 2.2
    assert multiples["price_to_sales"]["value"] == 2.0
    assert multiples["fcf_yield"]["value"] == 0.2


def test_ev_multiples_name_missing_debt_instead_of_assuming_zero() -> None:
    v = {"revenue": 500.0, "operating_income": 150.0, "depreciation_amortization": 50.0, "cash": 100.0}
    result = fa.valuation(v, {"market_cap": 1000.0})
    assert result["multiples"]["ev_ebitda"]["value"] is None
    assert "long_term_debt" in result["multiples"]["ev_ebitda"]["missing_inputs"]


def test_valuation_without_market_snapshot_says_so() -> None:
    result = fa.valuation({"net_income": 1.0}, None)
    assert result["status"] == "provider_unavailable"
    assert "market_cap" in result["missing_inputs"]


# --------------------------------------------------------------------------- #
# Orchestration and payload
# --------------------------------------------------------------------------- #


def _sec_two_years() -> dict[str, pd.Series]:
    idx = pd.to_datetime([Y1, Y2])
    return {
        "revenue": pd.Series([100.0, 120.0], index=idx),
        "grossProfit": pd.Series([30.0, 48.0], index=idx),
        "operating_income": pd.Series([10.0, 15.0], index=idx),
        "net_income": pd.Series([5.0, 10.0], index=idx),
        "total_assets": pd.Series([100.0, 100.0], index=idx),
        "total_equity": pd.Series([45.0, 50.0], index=idx),
        "retainedEarningsAccumulatedDeficit": pd.Series([10.0, 20.0], index=idx),
        "total_liabilities": pd.Series([55.0, 50.0], index=idx),
        "assetsCurrent": pd.Series([30.0, 40.0], index=idx),
        "liabilitiesCurrent": pd.Series([20.0, 25.0], index=idx),
        "long_term_debt": pd.Series([30.0, 20.0], index=idx),
        "cash": pd.Series([8.0, 10.0], index=idx),
        "cfo": pd.Series([4.0, 14.0], index=idx),
        "capex": pd.Series([-3.0, -4.0], index=idx),
    }


def test_build_analytics_annual_produces_all_panels() -> None:
    series = fa.series_from_sec(_sec_two_years())
    out = fa.build_analytics(series, annual=True, market={"sector": "Industrials", "market_cap": 1000.0})
    assert out["latest_period_end"] == Y2
    assert out["prior_period_end"] == Y1
    assert out["scores"]["piotroski"]["status"] == "ok"
    assert out["scores"]["altman"]["status"] == "ok"
    assert out["scores"]["beneish"]["status"] == "unavailable"  # no receivables / PP&E / SG&A in this fixture
    assert out["trends"]["periods"] == [Y1, Y2]
    assert out["dupont"]["reconciles"] is True


def test_build_analytics_quarterly_marks_annual_scores_not_applicable() -> None:
    series = fa.series_from_sec(_sec_two_years())
    out = fa.build_analytics(series, annual=False, market=None)
    for name in ("altman", "piotroski", "beneish"):
        assert out["scores"][name]["status"] == "not_applicable"
        assert "annual" in out["scores"][name]["reason"]


def test_build_analytics_without_prior_year_is_unavailable_not_guessed() -> None:
    series = fa.series_from_sec({"revenue": _sec_two_years()["revenue"].iloc[-1:]})
    out = fa.build_analytics(series, annual=True, market=None)
    assert out["scores"]["piotroski"]["status"] == "unavailable"


def test_normalise_payload_carries_analytics_and_market_state() -> None:
    market = {"price": 25.0, "shares_outstanding": 50.0, "market_cap": 1250.0, "sector": "Industrials", "source": "yfinance refdata snapshot"}
    payload = _normalise_fa_payload("TST", "annual", "sec_edgar", sec_data=_sec_two_years(), market=market)
    assert payload["status"] == "ok"
    assert payload["trends"]["rows"]["net_income"] == [5.0, 10.0]
    assert payload["valuation"]["graham"]["value"] is not None
    assert payload["market_snapshot"]["source"] == "yfinance refdata snapshot"
    assert "dupont" in payload and "scores" in payload
    assert payload["field_dictionary"]["roic"].startswith("operating_income")


def test_normalise_payload_without_market_reports_unavailable_valuation() -> None:
    payload = _normalise_fa_payload("TST", "annual", "sec_edgar", sec_data=_sec_two_years(), market=None)
    assert payload["valuation"]["status"] == "provider_unavailable"
    assert payload["market_snapshot"] is None


class _Response:
    def __init__(self, raw: dict, market_cap: float | None = None) -> None:
        self.extras = {"raw": raw}
        self.market_cap = market_cap


def test_market_from_refdata_keeps_only_real_numbers() -> None:
    market = _market_from_refdata(_Response({"currentPrice": 25.0, "sharesOutstanding": 50, "sector": "Industrials"}))
    assert market is not None
    assert market["price"] == 25.0
    assert market["market_cap"] is None  # not invented from price times shares
    assert market["sector"] == "Industrials"


def test_market_from_refdata_ignores_non_snapshot_responses() -> None:
    assert _market_from_refdata({"income": pd.DataFrame()}) is None
    assert _market_from_refdata(None) is None
