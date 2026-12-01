"""Pure-maths tests for showme.analytical.alt (startup, LP returns, fees, real estate)."""

from __future__ import annotations

import pytest

from showme.analytical import alt
from showme.analytical.mna import InputError


# ---- Startup --------------------------------------------------------------

def test_vc_method_discounts_exit_at_target_return():
    r = alt.vc_method({"exit_value": 1000.0, "years_to_exit": 5, "target_return": 0.5,
                       "investment": 1.0, "retention": 0.8})
    roi = 1.5 ** 5
    assert r["post_money"] == pytest.approx(1000.0 * 0.8 / roi)
    assert r["pre_money"] == pytest.approx(r["post_money"] - 1.0)
    assert r["ownership_pct"] == pytest.approx(1.0 / r["post_money"])


def test_berkus_uses_standard_max_and_scores():
    r = alt.berkus({"berkus_scores": {f: 0.5 for f in alt.BERKUS_FACTORS}})
    # Units are $m across the module: the Berkus standard maximum is $500k = 0.5 $m.
    # (Previously this default was 500_000, which read as $500bn in $m units.)
    assert r["pre_money"] == pytest.approx(5 * 0.5 * 0.5)
    assert r["max_per_factor"] == 0.5


def test_berkus_all_full_scores_equal_two_and_a_half_million_dollars():
    r = alt.berkus({"berkus_scores": {f: 1.0 for f in alt.BERKUS_FACTORS}})
    assert r["pre_money"] == pytest.approx(2.5)


def test_berkus_rejects_non_positive_maximum():
    with pytest.raises(InputError):
        alt.berkus({"berkus_scores": {f: 1.0 for f in alt.BERKUS_FACTORS}, "max_per_factor": 0})


def test_berkus_missing_factor_is_insufficient_not_zero():
    r = alt.berkus({"berkus_scores": {"sound_idea": 1.0}})
    assert r["status"] == "insufficient_input"
    assert r["pre_money"] is None


def test_scorecard_requires_weights_to_sum_to_one():
    weights = {"team": 0.5, "size_of_opportunity": 0.5, "product": 0.0, "competitive_environment": 0.0,
               "marketing_sales": 0.0, "need_for_additional_investment": 0.0, "other": 0.1}
    ratings = {f: 1.0 for f in alt.SCORECARD_FACTORS}
    with pytest.raises(InputError, match="sum to 1"):
        alt.scorecard({"benchmark_pre_money": 1e6, "scorecard_weights": weights,
                       "scorecard_ratings": ratings})


def test_scorecard_scales_benchmark():
    weights = {"team": 0.2, "size_of_opportunity": 0.2, "product": 0.2,
               "competitive_environment": 0.1, "marketing_sales": 0.1,
               "need_for_additional_investment": 0.1, "other": 0.1}
    r = alt.scorecard({"benchmark_pre_money": 1e6, "scorecard_weights": weights,
                       "scorecard_ratings": {f: 1.1 for f in alt.SCORECARD_FACTORS}})
    assert r["pre_money"] == pytest.approx(1.1e6)


def test_first_chicago_probability_weighted_pv():
    r = alt.first_chicago({"target_return": 0.5, "investment": 1.0, "scenarios": [
        {"name": "win", "probability": 0.5, "exit_value": 1000.0, "years": 5},
        {"name": "loss", "probability": 0.5, "exit_value": 0.0, "years": 5},
    ]})
    assert r["post_money"] == pytest.approx(0.5 * 1000.0 / 1.5 ** 5)


def test_first_chicago_rejects_probabilities_not_summing_to_one():
    with pytest.raises(InputError, match="sum to 1"):
        alt.first_chicago({"target_return": 0.5, "scenarios": [
            {"probability": 0.4, "exit_value": 10, "years": 1}]})


def test_risk_factor_summation_adjusts_base():
    base = {"base_pre_money": 1e6, "risk_step": 250_000,
            "risk_ratings": {f: 1 for f in alt.RISK_FACTORS}}
    r = alt.risk_factor_summation(base)
    assert r["pre_money"] == pytest.approx(1e6 + 12 * 250_000)


def test_consensus_drops_methods_without_inputs():
    r = alt.startup_consensus({
        "berkus": {"berkus_scores": {f: 0.5 for f in alt.BERKUS_FACTORS}},
        "risk_factor": {"base_pre_money": 1e6, "risk_step": 250_000, "risk_ratings": {}},
    })
    used = r["consensus_pre_money"]
    assert used["methods_used"] == 1
    assert used["median"] == pytest.approx(1.25)  # $m: 5 x 0.5 x $0.5m Berkus max


# ---- Private capital -------------------------------------------------------

def test_private_capital_multiples_from_flows_and_nav():
    r = alt.private_capital({
        "cash_flows": [
            {"date": "2020-01-01", "amount": -100.0},
            {"date": "2022-01-01", "amount": 50.0},
        ],
        "nav": {"date": "2023-01-01", "value": 80.0},
    })
    assert r["paid_in"] == pytest.approx(100.0)
    assert r["tvpi_x"] == pytest.approx(1.3)
    assert r["dpi_x"] == pytest.approx(0.5)
    assert r["rvpi_x"] == pytest.approx(0.8)
    assert r["irr"] is not None and r["irr"] > 0


def test_private_capital_rejects_undated_flow():
    with pytest.raises(InputError, match="date"):
        alt.private_capital({"cash_flows": [{"amount": -100.0}]})


def test_private_capital_rejects_nav_before_last_flow():
    with pytest.raises(InputError, match="precede"):
        alt.private_capital({
            "cash_flows": [{"date": "2022-01-01", "amount": -100.0}],
            "nav": {"date": "2021-01-01", "value": 50.0},
        })


# ---- Hedge fund fees -------------------------------------------------------

def test_zero_fees_mean_zero_drag():
    r = alt.hedge_fund_fees({"monthly_returns": [0.01, -0.02, 0.03, 0.005],
                             "management_fee": 0.0, "performance_fee": 0.0, "risk_free_rate": 0.0})
    assert r["fee_drag"]["cagr"] == pytest.approx(0.0, abs=1e-12)
    assert r["short_history"] is True


def test_high_water_mark_blocks_double_charging_after_drawdown():
    r = alt.hedge_fund_fees({"monthly_returns": [0.10, -0.05, 0.10],
                             "management_fee": 0.0, "performance_fee": 0.2, "risk_free_rate": 0.0})
    # month 1 fee 0.02 (nav 1.08); month 2 no fee; month 3 fee 0.2*(1.1286-1.08)=0.00972
    assert r["total_performance_fees"] == pytest.approx(0.02 + 0.00972, abs=1e-6)


def test_fees_reduce_net_cagr():
    r = alt.hedge_fund_fees({"monthly_returns": [0.02] * 24,
                             "management_fee": 0.02, "performance_fee": 0.2, "risk_free_rate": 0.0})
    assert r["net"]["cagr"] < r["gross"]["cagr"]
    assert r["fee_drag"]["cagr"] > 0


def test_hedge_fund_rejects_non_numeric_return():
    with pytest.raises(InputError, match="not a number"):
        alt.hedge_fund_fees({"monthly_returns": ["abc"], "management_fee": 0.0,
                             "performance_fee": 0.0, "risk_free_rate": 0.0})


# ---- Real estate -----------------------------------------------------------

def _re(**over):
    p = {
        "purchase_price": 1_000_000.0,
        "rent_lines": [{"name": "Rent", "annual": 120_000.0}],
        "expense_lines": [{"name": "Opex", "annual": 30_000.0}],
        "vacancy_pct": 0.05,
        "hold_years": 10, "noi_growth": 0.0, "exit_cap_rate": 0.08, "discount_rate": 0.08,
        "sale_cost_pct": 0.0, "ltv": 0.0, "loan_rate": 0.05, "amortisation_years": 25,
        "closing_cost_pct": 0.02,
    }
    p.update(over)
    return p


def test_real_estate_noi_and_cap_rate():
    r = alt.real_estate(_re())
    assert r["noi"] == pytest.approx(84_000.0)
    assert r["going_in_cap_rate"] == pytest.approx(0.084)


def test_real_estate_dcf_matches_annuity_plus_reversion():
    r = alt.real_estate(_re())
    annuity = 84_000.0 * (1 - 1.08 ** -10) / 0.08
    reversion = 84_000.0 / 0.08 / 1.08 ** 10
    assert r["dcf_value"] == pytest.approx(annuity + reversion, rel=1e-9)


def test_real_estate_cash_on_cash_with_no_loan():
    r = alt.real_estate(_re())
    assert r["cash_on_cash_by_year"][0] == pytest.approx(84_000.0 / (1_000_000.0 * 1.02))


def test_real_estate_flags_negative_noi():
    r = alt.real_estate(_re(expense_lines=[{"name": "Opex", "annual": 200_000.0}]))
    assert r["noi"] < 0
    assert any("negative" in w for w in r["warnings"])


def test_real_estate_loan_amortises():
    r = alt.real_estate(_re(ltv=0.6))
    assert r["loan_amount"] == pytest.approx(600_000.0)
    assert r["schedule"][-1]["loan_balance"] < r["schedule"][0]["loan_balance"]


def test_startup_required_exit_uses_post_money_when_investment_given():
    consensus_inputs = {"berkus": {"berkus_scores": {f: 1.0 for f in alt.BERKUS_FACTORS}}}
    # Berkus at full score = 2.5 ($m) pre-money. Post = 2.5 + 1.0 investment = 3.5.
    r = alt.startup_consensus({**consensus_inputs,
                               "required_exit": {"exit_metric": 1.0, "target_return": 0.2,
                                                 "years_to_exit": 5, "investment": 1.0}})
    assert r["required_exit"]["required_exit_value"] == pytest.approx(3.5 * 1.2 ** 5)
    assert "post-money" in r["required_exit"]["basis"]


def test_startup_required_exit_without_investment_is_labelled_lower_bound():
    consensus_inputs = {"berkus": {"berkus_scores": {f: 1.0 for f in alt.BERKUS_FACTORS}}}
    r = alt.startup_consensus({**consensus_inputs,
                               "required_exit": {"exit_metric": 1.0, "target_return": 0.2,
                                                 "years_to_exit": 5}})
    assert r["required_exit"]["required_exit_value"] == pytest.approx(2.5 * 1.2 ** 5)
    assert "lower bound" in r["required_exit"]["basis"]


def test_startup_required_exit_retention_must_be_a_fraction():
    consensus_inputs = {"berkus": {"berkus_scores": {f: 1.0 for f in alt.BERKUS_FACTORS}}}
    with pytest.raises(InputError, match="retention"):
        alt.startup_consensus({**consensus_inputs,
                               "required_exit": {"exit_metric": 1.0, "target_return": 0.2,
                                                 "years_to_exit": 5, "retention": 1.5}})


# ---- Hedge fund: shared statistics with PERF -------------------------------

def test_hedge_fund_statistics_come_from_the_shared_return_stats_module():
    from showme.analytical import return_stats

    series = [0.012, 0.008, -0.015, 0.024, 0.011, 0.006, -0.007, 0.019, 0.009, 0.013, -0.004, 0.02]
    r = alt.hedge_fund_fees({"monthly_returns": series, "management_fee": 0.02,
                             "performance_fee": 0.20, "risk_free_rate": 0.01})
    # the ALTV gross block is exactly the shared series_stats of the same gross series
    shared = return_stats.series_stats(series, 0.01)
    for key in ("cagr", "volatility", "sharpe", "max_drawdown"):
        assert r["gross"][key] == pytest.approx(shared[key], rel=1e-12)
    assert not hasattr(alt, "_stats")


def test_hedge_fund_empty_or_single_series_gaps_are_not_zeros():
    from showme.analytical import return_stats

    single = return_stats.series_stats([0.05], 0.0)
    assert single["volatility"] is None and single["sharpe"] is None
    empty = return_stats.series_stats([], 0.0)
    assert all(v is None for v in empty.values())
