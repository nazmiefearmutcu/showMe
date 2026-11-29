"""Sector KPIs: pure maths, the SECTOR handler (sector routing, not_applicable, sourcing) and registration.

The yfinance reference adapter is faked; no network is used.
"""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest

from showme.analytical import sector_kpi as k
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.equity.des_overview import VERDICT_THRESHOLDS

AAPL = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)


class _Yf:
    def __init__(self, raw: dict | None, error: Exception | None = None) -> None:
        self._raw = raw
        self._error = error

    async def fetch(self, request):
        if self._error is not None:
            raise self._error
        return SimpleNamespace(extras={"raw": self._raw or {}}, shares_outstanding=None)


def _run(deps: FunctionDeps, **params):
    import showme.engine.functions.equity.sector_kpi  # noqa: F401

    cls = FunctionRegistry.get("SECTOR")
    return asyncio.run(cls(deps).execute(AAPL, **params))


SOFTWARE = {"sector": "Technology", "industry": "Software - Infrastructure", "currentPrice": 100.0,
            "sharesOutstanding": 1.0e9, "revenueGrowth": 0.22, "ebitdaMargins": 0.25}
BANK = {"sector": "Financial Services", "industry": "Banks - Regional", "currentPrice": 40.0,
        "sharesOutstanding": 2.0e9}
INSURER = {"sector": "Financial Services", "industry": "Insurance - Life", "currentPrice": 60.0,
           "sharesOutstanding": 5.0e8}
BIOTECH = {"sector": "Healthcare", "industry": "Biotechnology", "currentPrice": 12.0,
           "sharesOutstanding": 1.0e8}


# ---- pure maths ----------------------------------------------------------------

def test_p_tbv_deducts_intangibles_from_book():
    r = k.p_tbv(price=40.0, book_equity=8.0e9, intangibles=2.0e9, shares=2.0e9)
    assert r["status"] == "ok"
    assert r["inputs"]["tangible_book_per_share"] == pytest.approx(3.0)
    assert r["value"] == pytest.approx(40.0 / 3.0)


def test_p_tbv_names_missing_inputs_and_never_zeroes_them():
    r = k.p_tbv(price=40.0, book_equity=None, intangibles=0.0, shares=2.0e9)
    assert r["status"] == "insufficient_input" and r["value"] is None
    assert r["missing"] == ["book_equity"]


def test_p_tbv_negative_tangible_book_is_not_meaningful():
    r = k.p_tbv(price=40.0, book_equity=1.0e9, intangibles=3.0e9, shares=2.0e9)
    assert r["status"] == "not_meaningful" and r["value"] is None


def test_efficiency_ratio_is_expense_over_revenue():
    r = k.efficiency_ratio(non_interest_expense=6.0e9, revenue=10.0e9)
    assert r["value"] == pytest.approx(0.6)
    assert k.efficiency_ratio(non_interest_expense=1.0, revenue=0.0)["status"] == "not_meaningful"


def test_insurer_pb_uses_book_value_per_share():
    r = k.insurer_pb(price=60.0, book_equity=1.0e10, shares=5.0e8)
    assert r["inputs"]["book_value_per_share"] == pytest.approx(20.0)
    assert r["value"] == pytest.approx(3.0)


def test_rule_of_40_threshold_matches_des_overview():
    assert k.RULE_OF_40_THRESHOLD == VERDICT_THRESHOLDS["rule_of_40"]
    r = k.rule_of_40(revenue_growth=0.22, margin=0.25)
    assert r["value"] == pytest.approx(0.47)
    assert r["inputs"]["passes"] is True
    assert k.rule_of_40(revenue_growth=0.10, margin=0.15)["inputs"]["passes"] is False


def test_ltv_cac_from_arr_churn_and_acquisition_spend():
    r = k.ltv_cac(arr=12.0e6, customers=1000, churn=0.10, gross_margin=0.80, sm_spend=4.0e6,
                  new_customers=500)
    # ARPA 12,000; LTV = 12,000 * 0.8 / 0.10 = 96,000; CAC = 4.0e6 / 500 = 8,000.
    assert r["inputs"]["ltv"] == pytest.approx(96000.0)
    assert r["inputs"]["cac"] == pytest.approx(8000.0)
    assert r["value"] == pytest.approx(12.0)


def test_ltv_cac_rejects_zero_churn_as_an_input_gap():
    r = k.ltv_cac(arr=1.0, customers=1.0, churn=0.0, gross_margin=0.8, sm_spend=1.0, new_customers=1.0)
    assert r["status"] == "insufficient_input" and r["value"] is None


def test_biotech_pipeline_sums_risk_adjusted_npvs_and_names_missing_assets():
    r = k.biotech_pipeline(assets=[{"name": "A", "risk_adjusted_npv": 120.0},
                                   {"name": "B", "risk_adjusted_npv": 80.0}], shares=1.0e8)
    assert r["value"] == pytest.approx(200.0)
    assert r["inputs"]["per_share"] == pytest.approx(2e-6)
    bad = k.biotech_pipeline(assets=[{"name": "A", "risk_adjusted_npv": 1.0}, {"name": "Lead"}])
    assert bad["status"] == "insufficient_input" and bad["missing"] == ["Lead"]
    assert k.biotech_pipeline(assets=[])["status"] == "insufficient_input"


# ---- handler: routing, not_applicable, sector_unknown, sourcing ------------------

def test_sector_kpi_is_registered():
    import showme.engine.functions.equity.sector_kpi  # noqa: F401

    assert FunctionRegistry.get("SECTOR") is not None
    assert "SECTOR" in FunctionRegistry.codes()
    assert "\n" not in FunctionRegistry.get("SECTOR").description


def test_bank_price_to_tangible_book_uses_sourced_price_and_shares():
    res = _run(FunctionDeps(yfinance=_Yf(BANK)), kpi="p_tbv", book_equity=8.0e9, intangibles=2.0e9)
    assert res.data["status"] == "ok"
    assert res.data["sector"]["kind"] == "banks"
    assert res.data["input_sources"]["price"] == "yfinance"
    assert res.data["input_sources"]["shares_outstanding"] == "yfinance"
    assert res.data["input_sources"]["book_equity"] == "user"
    assert res.data["value"] == pytest.approx(40.0 / (6.0e9 / 2.0e9))


def test_user_price_overrides_the_provider_quote():
    res = _run(FunctionDeps(yfinance=_Yf(BANK)), kpi="p_tbv", price=30.0, book_equity=8.0e9,
               intangibles=2.0e9)
    assert res.data["inputs"]["price"] == 30.0
    assert res.data["input_sources"]["price"] == "user"


def test_bank_kpi_on_a_software_issuer_is_not_applicable_naming_the_sector():
    res = _run(FunctionDeps(yfinance=_Yf(SOFTWARE)), kpi="p_tbv", book_equity=1.0, intangibles=0.0)
    assert res.data["status"] == "not_applicable"
    assert res.data["value"] is None
    assert "bank" in res.data["reason"] and "software" in res.data["reason"]


def test_insurer_pb_is_not_applicable_to_a_bank():
    res = _run(FunctionDeps(yfinance=_Yf(BANK)), kpi="insurer_pb", book_equity=1.0e10)
    assert res.data["status"] == "not_applicable"


def test_insurer_pb_routes_to_insurers_with_a_sector_override_when_provider_is_silent():
    res = _run(FunctionDeps(yfinance=_Yf({})), kpi="insurer_pb", book_equity=1.0e10, price=60.0,
               shares_outstanding=5.0e8, sector="Financial Services", industry="Insurance - Life")
    assert res.data["sector"]["source"] == "user_override"
    assert res.data["status"] == "ok"
    assert res.data["value"] == pytest.approx(3.0)


def test_rule_of_40_sources_growth_and_margin_from_the_provider_snapshot():
    res = _run(FunctionDeps(yfinance=_Yf(SOFTWARE)), kpi="rule_of_40")
    assert res.data["status"] == "ok"
    assert res.data["value"] == pytest.approx(0.47)
    assert res.data["input_sources"]["revenue_growth"] == "yfinance"
    assert res.data["inputs"]["passes"] is True


def test_ltv_cac_handler_names_missing_user_inputs():
    res = _run(FunctionDeps(yfinance=_Yf(SOFTWARE)), kpi="ltv_cac", arr=1.0e6, customers=100)
    assert res.data["status"] == "insufficient_input"
    assert "annual_churn" in res.data["missing"]


def test_biotech_pipeline_handler_takes_json_assets():
    assets = json.dumps([{"name": "Lead drug", "risk_adjusted_npv": 300.0}])
    res = _run(FunctionDeps(yfinance=_Yf(BIOTECH)), kpi="biotech_pipeline", assets=assets)
    assert res.data["status"] == "ok"
    assert res.data["value"] == pytest.approx(300.0)
    assert res.data["inputs"]["per_share"] == pytest.approx(3e-6)


def test_biotech_pipeline_handler_reports_invalid_json_as_input_error():
    res = _run(FunctionDeps(yfinance=_Yf(BIOTECH)), kpi="biotech_pipeline", assets="{not json")
    assert res.data["status"] == "input_error"
    assert "JSON" in res.data["reason"]


def test_undetermined_sector_is_sector_unknown_not_a_guess():
    res = _run(FunctionDeps(yfinance=_Yf({})), kpi="p_tbv", price=40.0, shares_outstanding=2.0e9,
               book_equity=8.0e9, intangibles=0.0)
    assert res.data["status"] == "sector_unknown"
    assert res.data["value"] is None
    assert "sector could not be determined" in res.data["reason"]


def test_provider_outage_is_named_in_the_sector_unknown_reason():
    res = _run(FunctionDeps(yfinance=_Yf(None, error=RuntimeError("timeout"))), kpi="rule_of_40",
               revenue_growth=0.2, margin=0.3)
    assert res.data["status"] == "sector_unknown"
    assert "timeout" in res.data["reason"]


def test_unknown_kpi_is_input_error_listing_valid_names():
    res = _run(FunctionDeps(yfinance=_Yf(SOFTWARE)), kpi="roe")
    assert res.data["status"] == "input_error"
    assert "p_tbv" in res.data["reason"]
