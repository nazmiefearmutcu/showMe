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


# ---------------------------------------------------------------------------
# Deal scanner: term extraction from recorded filing text, deal store, medians.
# Fixtures under tests/fixtures/mna are excerpts of the Dayforce filings for the
# Thoma Bravo merger (accession 0001193125-25-184632), recorded from EDGAR on
# 2026-11-30. No test touches the network.
# ---------------------------------------------------------------------------

import asyncio
import json
from pathlib import Path

import httpx


from showme.analytical import deal_parser as dp
from showme.analytical import deal_store as store_mod
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry

_FIX = Path(__file__).parent / "fixtures" / "mna"
_ACC = "0001193125-25-184632"
_BASE = "https://www.sec.gov/Archives/edgar/data/1725057/000119312525184632/"
_PR_URL = _BASE + "d949165dex991.htm"
_EX21_URL = _BASE + "d949165dex21.htm"
_K8_URL = _BASE + "d949165d8k.htm"


@pytest.fixture(autouse=True)
def _isolated_app_home(tmp_path, monkeypatch):
    """The deal store lives under the app state directory; keep tests out of it."""
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path / "home"))


def _fixture(name: str) -> str:
    return (_FIX / name).read_text(encoding="utf-8")


def _parse(text: str, url: str = "https://example.test/doc", label: str = "EX-99.1"):
    return dp.parse_deal_document(text, url=url, label=label)


# ---- parser: recorded press release (EX-99.1) ------------------------------

def test_press_release_states_price_premium_consideration_advisors_and_close():
    fields = _parse(_fixture("dayforce_pr_ex991.txt"), url=_PR_URL)
    assert fields["per_share_price"]["status"] == "parsed"
    assert fields["per_share_price"]["value"] == 70.0
    assert fields["premium"]["value"] == 0.32  # "a 32% Premium to the Unaffected Share Price"
    assert fields["premium"]["source_url"] == _PR_URL
    assert "32%" in fields["premium"]["quote"]
    assert fields["consideration"]["value"]["type"] == "cash"  # "all-cash transaction"
    assert fields["expected_close"]["value"] == "in early 2026"
    names = [a["name"] for a in fields["advisors"]["value"]]
    assert names == ["Evercore", "Goldman Sachs & Co. LLC", "J.P. Morgan Securities LLC"]
    assert fields["advisors"]["value"][0]["advises"] == "Dayforce"


def test_press_release_does_not_invent_an_unaffected_dollar_price_or_an_acquirer():
    fields = _parse(_fixture("dayforce_pr_ex991.txt"), url=_PR_URL)
    # The release states a 32% premium over the unaffected close but no dollar figure for it.
    assert fields["unaffected_price"]["status"] == "not_stated"
    assert fields["unaffected_price"]["value"] is None
    assert fields["acquirer"]["status"] == "not_stated"
    assert fields["breakup_fee"]["status"] == "not_stated"


# ---- parser: recorded merger agreement excerpt (EX-2.1) and 8-K ------------

def test_merger_agreement_excerpt_states_target_and_acquirer_from_defined_terms():
    fields = _parse(_fixture("dayforce_ex21_excerpt.txt"), url=_EX21_URL, label="EX-2.1")
    assert fields["target"]["value"] == "Dayforce, Inc."
    assert fields["acquirer"]["value"] == "Dawn Bidco, LLC"
    assert fields["target"]["source_url"] == _EX21_URL
    assert fields["premium"]["status"] == "not_stated"


def test_8k_states_per_share_cash_and_target_paid_breakup_fee_not_the_reverse_fee():
    fields = _parse(_fixture("dayforce_8k_excerpt.txt"), url=_K8_URL, label="8-K")
    assert fields["per_share_price"]["value"] == 70.0  # "$70.00 in cash"; the $0.01 par value is skipped
    # "termination fee of $351 million" is the target-paid fee; the $702 million reverse fee is not reported.
    assert fields["breakup_fee"]["value"] == 351_000_000.0
    assert fields["acquirer"]["value"] == "Dawn Bidco, LLC"


# ---- parser: rules that must hold on any text ------------------------------

def test_premium_is_never_computed_from_two_prices():
    text = ("Each share will be converted into the right to receive $10.00 in cash. "
            "The unaffected share price was $8.00 per share.")
    fields = _parse(text)
    assert fields["premium"]["status"] == "not_stated"
    assert fields["unaffected_price"]["value"] == 8.0


def test_par_value_is_not_taken_as_the_offer_price():
    text = ("Common Stock, par value $0.01 per share. "
            "Each share will be converted into the right to receive $25.00 in cash.")
    assert _parse(text)["per_share_price"]["value"] == 25.0


def test_reverse_termination_fee_alone_is_not_reported_as_breakup_fee():
    text = "Parent will pay the Company a reverse termination fee of $702 million in certain circumstances."
    assert _parse(text)["breakup_fee"]["status"] == "not_stated"


def test_mixed_consideration_takes_the_stated_percentages():
    text = "Stockholders may elect 60% in cash and 40% in shares of Parent common stock."
    assert _parse(text)["consideration"]["value"] == {"type": "mixed", "cash_pct": 0.6, "stock_pct": 0.4}


def test_text_without_deal_terms_is_entirely_not_stated():
    fields = _parse("The Company reported quarterly results and declared a dividend.")
    assert dp.field_summary(fields) == "not_stated"
    assert all(f["status"] == "not_stated" for f in fields.values())


def test_merge_keeps_the_first_document_that_states_a_field():
    a = _parse(_fixture("dayforce_ex21_excerpt.txt"), url=_EX21_URL, label="EX-2.1")
    b = _parse(_fixture("dayforce_pr_ex991.txt"), url=_PR_URL, label="EX-99.1")
    merged = dp.merge_field_sets([a, b])
    assert merged["target"]["source_url"] == _EX21_URL  # only the agreement states it
    assert merged["premium"]["source_url"] == _PR_URL  # only the release states it
    assert merged["per_share_price"]["value"] == 70.0


def test_html_to_text_unescapes_entities_and_drops_markup():
    raw = "<p>Dayforce&#8217;s&nbsp;stockholders <b>receive</b> US$70.00&#160;in cash.</p><script>x()</script>"
    text = dp.html_to_text(raw)
    assert "Dayforce's stockholders receive US$70.00 in cash." in text
    assert "x()" not in text


# ---- deal store and statistics ---------------------------------------------

def _deal_fields(premium=None, consideration=None, target=None):
    fields = _parse("")  # every field not_stated
    if premium is not None:
        fields["premium"] = {"status": "parsed", "value": premium, "source_url": "u", "document": "d", "quote": "q"}
    if consideration is not None:
        fields["consideration"] = {"status": "parsed",
                                   "value": {"type": consideration, "cash_pct": None, "stock_pct": None},
                                   "source_url": "u", "document": "d", "quote": "q"}
    if target is not None:
        fields["target"] = {"status": "parsed", "value": target, "source_url": "u", "document": "d", "quote": "q"}
    return fields


def _filing(accession):
    return {"accession": accession, "form": "8-K", "file_type": "EX-99.1", "url": None, "document_url": None}


def test_store_merges_documents_of_one_filing_into_one_deal():
    store = store_mod.empty_store()
    k1 = store_mod.upsert_deal(store, target="Dayforce, Inc.", accession="A-1",
                               fields=_deal_fields(target="Dayforce, Inc."), filing=_filing("A-1"),
                               industry="Software", industry_basis="SIC", now="2026-11-30T00:00:00+00:00")
    k2 = store_mod.upsert_deal(store, target=None, accession="A-1", fields=_deal_fields(premium=0.32),
                               filing=_filing("A-1"), industry="Software", industry_basis="SIC",
                               now="2026-11-30T00:00:00+00:00")
    assert k1 == k2
    deal = store["deals"][k1]
    assert deal["fields"]["premium"]["value"] == 0.32
    assert deal["fields"]["target"]["value"] == "Dayforce, Inc."
    assert len(deal["filings"]) == 1


def test_store_round_trip_and_unreadable_file_reads_as_empty_with_reason(tmp_path):
    path = tmp_path / "state" / "mna" / "deal_store.json"
    store = store_mod.empty_store()
    store_mod.upsert_deal(store, target="Acme Corp", accession="B-1", fields=_deal_fields(premium=0.25),
                          filing=_filing("B-1"), industry="Banks", industry_basis="SIC")
    store_mod.save_store(path, store)
    assert list(store_mod.load_store(path)["deals"]) == ["target:acme corp"]
    path.write_text("{not json", encoding="utf-8")
    broken = store_mod.load_store(path)
    assert broken["deals"] == {} and "could not be read" in broken["load_error"]
    assert store_mod.load_store(tmp_path / "absent.json")["deals"] == {}


def test_summary_medians_and_industry_groups_use_only_stated_premiums():
    store = store_mod.empty_store()
    rows = [
        ("A", "Software", 0.20, "cash"),
        ("B", "Software", 0.40, "stock"),
        ("C", "Software", None, "mixed"),
        ("D", "Banks", 0.30, None),
    ]
    for name, industry, premium, consideration in rows:
        store_mod.upsert_deal(store, target=name, accession=f"X-{name}",
                              fields=_deal_fields(premium=premium, consideration=consideration, target=name),
                              filing=_filing(f"X-{name}"), industry=industry, industry_basis="SIC")
    summary = store_mod.summarise(store["deals"].values())
    assert summary["deal_count"] == 4
    assert summary["premium"] == {"n": 3, "median": 0.3, "min": 0.2, "max": 0.4}
    assert summary["consideration_mix"] == {"cash": 1, "stock": 1, "mixed": 1, "not_stated": 1}
    software = next(g for g in summary["by_industry"] if g["industry"] == "Software")
    assert software["deal_count"] == 3 and software["premium_n"] == 2 and software["premium_median"] == 0.3
    banks = next(g for g in summary["by_industry"] if g["industry"] == "Banks")
    assert banks["premium_median"] == 0.3 and banks["consideration"]["not_stated"] == 1


def test_no_stated_premium_gives_no_median_not_zero():
    summary = store_mod.summarise([{"fields": _deal_fields(), "industry": "Software"}])
    assert summary["premium"]["median"] is None
    assert summary["by_industry"][0]["premium_median"] is None


# ---- deal scan handler (stubbed EDGAR; recorded text) ----------------------

class _StubEfts:
    def __init__(self, hits):
        self._hits = hits

    async def search(self, query, *, forms=None, start=None, end=None, limit=50, **_):
        return list(self._hits)


class _StubBodies:
    def __init__(self, docs, fail=()):
        self._docs = docs
        self._fail = set(fail)
        self.calls: list[str] = []

    async def document(self, url):
        self.calls.append(url)
        if url in self._fail:
            raise RuntimeError("boom")
        return {"url": url, "text": self._docs[url], "truncated": False, "bytes": len(self._docs[url])}


class _StubEdgar:
    def __init__(self, sic="Services-Prepackaged Software"):
        self._sic = sic

    async def submissions(self, cik):
        return {"cik": cik, "sicDescription": self._sic}


def _hit(document, file_type, form="8-K"):
    return {"company": "Dayforce, Inc.", "symbol": "DAY", "cik": "0001725057", "form": form,
            "filing_date": "2025-08-21", "accession": _ACC, "url": _BASE + "x-index.htm",
            "snippet": "Item 1.01 Entry into a Material Definitive Agreement.", "document": document,
            "document_url": _BASE + document, "file_type": file_type}


def _scan_hits():
    return [_hit("d949165dex21.htm", "EX-2.1"), _hit("d949165d8k.htm", "8-K"),
            _hit("d949165dex991.htm", "EX-99.1")]


def _docs():
    return {_EX21_URL: _fixture("dayforce_ex21_excerpt.txt"), _K8_URL: _fixture("dayforce_8k_excerpt.txt"),
            _PR_URL: _fixture("dayforce_pr_ex991.txt")}


def _run_scan(deps, **params):
    import showme.engine.functions.equity.mna  # noqa: F401  (registers MNA)

    cls = FunctionRegistry.get("MNA")
    return asyncio.run(cls(deps=deps).execute(None, analysis="deal_scan", **params))


def test_deal_scan_reads_documents_extracts_terms_stores_deal_and_medians():
    bodies = _StubBodies(_docs())
    deps = FunctionDeps(sec_efts=_StubEfts(_scan_hits()), sec_filing_bodies=bodies, sec_edgar=_StubEdgar())
    data = _run_scan(deps).data
    assert data["status"] == "ok"
    assert sorted(bodies.calls) == sorted([_EX21_URL, _K8_URL, _PR_URL])
    by_doc = {r["document"]: r for r in data["rows"]}
    assert by_doc["d949165dex991.htm"]["offer_premium"] == 0.32
    assert by_doc["d949165dex21.htm"]["target"] == "Dayforce, Inc."
    assert by_doc["d949165dex21.htm"]["fields"]["target"]["source_url"] == _EX21_URL
    assert by_doc["d949165dex21.htm"]["industry"] == "Services-Prepackaged Software"
    assert by_doc["d949165dex991.htm"]["fetch_status"] == "fetched"
    # The three documents are one filing, so they are one deal in the store.
    assert data["store"]["deal_count"] == 1
    assert data["premium_median"] == 0.32
    assert data["consideration_mix"]["cash"] == 1
    assert data["industry_medians"][0]["industry"] == "Services-Prepackaged Software"
    assert data["terms"]["parsed_rows"] == 3
    stored = json.loads(store_mod.store_path().read_text(encoding="utf-8"))
    assert len(stored["deals"]) == 1


def test_deal_scan_with_fetch_terms_off_reads_nothing_and_says_so():
    bodies = _StubBodies(_docs())
    deps = FunctionDeps(sec_efts=_StubEfts(_scan_hits()), sec_filing_bodies=bodies, sec_edgar=_StubEdgar())
    data = _run_scan(deps, fetch_terms=False).data
    assert bodies.calls == []
    assert all(r["fetch_status"] == "not_requested" for r in data["rows"])
    assert data["premium_median"] is None  # nothing stored, so no stated premium yet
    assert data["terms"]["fetch_requested"] is False


def test_deal_scan_one_failed_document_does_not_fail_the_scan():
    bodies = _StubBodies(_docs(), fail={_K8_URL})
    deps = FunctionDeps(sec_efts=_StubEfts(_scan_hits()), sec_filing_bodies=bodies, sec_edgar=_StubEdgar())
    data = _run_scan(deps).data
    by_doc = {r["document"]: r for r in data["rows"]}
    assert by_doc["d949165d8k.htm"]["fetch_status"].startswith("error: boom")
    assert by_doc["d949165d8k.htm"]["field_status"] == "not_fetched"
    assert by_doc["d949165dex991.htm"]["offer_premium"] == 0.32


def test_deal_scan_without_sic_source_files_deals_as_unclassified():
    deps = FunctionDeps(sec_efts=_StubEfts(_scan_hits()), sec_filing_bodies=_StubBodies(_docs()), sec_edgar=None)
    data = _run_scan(deps).data
    assert data["industry_medians"][0]["industry"] == "unclassified"


def test_deal_scan_without_body_reader_says_terms_were_not_fetched():
    data = _run_scan(FunctionDeps(sec_efts=_StubEfts(_scan_hits()))).data
    assert all(r["field_status"] == "not_fetched" for r in data["rows"])
    assert all("not configured" in r["fetch_status"] for r in data["rows"])


def test_efts_hits_carry_their_own_document_name_and_url(monkeypatch):
    from showme.engine.data_sources.equity.sec_efts_adapter import SECFullTextSearch

    body = {"hits": {"total": {"value": 1, "relation": "eq"}, "hits": [{
        "_id": f"{_ACC}:d949165dex21.htm", "_score": 2.0,
        "_source": {"ciks": ["0001725057"], "forms": ["8-K"], "file_date": "2025-08-21",
                    "display_names": ["Dayforce, Inc.  (DAY)  (CIK 0001725057)"], "file_type": "EX-2.1"},
        "highlight": {"text": ["merger"]}}]}}
    adapter = SECFullTextSearch()
    client = httpx.AsyncClient(transport=httpx.MockTransport(lambda request: httpx.Response(200, json=body)))

    async def _client():
        return client

    monkeypatch.setattr(adapter, "_client_", _client)
    hits = asyncio.run(adapter.search("agreement and plan of merger", forms=["8-K"], limit=5))
    assert hits[0]["document"] == "d949165dex21.htm"
    assert hits[0]["file_type"] == "EX-2.1"
    assert hits[0]["document_url"] == _EX21_URL
    assert hits[0]["accession"] == _ACC


def test_filing_body_reader_caps_the_read_and_refuses_other_hosts(monkeypatch):
    from showme.engine.core.base_data_source import DataSourceError
    from showme.engine.data_sources.equity import sec_filing_bodies as bodies_mod

    monkeypatch.setattr(bodies_mod, "MAX_BYTES", 120)
    big = b"<html><body>" + (b"<p>Stockholders receive $10.00 in cash per share.</p>" * 20) + b"</body></html>"
    reader = bodies_mod.SECFilingBodies(transport=httpx.MockTransport(lambda request: httpx.Response(200, content=big)))
    doc = asyncio.run(reader.document(_PR_URL))
    assert doc["truncated"] is True
    assert doc["bytes"] == 120
    with pytest.raises(DataSourceError):
        asyncio.run(reader.document("https://example.test/not-edgar.htm"))


def test_unreadable_deal_store_is_reported_and_never_overwritten():
    path = store_mod.store_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{not valid json", encoding="utf-8")
    deps = FunctionDeps(sec_efts=_StubEfts(_scan_hits()), sec_filing_bodies=_StubBodies(_docs()),
                        sec_edgar=_StubEdgar())
    data = _run_scan(deps).data
    assert path.read_text(encoding="utf-8") == "{not valid json"
    assert "could not be read" in data["store"]["load_error"]
    assert data["store"]["write_skipped"]
    assert data["store"]["updated"] is None


def test_all_cash_financing_phrase_is_not_reported_as_consideration():
    text = "Parent is an all-cash buyer with committed funds. The Company is the target."
    assert _parse(text)["consideration"]["status"] == "not_stated"
    deal = _parse("Each share will be converted into the right to receive $20.00 in an all-cash transaction "
                  "under the merger agreement.")
    assert deal["consideration"]["value"] == {"type": "cash", "cash_pct": 1.0, "stock_pct": 0.0}


def test_slow_filer_lookup_is_bounded_by_the_scan_budget(monkeypatch):
    import showme.engine.functions.equity.mna as mna_mod

    class _SlowEdgar:
        async def submissions(self, cik):
            await asyncio.sleep(30)
            return {}

    monkeypatch.setattr(mna_mod, "_SIC_BUDGET_S", 0.05)
    deps = FunctionDeps(sec_efts=_StubEfts(_scan_hits()), sec_filing_bodies=_StubBodies(_docs()),
                        sec_edgar=_SlowEdgar())
    data = _run_scan(deps).data
    assert data["industry_medians"][0]["industry"] == "unclassified"
    assert data["industry_medians"][0]["deal_count"] == 1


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
