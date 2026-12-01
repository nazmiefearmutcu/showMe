"""Pricing explorer: registry completeness, schema validation and the forty runners. No network."""

from __future__ import annotations

import math

import pytest

from showme.engine.functions.derivative import option_models as om
from showme.engine.functions.derivative.ovme import _bs_price
from showme.engine.services import pricing_explorer as pe

RETURNS = [((i * 37) % 101 - 50) / 5000.0 for i in range(300)]
BS_BASE = {"spot": 100.0, "strike": 100.0, "expiry": 1.0, "rate": 0.04, "dividend": 0.0, "vol": 0.2}
HESTON = {"spot": 100.0, "strike": 100.0, "expiry": 1.0, "rate": 0.04, "dividend": 0.0,
          "kappa": 2.0, "theta": 0.04, "xi": 0.4, "rho": -0.6, "v0": 0.04, "paths": 2000, "steps": 30, "seed": 1}
VASICEK = {"r0": 0.04, "a": 0.5, "b": 0.04, "sigma": 0.01}
CIR = {"r0": 0.04, "a": 0.5, "b": 0.04, "sigma": 0.1}

# One valid input set per endpoint. Every entry in the registry must have one.
SAMPLE: dict[str, dict] = {
    "bs_price": dict(BS_BASE),
    "bs_payoff_curve": dict(BS_BASE),
    "bs_greeks_curve": dict(BS_BASE),
    "bs_vol_sensitivity": {k: v for k, v in BS_BASE.items() if k != "vol"},
    "bs_implied_vol": {"spot": 100.0, "strike": 100.0, "expiry": 1.0, "rate": 0.04, "dividend": 0.0, "market_price": 10.45},
    "put_call_parity": {"spot": 100.0, "strike": 100.0, "expiry": 1.0, "rate": 0.04, "dividend": 0.0,
                        "call_price": 10.45, "put_price": 5.57},
    "black76_price": {"forward": 100.0, "strike": 100.0, "expiry": 1.0, "rate": 0.04, "vol": 0.2},
    "black76_greeks_curve": {"forward": 100.0, "strike": 100.0, "expiry": 1.0, "rate": 0.04, "vol": 0.2},
    "black76_implied_vol": {"forward": 100.0, "strike": 100.0, "expiry": 1.0, "rate": 0.04, "market_price": 9.0},
    "bachelier_price": {"forward": 100.0, "strike": 100.0, "expiry": 1.0, "rate": 0.04, "vol": 20.0},
    "bachelier_vol_sweep": {"forward": 100.0, "strike": 100.0, "expiry": 1.0, "rate": 0.04},
    "bachelier_implied_vol": {"forward": 100.0, "strike": 100.0, "expiry": 1.0, "rate": 0.04, "market_price": 8.0},
    "crr_binomial_price": {**BS_BASE, "steps": 100},
    "crr_early_premium_curve": {**BS_BASE, "option_type": "put", "steps": 60},
    "crr_convergence": {**BS_BASE, "max_steps": 100},
    "crr_exercise_boundary": {**BS_BASE, "option_type": "put", "steps": 60},
    "heston_mc_price": dict(HESTON),
    "heston_mc_greeks": dict(HESTON),
    "heston_strike_curve": dict(HESTON),
    "heston_vol_of_vol_sweep": {k: v for k, v in HESTON.items() if k != "xi"} | {"paths": 1000, "steps": 20},
    "sabr_point_vol": {"forward": 100.0, "expiry": 1.0, "alpha": 0.2, "beta": 0.5, "rho": -0.3, "nu": 0.4, "strike": 100.0},
    "sabr_smile": {"forward": 100.0, "expiry": 1.0, "alpha": 0.2, "beta": 0.5, "rho": -0.3, "nu": 0.4},
    "sabr_calibrate": {"forward": 100.0, "expiry": 1.0, "strikes": "80,90,100,110,120",
                       "vols": "0.3,0.27,0.25,0.26,0.28", "beta": 0.5},
    "vasicek_zero": {**VASICEK, "tau": 5.0},
    "vasicek_yield_curve": dict(VASICEK),
    "vasicek_dv01": {**VASICEK, "tau": 5.0},
    "cir_zero": {**CIR, "tau": 5.0},
    "cir_yield_curve": dict(CIR),
    "cir_dv01": {**CIR, "tau": 5.0},
    "rate_model_compare": dict(CIR),
    "cir_feller": {"a": 0.5, "b": 0.04, "sigma": 0.1},
    "var_parametric": {"returns": RETURNS, "confidence": 0.99, "horizon": 1},
    "var_historical": {"returns": RETURNS, "confidence": 0.99, "horizon": 1},
    "var_cornish_fisher": {"returns": RETURNS, "confidence": 0.99, "horizon": 1},
    "var_backtest": {"returns": RETURNS, "confidence": 0.99, "window": 100},
    "var_horizon_curve": {"returns": RETURNS, "confidence": 0.99},
    "var_confidence_curve": {"returns": RETURNS, "horizon": 1},
    "stress_scenarios": {},
    "stress_scenario_shocks": {"scenario": "GFC_2008"},
    "stress_apply": {"scenario": "GFC_2008", "equity": 100000.0, "bond": 50000.0},
}


def test_registry_has_forty_unique_endpoints_in_known_modules() -> None:
    ids = [e.id for e in pe.ENDPOINTS]
    assert len(ids) == 40
    assert len(set(ids)) == 40
    known = {mid for mid, _ in pe.MODULES}
    assert {e.module for e in pe.ENDPOINTS} <= known
    assert set(ids) == set(SAMPLE), "every endpoint needs a sample input set in this test"


def test_every_endpoint_declares_assumptions_source_and_schema() -> None:
    for e in pe.ENDPOINTS:
        assert e.assumptions, e.id
        assert e.source, e.id
        schema = e.schema()
        assert schema["id"] == e.id
        for p in schema["params"]:
            assert p["name"] and p["label"] and p["kind"] in {"number", "integer", "choice", "list"}


def test_catalogue_counts_match_registry() -> None:
    cat = pe.catalogue()
    assert cat["count"] == len(pe.ENDPOINTS) == len(cat["endpoints"])
    assert sum(m["count"] for m in cat["modules"]) == cat["count"]


@pytest.mark.parametrize("endpoint_id", sorted(SAMPLE))
def test_sample_inputs_run_ok_with_outputs_or_series(endpoint_id: str) -> None:
    res = pe.run_endpoint(endpoint_id, SAMPLE[endpoint_id])
    assert res["status"] == "ok", res
    assert res["errors"] == []
    assert res["assumptions"] and res["source"]
    assert res["as_of"]
    has_content = bool(res["outputs"]) or bool(res["rows"]) or bool(res["series"])
    assert has_content, endpoint_id
    for s in res["series"]:
        assert len(s["points"]) <= 200
    assert len(res["series"]) <= pe.SERIES_LIMIT


def test_validation_names_missing_unknown_and_out_of_range_inputs() -> None:
    res = pe.run_endpoint("bs_price", {"spot": 100, "strike": 100, "expiry": 1, "vol": 0.2, "bogus": 1})
    params = {e["param"] for e in res["errors"]}
    assert res["status"] == "input_error"
    assert "bogus" in params and "rate" not in params
    res = pe.run_endpoint("bs_price", {"spot": -5, "strike": 100, "expiry": 1, "vol": 0.2})
    assert res["status"] == "input_error" and res["errors"][0]["param"] == "spot"
    res = pe.run_endpoint("bs_price", {"spot": 100, "strike": 100, "expiry": 1, "vol": float("nan")})
    assert res["status"] == "input_error" and res["errors"][0]["param"] == "vol"
    res = pe.run_endpoint("bs_price", {"spot": 100, "strike": 100, "expiry": 1, "vol": True})
    assert res["status"] == "input_error"


def test_validation_rejects_fractional_integer_and_bad_choice() -> None:
    res = pe.run_endpoint("crr_binomial_price", {**BS_BASE, "steps": 10.5})
    assert res["status"] == "input_error" and res["errors"][0]["param"] == "steps"
    res = pe.run_endpoint("bs_price", {**BS_BASE, "option_type": "straddle"})
    assert res["status"] == "input_error" and res["errors"][0]["param"] == "option_type"


def test_list_inputs_refuse_non_numeric_and_too_short() -> None:
    res = pe.run_endpoint("var_historical", {"returns": "0.01, abc, 0.02", "confidence": 0.99, "horizon": 1})
    assert res["status"] == "input_error" and res["errors"][0]["param"] == "returns"
    res = pe.run_endpoint("var_historical", {"returns": "0.01", "confidence": 0.99, "horizon": 1})
    assert res["status"] == "input_error"


def test_unknown_endpoint_is_input_error() -> None:
    res = pe.run_endpoint("not_a_thing", {})
    assert res["status"] == "input_error"
    assert res["errors"][0]["param"] == "endpoint"


def test_bs_price_matches_closed_form_and_engine() -> None:
    res = pe.run_endpoint("bs_price", {"spot": 100, "strike": 100, "expiry": 1, "rate": 0.05, "vol": 0.2})
    assert res["status"] == "ok"
    assert res["outputs"]["price"] == pytest.approx(10.4506, abs=1e-3)
    engine = _bs_price(100.0, 100.0, 1.0, 0.05, 0.2, 0.0, True)["price"]
    assert res["outputs"]["price"] == pytest.approx(engine, rel=1e-12)


def test_put_call_parity_gap_is_zero_for_consistent_quotes() -> None:
    S, K, T, r = 100.0, 100.0, 1.0, 0.04
    c = _bs_price(S, K, T, r, 0.2, 0.0, True)["price"]
    p = _bs_price(S, K, T, r, 0.2, 0.0, False)["price"]
    res = pe.run_endpoint("put_call_parity", {"spot": S, "strike": K, "expiry": T, "rate": r, "call_price": c, "put_price": p})
    assert res["outputs"]["parity_gap"] == pytest.approx(0.0, abs=1e-9)


def test_implied_vol_recovers_input_volatility() -> None:
    price = _bs_price(100.0, 100.0, 1.0, 0.04, 0.3, 0.0, True)["price"]
    res = pe.run_endpoint("bs_implied_vol", {"spot": 100, "strike": 100, "expiry": 1, "rate": 0.04,
                                             "market_price": price})
    assert res["status"] == "ok"
    assert res["outputs"]["implied_vol"] == pytest.approx(0.3, abs=1e-6)


def test_black76_matches_engine_price() -> None:
    res = pe.run_endpoint("black76_price", {"forward": 100, "strike": 95, "expiry": 0.5, "rate": 0.03, "vol": 0.25})
    engine = om.black76(100.0, 95.0, 0.5, 0.03, 0.25, True)["price"]
    assert res["outputs"]["price"] == pytest.approx(engine)


def test_bachelier_price_matches_engine() -> None:
    res = pe.run_endpoint("bachelier_price", {"forward": 100, "strike": 105, "expiry": 2, "rate": 0.02, "vol": 15})
    engine = om.bachelier(100.0, 105.0, 2.0, 0.02, 15.0, True)["price"]
    assert res["outputs"]["price"] == pytest.approx(engine)


def test_american_put_carries_early_exercise_premium() -> None:
    res = pe.run_endpoint("crr_binomial_price", {**BS_BASE, "option_type": "put", "steps": 200, "rate": 0.08})
    assert res["status"] == "ok"
    assert res["outputs"]["early_exercise_premium"] > 0


def test_european_exercise_reports_no_premium_with_warning() -> None:
    res = pe.run_endpoint("crr_binomial_price", {**BS_BASE, "steps": 100, "exercise": "european"})
    assert res["outputs"]["early_exercise_premium"] is None
    assert res["warnings"]


def test_bs_payoff_curve_has_two_series_and_expiry_kink_at_strike() -> None:
    res = pe.run_endpoint("bs_payoff_curve", dict(BS_BASE))
    names = [s["name"] for s in res["series"]]
    assert "Payoff at expiry" in names
    payoff = next(s for s in res["series"] if s["name"] == "Payoff at expiry")["points"]
    at_strike = min(payoff, key=lambda p: abs(p[0] - 100.0))
    assert at_strike[1] == pytest.approx(0.0, abs=1.0)


def test_vasicek_zero_matches_closed_form_at_zero_volatility() -> None:
    # sigma -> 0: P = exp(-b tau - (r0 - b) B(tau)), B = (1 - exp(-a tau)) / a
    r0, a, b, tau = 0.05, 0.4, 0.03, 4.0
    big_b = (1 - math.exp(-a * tau)) / a
    expected = math.exp(-b * tau - (r0 - b) * big_b)
    res = pe.run_endpoint("vasicek_zero", {"r0": r0, "a": a, "b": b, "sigma": 1e-5, "tau": tau})
    assert res["outputs"]["zero_price"] == pytest.approx(expected, rel=1e-4)


def test_vasicek_dv01_is_positive_and_near_duration_times_price() -> None:
    res = pe.run_endpoint("vasicek_dv01", {**VASICEK, "tau": 5.0})
    assert res["outputs"]["dv01_per_100"] > 0
    # DV01 is about price * modified duration * 1e-4 * 100, so it is well below the price in value.
    assert res["outputs"]["dv01_per_100"] < res["outputs"]["price_per_100"]


def test_cir_yield_tends_to_short_rate_at_small_maturity() -> None:
    res = pe.run_endpoint("cir_zero", {"r0": 0.04, "a": 0.5, "b": 0.04, "sigma": 0.1, "tau": 1e-4})
    assert res["outputs"]["zero_yield"] == pytest.approx(0.04, abs=1e-3)


def test_cir_feller_warning_is_reported_when_violated() -> None:
    res = pe.run_endpoint("cir_zero", {"r0": 0.02, "a": 0.1, "b": 0.02, "sigma": 0.5, "tau": 2.0})
    assert res["status"] == "ok"
    assert any("Feller" in w for w in res["warnings"])
    feller = pe.run_endpoint("cir_feller", {"a": 0.1, "b": 0.02, "sigma": 0.5})
    assert feller["outputs"]["feller_satisfied"] is False


def test_var_parametric_is_positive_loss_and_historical_is_a_gap_when_short() -> None:
    res = pe.run_endpoint("var_parametric", {"returns": RETURNS, "confidence": 0.99, "horizon": 1})
    assert res["outputs"]["loss_pct_of_value"] > 0
    short = pe.run_endpoint("var_historical", {"returns": [0.01, -0.02, 0.005, -0.001], "confidence": 0.99, "horizon": 1})
    assert short["outputs"]["loss_pct_of_value"] is None
    assert short["warnings"]


def test_horizon_curve_gaps_are_none_not_zero() -> None:
    res = pe.run_endpoint("var_horizon_curve", {"returns": [0.01, -0.02, 0.005, -0.001, 0.002] * 4,
                                                "confidence": 0.99})
    hist = next(s for s in res["series"] if s["name"] == "Historical loss %")
    assert any(y is None for _, y in hist["points"])
    assert all(y != 0 for _, y in hist["points"] if y is not None)


def test_stress_apply_matches_exposures_and_pnl_sign() -> None:
    res = pe.run_endpoint("stress_apply", {"scenario": "GFC_2008", "equity": 100000, "bond": 0})
    assert res["status"] == "ok"
    assert res["outputs"]["exposure_before"] == pytest.approx(100000.0)
    assert res["outputs"]["pnl"] < 0


def test_stress_apply_needs_positive_exposure() -> None:
    res = pe.run_endpoint("stress_apply", {"scenario": "GFC_2008"})
    assert res["status"] == "input_error"


def test_boundary_row_without_maturity_is_a_gap_not_a_zero(monkeypatch) -> None:
    fake = {"boundary": [{"time_to_expiry": None, "spot": 100.0}, {"time_to_expiry": 0.5, "spot": 95.0}]}
    monkeypatch.setattr(pe.om, "crr_binomial", lambda *a, **k: fake)
    out = pe.run_endpoint("crr_exercise_boundary", {"spot": 100, "strike": 100, "expiry": 1, "vol": 0.2})
    assert out["status"] == "ok"
    assert out["series"][0]["points"] == [[0.5, 95.0]]
    assert out["rows"] == [{"time_to_expiry": 0.5, "exercise_spot": 95.0}]


def test_monte_carlo_work_cap_refuses_an_oversized_heston_sweep_by_name() -> None:
    out = pe.run_endpoint("heston_strike_curve", {
        "spot": 100, "strike": 100, "expiry": 1, "rate": 0.04, "dividend": 0,
        "kappa": 2, "theta": 0.04, "xi": 0.4, "rho": -0.6, "v0": 0.04,
        "paths": 200000, "steps": 500, "seed": 1,
    })
    assert out["status"] == "input_error"
    assert out["errors"][0]["param"] == "paths"
    assert "limit" in out["errors"][0]["message"]
    assert out["series"] == []


def test_sabr_calibrate_holds_the_entered_beta_fixed() -> None:
    # The runner's beta input is labelled "Beta (fixed)": the smile is fitted with it held, not refitted.
    strikes = [80.0, 90.0, 100.0, 110.0, 120.0]
    vols = [pe.sabr.sabr_vol(100.0, k, 1.0, 0.2, 0.3, -0.3, 0.4) for k in strikes]
    res = pe._sabr_calibrate_run({"forward": 100.0, "expiry": 1.0, "strikes": strikes, "vols": vols, "beta": 0.7})
    assert res["outputs"]["beta"] == pytest.approx(0.7)
    assert res["outputs"]["beta_fitted"] is False
