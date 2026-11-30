"""DCFS seeded percentile band and the MNA football-field / regression dispatch (handler level).

Network is never touched: no yfinance adapter is wired, and the caller supplies FCFE, shares and rate.
"""

from __future__ import annotations

import asyncio
import json

import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.core.instrument import AssetClass, Instrument

AAPL = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)


def _dcfs():
    import showme.engine.functions.equity.dcfs  # noqa: F401

    return FunctionRegistry.get("DCFS")


def _mna():
    import showme.engine.functions.equity.mna  # noqa: F401

    return FunctionRegistry.get("MNA")


def _band(**over):
    params = {"wacc": 0.09, "fcfe": 1.0e10, "shares_outstanding": 1.0e9, "years": 5,
              "growth_rate": 0.08, "grid_width": 3}
    params.update(over)
    return asyncio.run(_dcfs()(FunctionDeps()).execute(AAPL, **params))


# ---- DCFS simulation band -------------------------------------------------------

def test_dcfs_is_registered_and_its_band_is_labelled_as_simulation():
    assert _dcfs() is not None
    res = _band(mc_seed=7, mc_samples=400, mc_growth_sd=0.03)
    sim = res.data["simulation"]
    assert sim["status"] == "ok"
    assert "simulation" in sim["label"].lower()
    assert sim["seed"] == 7 and sim["samples"] == 400
    assert sim["growth_sd"] == 0.03 and sim["growth_sd_source"] == "input"
    assert len(sim["samples_per_share"]) == 400


def test_dcfs_band_defaults_are_reported_not_hidden():
    sim = _band(mc_samples=100).data["simulation"]
    assert sim["seed"] == 42 and sim["growth_sd"] == 0.02 and sim["growth_sd_source"] == "default"


def test_dcfs_band_is_reproducible_for_the_same_seed_and_inputs():
    a = _band(mc_seed=11, mc_samples=300).data["simulation"]
    b = _band(mc_seed=11, mc_samples=300).data["simulation"]
    assert a["percentiles"] == b["percentiles"]
    p = a["percentiles"]
    assert p["p5"] <= p["p25"] <= p["p50"] <= p["p75"] <= p["p95"]


def test_dcfs_band_without_dispersion_equals_the_base_fair_value():
    res = _band(mc_growth_sd=0.0, mc_samples=50)
    base = res.data["base_fair_value"]
    sim = res.data["simulation"]
    assert sim["status"] == "ok"
    assert sim["percentiles"]["p50"] == pytest.approx(base, rel=1e-9)


def test_dcfs_band_is_not_applicable_when_starting_fcfe_is_negative():
    res = _band(fcfe=-5.0e8, mc_samples=50)
    sim = res.data["simulation"]
    assert sim["status"] == "not_applicable"
    assert sim["percentiles"] is None and sim["samples_per_share"] is None


def test_dcfs_band_rejects_out_of_range_sample_count_as_input_error():
    sim = _band(mc_samples=50000).data["simulation"]
    assert sim["status"] == "input_error"


# ---- MNA handler: football field with reverse DCF and LBO ----------------------

_LBO_PAYLOAD = {
    "entry_ebitda": 100.0, "entry_multiple": 8.0, "exit_multiple": 8.0, "ebitda_growth": 0.05,
    "hold_years": 5, "tax_rate": 0.25, "da_pct_ebitda": 0.10, "capex_pct_ebitda": 0.10,
    "nwc_pct_ebitda_change": 0.10, "transaction_fee_pct": 0.02, "financing_fee_pct": 0.02,
    "min_cash": 5.0, "sweep_pct": 1.0,
    "tranches": [{"name": "Senior", "x_ebitda": 4.0, "rate": 0.07, "amort_pct": 0.05, "sweep": True},
                 {"name": "Revolver", "amount": 0.0, "rate": 0.06, "amort_pct": 0.0,
                  "revolver": True, "commitment": 50.0}],
}


def _football(payload):
    return asyncio.run(_mna()().execute(None, analysis="football_field", payload=json.dumps(payload)))


def test_football_field_adds_reverse_dcf_row_from_dcf_inputs():
    res = _football({
        "current_price": 40.0,
        "methods": [{"name": "DCFS sensitivity", "low": 30.0, "high": 45.0}],
        "reverse_dcf": {"fcfe": 1.0e9, "years": 5, "terminal_growth": 0.025,
                        "discount_rate": 0.09, "shares_outstanding": 1.0e9},
    })
    assert res.data["status"] == "ok"
    rows = res.data["result"]["rows"]
    rev = [r for r in rows if r["method"].startswith("Reverse DCF")][0]
    assert rev["status"] == "ok" and rev["source"] == "dcf_path"
    assert rev["low"] < rev["high"]
    assert res.data["result"]["methods_total"] == 2


def test_football_field_reverse_dcf_with_negative_fcfe_is_a_gap_with_reason():
    res = _football({
        "methods": [{"name": "DCFS sensitivity", "low": 30.0, "high": 45.0}],
        "reverse_dcf": {"fcfe": -1.0e9, "years": 5, "terminal_growth": 0.025,
                        "discount_rate": 0.09, "shares_outstanding": 1.0e9},
    })
    rev = [r for r in res.data["result"]["rows"] if r["method"].startswith("Reverse DCF")][0]
    assert rev["status"] == "insufficient_input"
    assert "not positive" in rev["reason"]


def test_football_field_reverse_dcf_missing_discount_rate_is_named():
    res = _football({
        "methods": [{"name": "x", "low": 1.0, "high": 2.0}],
        "reverse_dcf": {"fcfe": 1.0e9, "years": 5, "terminal_growth": 0.025, "shares_outstanding": 1.0e9},
    })
    rev = [r for r in res.data["result"]["rows"] if r["method"].startswith("Reverse DCF")][0]
    assert rev["status"] == "insufficient_input"
    assert "discount_rate" in rev["reason"]


def test_football_field_lbo_band_uses_the_lbo_inputs_and_target_irrs():
    res = _football({
        "methods": [{"name": "x", "low": 1.0, "high": 2.0}],
        "lbo": {"payload": _LBO_PAYLOAD, "shares_outstanding": 10.0, "existing_net_debt": 50.0,
                "target_irr_low": 0.20, "target_irr_high": 0.25},
    })
    row = [r for r in res.data["result"]["rows"] if r["method"].startswith("LBO")][0]
    assert row["status"] == "ok" and row["low"] < row["high"]


def test_football_field_lbo_without_shares_is_a_gap_naming_the_field():
    res = _football({
        "methods": [{"name": "x", "low": 1.0, "high": 2.0}],
        "lbo": {"payload": _LBO_PAYLOAD, "existing_net_debt": 50.0,
                "target_irr_low": 0.20, "target_irr_high": 0.25},
    })
    row = [r for r in res.data["result"]["rows"] if r["method"].startswith("LBO")][0]
    assert row["status"] == "insufficient_input"
    assert "shares_outstanding" in row["reason"]


# ---- MNA handler: regression --------------------------------------------------

def test_mna_regression_analysis_reports_insufficient_data_for_few_rows():
    res = asyncio.run(_mna()().execute(None, analysis="regression",
                                       payload=json.dumps({"rows": [{"premium": 0.3, "multiple": 9.0, "year": 2020}]})))
    assert res.data["status"] == "ok"
    assert res.data["result"]["status"] == "insufficient_data"
    assert res.data["result"]["required_rows"] == 8


def test_mna_regression_is_listed_as_an_analysis():
    from showme.engine.functions.equity.mna import ANALYSES

    assert "regression" in ANALYSES
