"""OVME pricing models and implied volatility: Black-76, Bachelier, American tree, IV solver.

Network-free. Values are checked against closed forms, put-call parity,
finite-difference Greeks and round trips (price -> implied vol -> price).
"""

from __future__ import annotations

import asyncio
import math
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
ENGINE = ROOT / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

from showme.engine.functions.derivative import option_models as om  # noqa: E402
from showme.engine.functions.derivative.ovme import (  # noqa: E402
    OVMEFunction,
    _bs_price,
    _MODEL_LABELS,
)


def _run(**params):
    fn = OVMEFunction()
    return asyncio.run(fn.execute(instrument=None, **params))


# ── Black-76 ───────────────────────────────────────────────────────────


def test_black76_atm_call_matches_closed_form() -> None:
    # d1 = 0.1, d2 = -0.1 for F = K = 100, sigma = 0.2, T = 1.
    expected = math.exp(-0.05) * 100 * (om.n_cdf(0.1) - om.n_cdf(-0.1))
    res = om.black76(100.0, 100.0, 1.0, 0.05, 0.2, is_call=True)
    assert abs(res["price"] - expected) < 1e-9
    assert abs(res["price"] - 7.5769) < 1e-3


def test_black76_put_call_parity_holds() -> None:
    call = om.black76(105.0, 100.0, 0.5, 0.03, 0.25, is_call=True)["price"]
    put = om.black76(105.0, 100.0, 0.5, 0.03, 0.25, is_call=False)["price"]
    discount = math.exp(-0.03 * 0.5)
    assert abs((call - put) - discount * (105.0 - 100.0)) < 1e-10


def test_black76_greeks_match_finite_differences() -> None:
    F, K, T, r, sig = 98.0, 100.0, 0.75, 0.04, 0.3
    h = 1e-4
    res = om.black76(F, K, T, r, sig, is_call=True)
    fd_delta = (om.black76(F + h, K, T, r, sig, True)["price"] - om.black76(F - h, K, T, r, sig, True)["price"]) / (2 * h)
    fd_vega = (om.black76(F, K, T, r, sig + h, True)["price"] - om.black76(F, K, T, r, sig - h, True)["price"]) / (2 * h) / 100
    fd_theta = (om.black76(F, K, T - h, r, sig, True)["price"] - om.black76(F, K, T + h, r, sig, True)["price"]) / (2 * h) / 365
    assert abs(res["delta"] - fd_delta) < 1e-6
    assert abs(res["vega"] - fd_vega) < 1e-6
    assert abs(res["theta"] - fd_theta) < 1e-6


def test_black76_put_delta_is_negative_and_bounded() -> None:
    res = om.black76(90.0, 100.0, 1.0, 0.02, 0.25, is_call=False)
    assert -1.0 < res["delta"] < 0.0


def test_black76_invalid_forward_is_an_explicit_error() -> None:
    res = om.black76(0.0, 100.0, 1.0, 0.02, 0.25, is_call=True)
    assert res["error"] and "invalid_inputs" in res["error"]
    assert math.isnan(res["price"])


# ── Bachelier ──────────────────────────────────────────────────────────


def test_bachelier_atm_price_has_closed_form() -> None:
    # At the money the normal price is e^(-rT) * sigma * sqrt(T) / sqrt(2*pi).
    res = om.bachelier(100.0, 100.0, 1.0, 0.0, 10.0, is_call=True)
    assert abs(res["price"] - 10.0 / math.sqrt(2 * math.pi)) < 1e-9


def test_bachelier_put_call_parity_holds() -> None:
    call = om.bachelier(102.0, 100.0, 0.4, 0.01, 8.0, is_call=True)["price"]
    put = om.bachelier(102.0, 100.0, 0.4, 0.01, 8.0, is_call=False)["price"]
    assert abs((call - put) - math.exp(-0.01 * 0.4) * (102.0 - 100.0)) < 1e-10


def test_bachelier_greeks_match_finite_differences() -> None:
    F, K, T, r, sig = 101.0, 100.0, 0.5, 0.02, 9.0
    h = 1e-4
    res = om.bachelier(F, K, T, r, sig, is_call=True)
    fd_delta = (om.bachelier(F + h, K, T, r, sig, True)["price"] - om.bachelier(F - h, K, T, r, sig, True)["price"]) / (2 * h)
    fd_vega = (om.bachelier(F, K, T, r, sig + h, True)["price"] - om.bachelier(F, K, T, r, sig - h, True)["price"]) / (2 * h) / 100
    assert abs(res["delta"] - fd_delta) < 1e-6
    assert abs(res["vega"] - fd_vega) < 1e-6


# ── American binomial ──────────────────────────────────────────────────


def test_american_put_is_worth_more_than_european_and_near_known_value() -> None:
    # S = K = 100, T = 1, r = 5%, sigma = 20%: the American put is about 6.09.
    amer = om.crr_binomial(100.0, 100.0, 1.0, 0.05, 0.2, 0.0, is_call=False, steps=400)
    euro = om.binomial_price(100.0, 100.0, 1.0, 0.05, 0.2, 0.0, False, steps=400, american=False)
    bsm = _bs_price(100.0, 100.0, 1.0, 0.05, 0.2, 0.0, False)["price"]
    assert amer["price"] > euro + 0.4
    assert abs(euro - bsm) < 0.01
    assert 6.0 < amer["price"] < 6.2


def test_american_call_without_dividend_equals_european() -> None:
    amer = om.binomial_price(100.0, 90.0, 1.0, 0.05, 0.25, 0.0, True, steps=200, american=True)
    euro = om.binomial_price(100.0, 90.0, 1.0, 0.05, 0.25, 0.0, True, steps=200, american=False)
    assert abs(amer - euro) < 1e-9


def test_american_put_boundary_lies_below_the_strike() -> None:
    res = om.crr_binomial(100.0, 100.0, 1.0, 0.05, 0.2, 0.0, is_call=False, steps=200)
    spots = [row["spot"] for row in res["boundary"] if row["spot"] is not None]
    assert spots, "an American put has an early-exercise boundary"
    assert all(spot < 100.0 for spot in spots)
    times = [row["time_to_expiry"] for row in res["boundary"]]
    assert times == sorted(times)


def test_american_tree_greeks_are_consistent_with_finite_differences() -> None:
    res = om.crr_binomial(100.0, 100.0, 1.0, 0.05, 0.2, 0.0, is_call=False, steps=300)
    h = 0.5
    up = om.binomial_price(100.0 + h, 100.0, 1.0, 0.05, 0.2, 0.0, False, steps=300)
    dn = om.binomial_price(100.0 - h, 100.0, 1.0, 0.05, 0.2, 0.0, False, steps=300)
    assert abs(res["delta"] - (up - dn) / (2 * h)) < 0.02
    assert -1.0 <= res["delta"] <= 0.0


def test_american_tree_rejects_a_probability_outside_unit_interval() -> None:
    # A huge rate with a tiny sigma makes the tree probability leave [0, 1].
    res = om.crr_binomial(100.0, 100.0, 1.0, 0.9, 0.01, 0.0, is_call=True, steps=10)
    assert res["error"] is not None
    assert math.isnan(res["price"])


# ── implied volatility ─────────────────────────────────────────────────


def test_implied_vol_round_trips_a_black_scholes_price_with_newton() -> None:
    F, K, T, r = 100.0, 105.0, 0.5, 0.02
    target = om.black76(F, K, T, r, 0.27, is_call=True)["price"]
    solved = om.implied_vol(
        target,
        lambda s: om.black76(F, K, T, r, s, True)["price"],
        lower_bound=math.exp(-r * T) * max(F - K, 0.0),
        upper_bound=math.exp(-r * T) * F,
        vega_fn=lambda s: om.black76(F, K, T, r, s, True)["vega"] * 100,
        guess=0.3,
    )
    assert solved["converged"] is True
    assert solved["method"] == "newton"
    assert abs(solved["vol"] - 0.27) < 1e-8


def test_implied_vol_falls_back_to_bisection_without_vega() -> None:
    target = _bs_price(100.0, 100.0, 0.25, 0.01, 0.4, 0.0, True)["price"]
    solved = om.implied_vol(
        target,
        lambda s: _bs_price(100.0, 100.0, 0.25, 0.01, s, 0.0, True)["price"],
        lower_bound=0.0,
        upper_bound=100.0,
    )
    assert solved["converged"] is True
    assert solved["method"] == "bisection"
    assert abs(solved["vol"] - 0.4) < 1e-7


def test_implied_vol_reports_price_below_intrinsic_as_no_solution() -> None:
    # Deep in the money call: a price under the discounted intrinsic has no solution.
    solved = om.implied_vol(
        5.0,
        lambda s: om.black76(150.0, 100.0, 1.0, 0.05, s, True)["price"],
        lower_bound=math.exp(-0.05) * 50.0,
        upper_bound=math.exp(-0.05) * 150.0,
    )
    assert solved["converged"] is False
    assert "lower bound" in solved["reason"]
    assert solved["vol"] is None


def test_implied_vol_reports_price_above_upper_bound_as_no_solution() -> None:
    solved = om.implied_vol(
        200.0,
        lambda s: om.black76(100.0, 100.0, 1.0, 0.0, s, True)["price"],
        lower_bound=0.0,
        upper_bound=100.0,
    )
    assert solved["converged"] is False
    assert "upper bound" in solved["reason"]


def test_implied_vol_round_trips_an_american_put() -> None:
    target = om.binomial_price(100.0, 100.0, 1.0, 0.05, 0.3, 0.0, False, steps=150)
    solved = om.implied_vol(
        target,
        lambda s: om.binomial_price(100.0, 100.0, 1.0, 0.05, s, 0.0, False, steps=150),
        lower_bound=0.0,
        upper_bound=100.0,
    )
    assert solved["converged"] is True
    assert abs(solved["vol"] - 0.3) < 1e-6


# ── OVME handler: honest states and model dispatch ─────────────────────


def test_unknown_model_is_refused_not_priced_as_bsm() -> None:
    res = _run(model="vasicek", spot=100, strike=100, years_to_expiry=0.5, vol=0.2)
    assert res.data["status"] == "input_error"
    assert "vasicek" in res.data["reason"]
    assert res.data["rows"] == []


def test_black76_needs_a_forward_price() -> None:
    res = _run(model="black76", strike=100, years_to_expiry=0.5, vol=0.2)
    assert res.data["status"] == "needs_input"
    assert "forward" in res.data["missing_inputs"]


def test_black76_prices_from_the_forward_and_says_so() -> None:
    res = _run(model="black76", forward=100, strike=100, years_to_expiry=1, vol=0.2, rate=0.05)
    assert res.data["status"] == "ok"
    assert res.data["underlying_label"] == "forward"
    assert abs(res.data["price"] - 7.5769) < 1e-3


def test_bachelier_uses_absolute_vol_and_the_spot_carry_forward() -> None:
    res = _run(model="bachelier", spot=100, strike=100, years_to_expiry=1, vol=10.0, rate=0.0, div_yield=0.0)
    assert res.data["status"] == "ok"
    assert res.data["forward_source"] == "spot_carry"
    assert abs(res.data["price"] - 10.0 / math.sqrt(2 * math.pi)) < 1e-6


def test_american_reports_boundary_and_tree_convergence() -> None:
    res = _run(model="american", spot=100, strike=100, years_to_expiry=1, vol=0.2, rate=0.05,
               div_yield=0, type="PUT", steps=200)
    assert res.data["status"] == "ok"
    outputs = res.data["model_outputs"]
    assert outputs["tree_steps"] == 200
    assert outputs["early_exercise_premium"] > 0
    assert abs(outputs["tree_convergence_error"]) < 0.05
    assert len(outputs["boundary"]) > 0


def test_american_steps_outside_range_is_an_input_error() -> None:
    res = _run(model="american", spot=100, strike=100, years_to_expiry=1, vol=0.2, steps=5000)
    assert res.data["status"] == "input_error"


def test_implied_vol_mode_solves_and_prices_greeks_at_the_solved_vol() -> None:
    market = _bs_price(100.0, 100.0, 0.5, 0.03, 0.22, 0.0, True)["price"]
    res = _run(mode="implied_vol", model="bsm", spot=100, strike=100, years_to_expiry=0.5,
               market_price=market, rate=0.03, type="CALL")
    assert res.data["status"] == "ok"
    assert res.data["implied_vol"]["converged"] is True
    assert abs(res.data["vol"] - 0.22) < 1e-6
    assert res.data["vol_source"] == "implied_from_market_price"
    assert abs(res.data["price"] - market) < 1e-6


def test_implied_vol_mode_without_a_quote_needs_input() -> None:
    res = _run(mode="implied_vol", spot=100, strike=100, years_to_expiry=0.5, rate=0.03)
    assert res.data["status"] == "needs_input"
    assert "market_price" in res.data["missing_inputs"]


def test_implied_vol_mode_reports_no_solution_with_null_greeks() -> None:
    res = _run(mode="implied_vol", spot=100, strike=100, years_to_expiry=0.5, rate=0.0,
               market_price=150.0, type="CALL")
    assert res.data["status"] == "no_solution"
    assert res.data["price"] is None
    assert res.data["delta"] is None
    assert res.data["vol"] is None
    assert res.data["implied_vol"]["converged"] is False


def test_bid_and_ask_give_mid_vol_and_spread_in_vol_points() -> None:
    bid = _bs_price(100.0, 100.0, 0.5, 0.0, 0.20, 0.0, True)["price"]
    ask = _bs_price(100.0, 100.0, 0.5, 0.0, 0.22, 0.0, True)["price"]
    res = _run(mode="implied_vol", spot=100, strike=100, years_to_expiry=0.5, rate=0.0,
               bid=bid, ask=ask, type="CALL")
    assert res.data["status"] == "ok"
    spread = res.data["quote_vols"]["spread_vol_points"]
    assert abs(spread - 2.0) < 1e-4


def test_fx_reports_premium_per_foreign_unit_and_notional_total() -> None:
    res = _run(model="bsm", kind="fx", spot=1.10, strike=1.12, years_to_expiry=0.5, vol=0.08,
               r_domestic=0.04, r_foreign=0.02, notional=1_000_000, type="CALL")
    fx = res.data["model_outputs"]["fx"]
    assert fx["premium_per_foreign_unit"] > 0
    assert abs(fx["premium_pct_notional"] - fx["premium_per_foreign_unit"] / 1.10 * 100) < 1e-9
    assert abs(fx["premium_domestic_total"] - fx["premium_per_foreign_unit"] * 1_000_000) < 1e-6


def test_vol_curve_has_twenty_points_and_prices_rise_with_vol() -> None:
    res = _run(spot=100, strike=100, years_to_expiry=1, vol=0.2, rate=0.02)
    curve = res.data["vol_curve"]
    assert len(curve) == 20
    prices = [row["price"] for row in curve]
    assert all(a < b for a, b in zip(prices, prices[1:]))


# ── review fixes: honest refusals, no NaN on the wire, FX blanks, FRED holidays ──


def test_payload_is_strict_json_with_no_nan_when_the_leg_cannot_be_priced() -> None:
    import json

    res = _run(model="bsm", spot=-5, strike=100, years_to_expiry=1, vol=0.2)
    assert res.data["status"] == "error"
    assert res.data["price"] is None
    # Strict JSON: NaN or Infinity anywhere in the payload would fail here.
    json.dumps(res.data, allow_nan=False)


def test_unknown_option_type_is_refused_not_priced_as_a_put() -> None:
    res = _run(model="bsm", type="STRADDLE", spot=100, strike=100, years_to_expiry=1, vol=0.2)
    assert res.data["status"] == "input_error"
    assert "STRADDLE" in res.data["reason"]
    assert res.data["rows"] == []


def test_negative_volatility_is_refused_not_treated_as_expiry() -> None:
    res = _run(model="bsm", spot=100, strike=100, years_to_expiry=1, vol=-0.2)
    assert res.data["status"] == "input_error"
    assert res.data["rows"] == []


def test_negative_time_to_expiry_is_refused() -> None:
    res = _run(model="black76", forward=100, strike=100, years_to_expiry=-0.5, vol=0.2)
    assert res.data["status"] == "input_error"
    assert "years_to_expiry" in res.data["reason"]


def test_fx_blank_domestic_and_foreign_rates_mean_not_given() -> None:
    res = _run(model="bsm", kind="fx", spot=1.1, strike=1.1, years_to_expiry=1, vol=0.1,
               r_domestic="", r_foreign="", notional="")
    assert res.data["status"] == "ok"
    assert res.data["rate_source"] == "default_0.045"


def test_heston_label_says_the_headline_rows_are_black_scholes() -> None:
    label = _MODEL_LABELS["heston"]
    assert "headline rows are Black-Scholes" in label
    assert "heston_price" in label


def test_american_and_black76_do_not_claim_the_black_scholes_source() -> None:
    american = _run(model="american", spot=100, strike=100, years_to_expiry=0.5, vol=0.2, steps=50)
    assert "black_scholes_formula" not in american.sources
    assert "binomial_crr_tree" in american.sources
    b76 = _run(model="black76", forward=100, strike=100, years_to_expiry=0.5, vol=0.2)
    assert "black_scholes_formula" not in b76.sources


def test_live_rate_uses_the_last_real_fred_observation_not_a_holiday_dot() -> None:
    import asyncio as _asyncio

    import pandas as pd

    from showme.engine.core.base_function import FunctionDeps

    class _FakeFred:
        async def series(self, series_id, frequency="d"):
            return pd.DataFrame(
                {"value": [4.0, float("nan")]},
                index=pd.to_datetime(["2026-11-25", "2026-11-26"]),
            )

    deps = FunctionDeps()
    deps.fred = _FakeFred()
    fn = OVMEFunction(deps)
    res = _asyncio.run(fn.execute(instrument=None, model="bsm", spot=100, strike=100,
                                  years_to_expiry=1, vol=0.2, live_rate="true"))
    assert res.data["rate"] == pytest.approx(0.04)
    assert res.data["rate_source"] == "fred_DGS1"
    assert res.data["rate_as_of"] == "2026-11-25"
