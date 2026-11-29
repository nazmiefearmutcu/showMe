"""Pure-maths tests for showme.analytical.mna (LBO, accretion, collars, synergies...)."""

from __future__ import annotations

from datetime import date

import pytest

from showme.analytical import mna
from showme.analytical.mna import InputError


def _lbo_params(**over):
    p = {
        "entry_ebitda": 100.0, "entry_multiple": 8.0, "exit_multiple": 8.0,
        "ebitda_growth": 0.05, "hold_years": 5, "tax_rate": 0.25,
        "da_pct_ebitda": 0.10, "capex_pct_ebitda": 0.10, "nwc_pct_ebitda_change": 0.10,
        "transaction_fee_pct": 0.02, "financing_fee_pct": 0.02, "min_cash": 5.0,
        "sweep_pct": 1.0,
        "tranches": [
            {"name": "Senior", "x_ebitda": 4.0, "rate": 0.07, "amort_pct": 0.05, "sweep": True},
            {"name": "Revolver", "amount": 0.0, "rate": 0.06, "amort_pct": 0.0,
             "revolver": True, "commitment": 50.0},
        ],
    }
    p.update(over)
    return p


# ---- XIRR -------------------------------------------------------------------

def test_xirr_one_year_doubling_path():
    irr = mna.xirr([(date(2020, 1, 1), -100.0), (date(2021, 1, 1), 121.0)])
    # 2020 is a leap year: 366 days over ACT/365 is 366/365 years.
    assert irr == pytest.approx(1.21 ** (365 / 366) - 1, abs=1e-6)


def test_xirr_none_without_sign_change():
    assert mna.xirr([(date(2020, 1, 1), -100.0), (date(2021, 1, 1), -5.0)]) is None


# ---- LBO --------------------------------------------------------------------

def test_lbo_sources_and_uses_balance():
    r = mna.lbo(_lbo_params())
    # EV 800 + txn fee 16 + financing fee 8 (2% of 400 debt) + min cash 5 = 829
    assert r["total_uses"] == pytest.approx(829.0)
    assert r["debt_at_close"] == pytest.approx(400.0)
    assert r["sponsor_equity"] == pytest.approx(429.0)
    assert sum(v for k, v in r["sources"].items()) == pytest.approx(r["total_uses"])


def test_lbo_sweep_reduces_senior_and_returns_are_consistent():
    r = mna.lbo(_lbo_params())
    senior_start = 400.0
    last = r["schedule"][-1]
    assert last["debt_balances"]["Senior"] < senior_start
    assert r["returns"]["moic_x"] == pytest.approx(
        r["exit"]["exit_equity_value"] / r["sponsor_equity"])
    assert r["returns"]["irr"] == pytest.approx(r["returns"]["moic_x"] ** (1 / 5) - 1)


def test_lbo_requires_explicit_rate():
    bad = _lbo_params(tranches=[{"name": "Senior", "x_ebitda": 4, "amort_pct": 0.05}])
    with pytest.raises(InputError, match="rate"):
        mna.lbo(bad)


def test_lbo_requires_tax_rate_no_silent_default():
    p = _lbo_params()
    del p["tax_rate"]
    with pytest.raises(InputError, match="tax_rate"):
        mna.lbo(p)


def test_lbo_flags_negative_free_cash_and_uses_revolver():
    # Very high interest forces the revolver to fund the shortfall.
    p = _lbo_params(tranches=[
        {"name": "Senior", "x_ebitda": 7.0, "rate": 0.20, "amort_pct": 0.0, "sweep": True},
        {"name": "Revolver", "amount": 0.0, "rate": 0.06, "amort_pct": 0.0,
         "revolver": True, "commitment": 5.0},
    ])
    r = mna.lbo(p)
    assert any(s["revolver_draw"] > 0 for s in r["schedule"])
    assert any("shortfall" in w or "does not cover interest" in w for w in r["warnings"])


def test_lbo_sensitivity_grid_shape_and_monotonicity():
    s = mna.lbo_sensitivity(_lbo_params(), [7.0, 8.0, 9.0], [7.0, 8.0])
    assert len(s["irr"]) == 2 and len(s["irr"][0]) == 3
    # Paying a higher entry multiple lowers IRR at a fixed exit multiple.
    row = s["irr"][1]
    assert row[0] > row[1] > row[2]


# ---- Accretion / dilution --------------------------------------------------

def _acc_params(**over):
    p = {
        "acquirer_price": 50.0, "acquirer_shares": 100.0, "acquirer_net_income": 300.0,
        "target_net_income": 60.0, "target_shares": 40.0, "target_unaffected_price": 30.0,
        "offer_premium_pct": 0.25, "cash_pct": 0.5, "debt_share_of_cash": 1.0,
        "debt_rate": 0.05, "cash_yield": 0.02, "tax_rate": 0.25, "transaction_fee_pct": 0.0,
        "run_rate_synergies": 0.0, "synergy_phase_in_pct": 1.0, "incremental_da": 0.0,
    }
    p.update(over)
    return p


def test_accretion_all_debt_cash_mix_is_dilutive():
    r = mna.accretion_dilution(_acc_params())
    assert r["consideration"]["new_shares_issued"] == pytest.approx(15.0)
    assert r["pro_forma_eps"] == pytest.approx(331.875 / 115.0)
    assert r["accretive"] is False
    assert r["accretion_dilution_pct"] == pytest.approx(331.875 / 115.0 / 3.0 - 1)


def test_accretion_breakeven_synergies_pre_tax():
    r = mna.accretion_dilution(_acc_params())
    # need 345 after-tax NI; have 331.875 -> 13.125 after tax -> 17.5 pre tax
    assert r["breakeven_synergies_pre_tax"] == pytest.approx(17.5)


def test_accretion_requires_offer_or_premium():
    p = _acc_params()
    del p["offer_premium_pct"]
    with pytest.raises(InputError, match="offer_price"):
        mna.accretion_dilution(p)


def test_accretion_projection_has_one_row_per_year():
    rows = mna.accretion_projection({**_acc_params(), "acquirer_ni_growth": 0.0,
                                     "target_ni_growth": 0.0, "synergy_ramp": [0.5, 1.0]}, 2)
    assert [r["year"] for r in rows] == [1, 2]
    assert rows[0]["synergy_ramp"] == 0.5


# ---- Exchange ratio and collars --------------------------------------------

def test_fixed_ratio_collar_clamps_value_outside_band():
    p = {"structure": "fixed_ratio_collar", "acquirer_reference_price": 50.0,
         "offer_price": 40.0, "target_unaffected_price": 30.0, "collar_band_pct": 0.10}
    r = mna.exchange_ratio(p)
    assert r["exchange_ratio_at_reference"] == pytest.approx(0.8)
    assert r["collar"]["low_acquirer_price"] == pytest.approx(45.0)
    # At 40 the price is below the band, so the value is pinned at the 45 edge: 0.8 * 45 = 36
    payoff = {row["acquirer_price"]: row["value_per_target_share"] for row in r["payoff"]}
    assert payoff[40.0] == pytest.approx(36.0)


def test_fixed_value_collar_ratio_fixed_at_edges():
    p = {"structure": "fixed_value_collar", "acquirer_reference_price": 50.0,
         "offer_value_per_share": 40.0, "target_unaffected_price": 30.0, "collar_band_pct": 0.10}
    r = mna.exchange_ratio(p)
    payoff = {row["acquirer_price"]: row["value_per_target_share"] for row in r["payoff"]}
    assert payoff[50.0] == pytest.approx(40.0)
    assert payoff[40.0] == pytest.approx(40.0 / 45.0 * 40.0)
    assert payoff[60.0] == pytest.approx(40.0 / 55.0 * 60.0)


def test_collar_requires_band():
    with pytest.raises(InputError, match="collar_band_pct"):
        mna.exchange_ratio({"structure": "fixed_ratio_collar", "acquirer_reference_price": 50,
                            "offer_price": 40, "target_unaffected_price": 30})


def test_ownership_split_sums_to_one():
    o = mna.ownership_split({"acquirer_shares": 100.0, "target_shares": 40.0}, 0.8)
    assert o["new_shares_issued"] == pytest.approx(32.0)
    assert o["acquirer_holders_pct"] + o["target_holders_pct"] == pytest.approx(1.0)


def test_contribution_missing_side_is_gap_not_zero():
    c = mna.contribution({"acquirer_revenue": 100.0, "target_revenue": 300.0})
    assert c["revenue"]["target_pct"] == pytest.approx(0.75)
    assert c["net_income"] == {"acquirer_pct": None, "target_pct": None}


def test_contingent_value_discounts_probability_weighted_tiers():
    cv = mna.contingent_value([{"name": "milestone", "amount": 100.0, "probability": 0.5,
                                "years": 2.0, "discount_rate": 0.1}])
    assert cv["total_pv"] == pytest.approx(50.0 / 1.21)


# ---- Synergies ------------------------------------------------------------

def test_synergy_npv_with_ramp_integration_and_terminal():
    p = {
        "horizon_years": 2, "tax_rate": 0.0, "discount_rate": 0.1, "terminal_growth": 0.0,
        "cost_synergies": [{"name": "headcount", "run_rate": 10.0, "probability": 1.0, "ramp": [0.5, 1.0]}],
        "integration_costs": [5.0, 0.0],
        "premium_paid": 50.0,
    }
    r = mna.synergies(p)
    # year1 = 5 - 5 = 0; year2 = 10; TV = 10 / 0.1 / 1.1^2
    expected = 10 / 1.1 ** 2 + (10 / 0.1) / 1.1 ** 2
    assert r["npv_total"] == pytest.approx(expected)
    assert r["npv_to_premium_ratio"] == pytest.approx(expected / 50.0)


def test_synergy_probability_scales_value():
    base = {"horizon_years": 1, "tax_rate": 0.0, "discount_rate": 0.1, "terminal_growth": 0.0,
            "cost_synergies": [{"name": "a", "run_rate": 10.0, "probability": 1.0, "ramp": [1.0]}]}
    half = {**base, "cost_synergies": [{"name": "a", "run_rate": 10.0, "probability": 0.5, "ramp": [1.0]}]}
    assert mna.synergies(half)["npv_explicit"] == pytest.approx(mna.synergies(base)["npv_explicit"] / 2)


# ---- Premium, process, football field --------------------------------------

def test_offer_premium_against_references_and_benchmark():
    r = mna.offer_premium({"offer_price": 40.0, "price_1d": 32.0, "price_4w_avg": 35.0,
                           "price_52w_high": 50.0, "benchmark_premiums": [0.2, 0.3, 0.4]})
    assert r["premiums"]["one_day_prior"] == pytest.approx(0.25)
    assert r["premiums"]["week52_high"] == pytest.approx(-0.2)
    assert r["benchmark"]["median"] == pytest.approx(0.3)


def test_missing_reference_price_is_null_not_zero():
    r = mna.offer_premium({"offer_price": 40.0, "price_1d": 32.0})
    assert r["premiums"]["four_week_average"] is None


def test_process_scorecard_excludes_unknown_items():
    r = mna.process_scorecard({"process": {
        "market_check": {"answer": "yes", "evidence": "10-K"},
        "special_committee": {"answer": "yes"},
        "independent_advisor": {"answer": "no"},
        "negotiation": {"answer": "unknown"},
        "timing": {"answer": "unknown"},
    }})
    assert r["passes"] == 2 and r["fails"] == 1 and r["unknown"] == 2
    assert r["score"] == pytest.approx(2 / 3)


def test_football_field_marks_insufficient_method_as_gap():
    r = mna.football_field({"current_price": 35.0, "methods": [
        {"name": "DCF", "low": 30.0, "high": 45.0},
        {"name": "LBO", "low": None, "high": None, "reason": "no exit inputs"},
    ]})
    assert r["methods_used"] == 1
    assert r["rows"][1]["status"] == "insufficient_input"
    assert r["summary"]["low"] == 30.0 and r["summary"]["high"] == 45.0


# ---- Monte Carlo ----------------------------------------------------------

def _mc(seed: int):
    return {
        "base_revenue": 1000.0, "years": 5, "growth_mean": 0.05, "growth_sd": 0.02,
        "margin_mean": 0.2, "margin_sd": 0.02, "reinvestment_rate": 0.3, "tax_rate": 0.25,
        "discount_rate": 0.09, "terminal_growth": 0.02, "net_debt": 500.0,
        "shares_outstanding": 100.0, "seed": seed, "samples": 5000,
    }


def test_monte_carlo_is_reproducible_with_seed():
    a = mna.monte_carlo_valuation(_mc(7))
    b = mna.monte_carlo_valuation(_mc(7))
    assert a["per_share_percentiles"] == b["per_share_percentiles"]
    assert a["seed"] == 7 and a["samples"] == 5000


def test_monte_carlo_percentiles_are_ordered_and_labelled():
    r = mna.monte_carlo_valuation(_mc(11))
    p = r["per_share_percentiles"]
    assert p["p5"] <= p["p25"] <= p["p50"] <= p["p75"] <= p["p95"]
    assert "simulation" in r["labelled"].lower()


def test_monte_carlo_rejects_discount_below_terminal_growth():
    bad = _mc(1) | {"discount_rate": 0.01, "terminal_growth": 0.02}
    with pytest.raises(InputError, match="discount_rate"):
        mna.monte_carlo_valuation(bad)


# ---- review fixes -----------------------------------------------------------

def test_lbo_rejects_non_positive_sensitivity_multiple_instead_of_negative_grid():
    # A grid step below zero must not produce an IRR; the override is refused.
    with pytest.raises(InputError, match="multiples must be positive"):
        mna.lbo(_lbo_params(), entry_multiple=-0.5)
    grid = mna.lbo_sensitivity(_lbo_params(), [-0.5, 8.0], [8.0])
    assert grid["irr"][0][0] is None
    assert grid["irr"][0][1] is not None


def test_accretion_projection_year_one_matches_headline_when_phase_in_is_partial():
    p = _acc_params(run_rate_synergies=20.0, synergy_phase_in_pct=0.5, tax_rate=0.25)
    headline = mna.accretion_dilution(p)["accretion_dilution_pct"]
    rows = mna.accretion_projection({**p, "acquirer_ni_growth": 0.0, "target_ni_growth": 0.0}, 1)
    assert rows[0]["accretion_dilution_pct"] == pytest.approx(headline)


def test_accretion_projection_explicit_ramp_overrides_phase_in():
    p = _acc_params(run_rate_synergies=20.0, synergy_phase_in_pct=0.5)
    rows = mna.accretion_projection({**p, "acquirer_ni_growth": 0.0, "target_ni_growth": 0.0,
                                     "synergy_ramp": [1.0]}, 1)
    assert rows[0]["synergy_ramp"] == 1.0


def test_synergy_ramp_text_is_input_error_naming_item():
    p = {"horizon_years": 3, "tax_rate": 0.25, "discount_rate": 0.1, "terminal_growth": 0.0,
         "cost_synergies": [{"name": "Procurement", "run_rate": 10, "probability": 1,
                             "ramp": ["half", 1]}]}
    with pytest.raises(InputError, match="Procurement"):
        mna.synergies(p)


def test_synergy_ramp_outside_unit_interval_is_rejected():
    p = {"horizon_years": 2, "tax_rate": 0.25, "discount_rate": 0.1, "terminal_growth": 0.0,
         "cost_synergies": [{"name": "x", "run_rate": 10, "probability": 1, "ramp": [1.5]}]}
    with pytest.raises(InputError, match="fraction"):
        mna.synergies(p)


def test_process_scorecard_non_object_item_is_input_error():
    with pytest.raises(InputError, match="market_check"):
        mna.process_scorecard({"process": {"market_check": "yes"}})


def test_offer_premium_rejects_negative_reference_price():
    with pytest.raises(InputError, match="price_1d"):
        mna.offer_premium({"offer_price": 40.0, "price_1d": -30.0})


def test_monte_carlo_growth_below_minus_one_gives_finite_nonnegative_revenue_path():
    r = mna.monte_carlo_valuation(_mc(7) | {"growth_mean": -0.9, "growth_sd": 0.6})
    assert all(v == v for v in r["per_share_percentiles"].values())  # no NaN
    assert r["per_share_percentiles"]["p5"] <= r["per_share_percentiles"]["p95"]


# ---- football field: DCF reverse bound, LBO band (w4-resear02) ------------------

from showme.analytical.fcfe_paths import growth_path, reverse_bounds, value_per_share_paths  # noqa: E402
from showme.engine.functions.equity import dcf as dcf_engine  # noqa: E402


def test_reverse_bound_is_the_dcf_forward_path_at_the_growth_limits():
    kw = dict(fcfe=1.0e9, years=5, g_terminal=0.025, wacc=0.09, shares=1.0e9)
    b = dcf_engine.dcf_reverse_bounds(**kw)
    assert b["low_growth"] == -0.20 and b["high_growth"] == 0.60
    low_direct, _ = dcf_engine._value_per_share(-0.20, fade=False, **kw)
    high_direct, _ = dcf_engine._value_per_share(0.60, fade=False, **kw)
    assert b["low_value"] == pytest.approx(low_direct)
    assert b["high_value"] == pytest.approx(high_direct)
    assert b["low_value"] < b["high_value"]
    # The fcfe_paths helper and the DCF engine share one arithmetic.
    shared = reverse_bounds(fcfe=1.0e9, years=5, g_terminal=0.025, discount_rate=0.09, shares=1.0e9)
    assert shared["high_value"] == pytest.approx(b["high_value"])


def test_football_field_adds_reverse_dcf_row_from_the_bound():
    bounds = dcf_engine.dcf_reverse_bounds(fcfe=1.0e9, years=5, g_terminal=0.025, wacc=0.09, shares=1.0e9)
    r = mna.football_field({"methods": [{"name": "DCFS", "low": 30.0, "high": 40.0}]},
                           reverse_bounds={"low_value": bounds["low_value"], "high_value": bounds["high_value"]})
    rev = [row for row in r["rows"] if row["method"].startswith("Reverse DCF")][0]
    assert rev["status"] == "ok" and rev["source"] == "dcf_path"
    assert rev["low"] == pytest.approx(bounds["low_value"])
    assert rev["high"] == pytest.approx(bounds["high_value"])
    assert r["methods_total"] == 2 and r["methods_used"] == 2


def test_football_field_reverse_bound_gap_carries_its_reason():
    r = mna.football_field({"methods": [{"name": "DCFS", "low": 30.0, "high": 40.0}]},
                           reverse_bounds={"reason": "the starting FCFE is not positive."})
    rev = [row for row in r["rows"] if row["method"].startswith("Reverse DCF")][0]
    assert rev["status"] == "insufficient_input"
    assert "not positive" in rev["reason"]


def test_football_field_with_only_computed_rows_needs_no_user_methods():
    r = mna.football_field({}, reverse_bounds={"low_value": 20.0, "high_value": 60.0})
    assert r["methods_total"] == 1 and r["summary"]["low"] == 20.0


def test_lbo_price_range_solves_entry_multiple_for_the_target_irrs():
    p = _lbo_params(hold_years=5)
    r = mna.lbo_price_range(p, shares=10.0, net_debt=50.0, irr_low=0.20, irr_high=0.25)
    assert r["status"] == "ok"
    # Each solved entry multiple reproduces its target IRR on the LBO model.
    assert mna.lbo(p, entry_multiple=r["entry_multiple_low"])["returns"]["irr"] == pytest.approx(0.25, abs=1e-4)
    assert mna.lbo(p, entry_multiple=r["entry_multiple_high"])["returns"]["irr"] == pytest.approx(0.20, abs=1e-4)
    # Per share: (EV at the entry multiple - net debt) / shares.
    ebitda = p["entry_ebitda"]
    assert r["low"] == pytest.approx((r["entry_multiple_low"] * ebitda - 50.0) / 10.0)
    assert r["low"] < r["high"]


def test_lbo_price_range_reports_unreachable_band_as_gap():
    p = _lbo_params(ebitda_growth=0.0, exit_multiple=0.5)
    r = mna.lbo_price_range(p, shares=10.0, net_debt=0.0, irr_low=0.20, irr_high=0.25)
    assert r["status"] == "insufficient_input"
    assert "not reached" in r["reason"]


def test_lbo_range_row_in_football_field_is_gap_when_not_ok():
    r = mna.football_field({}, lbo_range={"status": "insufficient_input", "reason": "no shares"})
    assert r["rows"][0]["status"] == "insufficient_input" and r["rows"][0]["reason"] == "no shares"


# ---- Monte Carlo on the DCF path ----------------------------------------------

def test_monte_carlo_without_dispersion_equals_the_dcf_per_share_value():
    p = _mc(3) | {"growth_sd": 0.0, "margin_sd": 0.0, "net_debt": 0.0}
    r = mna.monte_carlo_valuation(p)
    fcfe0 = p["base_revenue"] * p["margin_mean"] * (1 - p["tax_rate"]) * (1 - p["reinvestment_rate"])
    expected, _ = dcf_engine._value_per_share(
        p["growth_mean"], fcfe=fcfe0, years=p["years"], g_terminal=p["terminal_growth"],
        wacc=p["discount_rate"], shares=p["shares_outstanding"], fade=False)
    for v in r["per_share_percentiles"].values():
        assert v == pytest.approx(expected, rel=1e-9)
    assert "value_per_share_paths" in r["valuation_path"]


def test_monte_carlo_percentile_band_is_reproducible_by_seed_and_sample_size():
    a = mna.monte_carlo_valuation(_mc(21))
    b = mna.monte_carlo_valuation(_mc(21))
    assert a == b
    assert a["seed"] == 21 and a["samples"] == 5000


# ---- premium / multiple regression --------------------------------------------

def _deal_rows(n: int):
    rows = []
    for i in range(n):
        mult = 8.0 + (i % 7) * 1.5
        year = 2015 + (i % 9)
        premium = 0.10 + 0.02 * mult + 0.005 * (year - 2015)
        rows.append({"premium": premium, "multiple": mult, "year": year})
    return rows


def test_regression_recovers_exact_coefficients_on_fixture_rows():
    r = mna.deal_regression({"rows": _deal_rows(20), "target": "premium"})
    assert r["status"] == "ok"
    est = {c["term"]: c["estimate"] for c in r["coefficients"]}
    assert est["multiple"] == pytest.approx(0.02, abs=1e-9)
    assert est["year"] == pytest.approx(0.005, abs=1e-9)
    assert r["r_squared"] == pytest.approx(1.0)


def test_regression_is_insufficient_below_the_row_threshold():
    r = mna.deal_regression({"rows": _deal_rows(mna.REGRESSION_MIN_ROWS - 1)})
    assert r["status"] == "insufficient_data"
    assert r["coefficients"] is None and r["rows_used"] == mna.REGRESSION_MIN_ROWS - 1


def test_regression_excludes_incomplete_rows_and_counts_them():
    rows = _deal_rows(10) + [{"premium": None, "multiple": 9.0, "year": 2019}, {"multiple": 9.0}]
    r = mna.deal_regression({"rows": rows, "target": "premium"})
    assert r["rows_used"] == 10 and r["rows_excluded"] == 2


def test_regression_flags_collinear_regressors():
    rows = [{"premium": 0.2 + 0.01 * i, "multiple": 10.0 + i, "year": 2020} for i in range(10)]
    r = mna.deal_regression({"rows": rows})
    assert r["status"] == "collinear"


def test_regression_target_multiple_uses_premium_and_year():
    r = mna.deal_regression({"rows": _deal_rows(12), "target": "multiple"})
    assert r["regressors"] == ["premium", "year"]


def test_regression_rejects_unknown_target():
    with pytest.raises(InputError, match="target"):
        mna.deal_regression({"rows": [], "target": "ebitda"})


def test_fcfe_paths_growth_fade_reaches_terminal_rate_in_last_year():
    path = growth_path(0.10, 5, 0.02, True)
    assert path[-1] == pytest.approx(0.02)
    res = value_per_share_paths(100.0, path, g_terminal=0.02, discount_rate=0.08, shares=10.0)
    assert float(res["per_share"]) > 0
