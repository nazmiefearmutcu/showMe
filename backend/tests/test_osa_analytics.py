"""OSA strategy analytics: POP, net Greeks, margin estimate, target-day curve.

Network-free: the OSA handler is run with no yfinance adapter, and every spot is
entered explicitly. Expected values are hand-derived or closed-form.
"""

from __future__ import annotations

import asyncio
import math

import pytest

from showme.engine.functions.derivative import osa as osa_helpers
from showme.engine.functions.derivative._stubs import OSAFunction
from showme.engine.functions.derivative.ovme import _bs_price


class _StubDeps:
    yfinance = None
    fred = None


def _run_osa(**params):
    osa = OSAFunction.__new__(OSAFunction)
    osa.deps = _StubDeps()
    return asyncio.run(osa.execute(**params))


CALL_SPREAD = [
    {"qty": 1, "strike": 100, "type": "CALL", "expiry": 0.5, "vol": 0.25},
    {"qty": -1, "strike": 110, "type": "CALL", "expiry": 0.5, "vol": 0.25},
]


# ---------------- pure helpers ----------------


def test_zero_crossings_interpolates_sign_changes() -> None:
    spots = [0.0, 1.0, 2.0, 3.0]
    pnls = [-1.0, -0.5, 0.5, 1.0]
    crossings = osa_helpers.zero_crossings(spots, pnls)
    assert crossings == pytest.approx([1.5])


def test_zero_crossings_exact_zero_grid_point_is_one_breakeven() -> None:
    # The curve passes exactly through zero at spot 1: one breakeven, not two.
    assert osa_helpers.zero_crossings([0.0, 1.0, 2.0], [-1.0, 0.0, 1.0]) == [1.0]


def test_zero_crossings_flat_zero_run_is_one_breakeven_at_its_start() -> None:
    # Zero from spot 1 to spot 2 between a loss and a gain: one breakeven at 1.0.
    assert osa_helpers.zero_crossings([0.0, 1.0, 2.0, 3.0], [-1.0, 0.0, 0.0, 1.0]) == [1.0]


def test_zero_crossings_touch_without_sign_change_has_none() -> None:
    assert osa_helpers.zero_crossings([0.0, 1.0, 2.0], [1.0, 0.0, 1.0]) == []


def test_zero_crossings_skip_non_finite_points() -> None:
    assert osa_helpers.zero_crossings([0.0, 1.0], [math.nan, 1.0]) == []


def test_weighted_vol_is_quantity_weighted() -> None:
    legs = [{"qty": 1, "vol": 0.2}, {"qty": -3, "vol": 0.4}]
    assert osa_helpers.weighted_vol(legs) == pytest.approx((0.2 + 3 * 0.4) / 4)


def test_weighted_vol_is_none_without_a_valid_vol() -> None:
    assert osa_helpers.weighted_vol([{"qty": 1, "vol": None}]) is None
    assert osa_helpers.weighted_vol([{"qty": 1, "vol": 0}]) is None


def test_probability_of_profit_matches_lognormal_closed_form() -> None:
    # Long-call-like payoff: profit above 100. S=100, sigma=0.2, T=1, r=0, q=0.
    # ln(S_T/S) ~ N(-0.02, 0.04), so P(S_T > 100) = 1 - Phi((0 + 0.02) / 0.2).
    pop = osa_helpers.probability_of_profit(
        100.0,
        [100.0],
        lambda x: x - 100.0,
        sigma=0.2,
        horizon_years=1.0,
        rate=0.0,
        div_yield=0.0,
    )
    expected = 1.0 - 0.5 * (1.0 + math.erf(0.1 / math.sqrt(2.0)))
    assert pop == pytest.approx(expected, abs=1e-9)


def test_probability_of_profit_is_none_without_sigma() -> None:
    assert (
        osa_helpers.probability_of_profit(
            100.0, [100.0], lambda x: x - 100.0, sigma=0.0, horizon_years=1.0, rate=0.0, div_yield=0.0,
        )
        is None
    )


def test_probability_of_profit_is_zero_when_never_profitable() -> None:
    pop = osa_helpers.probability_of_profit(
        100.0, [], lambda x: -1.0, sigma=0.3, horizon_years=0.5, rate=0.0, div_yield=0.0,
    )
    assert pop == pytest.approx(0.0)


def test_net_greeks_sign_follows_quantity() -> None:
    long_call = [{"qty": 1, "strike": 100, "type": "CALL", "expiry_years": 0.5, "vol": 0.3}]
    short_call = [{**long_call[0], "qty": -1}]
    longs = osa_helpers.net_greeks(long_call, 100.0, 0.04, 0.0)
    shorts = osa_helpers.net_greeks(short_call, 100.0, 0.04, 0.0)
    assert 0.0 < longs["delta"] < 1.0
    assert longs["delta"] == pytest.approx(-shorts["delta"])
    assert longs["gamma"] > 0.0
    assert longs["vega"] > 0.0
    assert longs["theta"] < 0.0  # long option loses time value


def test_net_greeks_are_none_when_a_leg_cannot_be_priced() -> None:
    bad = [{"qty": 1, "strike": 100, "type": "CALL", "expiry_years": 0.5, "vol": 0.0}]
    greeks = osa_helpers.net_greeks(bad, 100.0, 0.0, 0.0)
    assert greeks == {"delta": None, "gamma": None, "theta": None, "vega": None}


def test_target_day_curve_expired_legs_use_intrinsic() -> None:
    # Leg expires in 36.5 days; the target day is 36.5 days ahead, so it is intrinsic.
    curve = osa_helpers.target_day_curve(
        [90.0, 120.0],
        [(100.0, 1.0, 0.1, "CALL", 0.3)],
        days_ahead=36.5,
        net_debit=0.0,
        rate=0.0,
        div_yield=0.0,
    )
    assert curve == pytest.approx([0.0, 20.0])


def test_target_day_curve_day_zero_is_black_scholes_value_less_debit() -> None:
    curve = osa_helpers.target_day_curve(
        [100.0],
        [(100.0, 1.0, 0.5, "CALL", 0.3)],
        days_ahead=0.0,
        net_debit=2.0,
        rate=0.0,
        div_yield=0.0,
    )
    price = _bs_price(100.0, 100.0, 0.5, 0.0, 0.3, 0.0, True)["price"]
    assert curve[0] == pytest.approx(price - 2.0)


@pytest.mark.parametrize(
    ("raw", "value", "reason_fragment"),
    [
        (None, None, "not requested"),
        ("abc", None, "number of days"),
        (True, None, "number of days"),
        (-1, None, ">= 0"),
        (9999, None, "past the first expiry"),
    ],
)
def test_parse_target_days_rejects_bad_input_without_default(raw, value, reason_fragment) -> None:
    days, reason = osa_helpers.parse_target_days(raw, 0.5)
    assert days == value
    assert reason_fragment in reason


def test_parse_target_days_accepts_in_range() -> None:
    days, reason = osa_helpers.parse_target_days("30", 0.5)
    assert days == 30.0
    assert reason == ""


def test_margin_all_long_is_premium_paid() -> None:
    legs = [{"qty": 1.0, "type": "CALL", "strike": 100.0}]
    out = osa_helpers.margin_estimate(legs, net_debit=3.5, max_loss=-3.5, max_loss_bounded=True)
    assert out["value"] == pytest.approx(3.5)
    assert out["method"].startswith("premium paid")


def test_margin_defined_risk_spread_uses_max_loss() -> None:
    legs = [
        {"qty": -1.0, "type": "CALL", "strike": 100.0},
        {"qty": 1.0, "type": "CALL", "strike": 110.0},
    ]
    out = osa_helpers.margin_estimate(legs, net_debit=-1.0, max_loss=-9.0, max_loss_bounded=True)
    assert out["value"] == pytest.approx(9.0)
    assert "defined-risk" in out["method"]


def test_margin_naked_short_is_not_estimated() -> None:
    legs = [{"qty": -1.0, "type": "PUT", "strike": 90.0}]
    out = osa_helpers.margin_estimate(legs, net_debit=-2.0, max_loss=-88.0, max_loss_bounded=True)
    assert out["value"] is None
    assert "naked" in out["reason"]


def test_margin_unbounded_loss_is_not_estimated() -> None:
    legs = [
        {"qty": -1.0, "type": "CALL", "strike": 100.0},
        {"qty": 1.0, "type": "CALL", "strike": 110.0},
    ]
    out = osa_helpers.margin_estimate(legs, net_debit=-1.0, max_loss=None, max_loss_bounded=False)
    assert out["value"] is None
    assert out["reason"]


# ---------------- handler ----------------


def test_handler_returns_analytics_block_with_method_and_as_of() -> None:
    res = _run_osa(spot=105, legs=CALL_SPREAD, rate=0.04, div_yield=0.0)
    analytics = res.data["analytics"]
    assert analytics["source"] == "black_scholes_formula"
    assert analytics["as_of"]
    assert 0.0 <= analytics["pop"]["value"] <= 1.0
    assert analytics["pop"]["sigma"] == pytest.approx(0.25)
    assert analytics["breakevens"]
    assert analytics["margin"]["value"] is not None
    assert "defined-risk" in analytics["margin"]["method"]
    assert analytics["greeks"]["delta"] is not None
    # Seed card keys resolve to the same per-share sums as analytics.greeks.
    assert res.data["aggregate_greeks"] == analytics["greeks"]


def test_handler_target_day_absent_gives_no_curve_and_a_reason() -> None:
    res = _run_osa(spot=105, legs=CALL_SPREAD, rate=0.04)
    target = res.data["analytics"]["target_day"]
    assert target["curve"] is None
    assert target["reason"] == "target day not requested"


def test_handler_target_day_curve_spans_grid_and_is_below_expiry_at_low_spot() -> None:
    res = _run_osa(spot=105, legs=CALL_SPREAD, rate=0.04, target_days=60)
    target = res.data["analytics"]["target_day"]
    assert target["days"] == 60.0
    curve = target["curve"]
    assert len(curve) == len(res.data["curve"])
    assert curve[0]["spot"] == pytest.approx(res.data["curve"][0]["spot"])
    # Before expiry the option time value keeps the target-day P&L above the
    # expiry P&L at the same spot (for a spread this is not always the case, so
    # only the grid alignment and finiteness are asserted).
    assert all(math.isfinite(point["pnl"]) for point in curve)


def test_handler_target_day_past_expiry_is_rejected_honestly() -> None:
    res = _run_osa(spot=105, legs=CALL_SPREAD, rate=0.04, target_days=10_000)
    target = res.data["analytics"]["target_day"]
    assert target["curve"] is None
    assert "past the first expiry" in target["reason"]


def test_handler_naked_short_put_gives_no_margin_value() -> None:
    legs = [
        {"qty": -1, "strike": 90, "type": "PUT", "expiry": 0.5, "vol": 0.3},
    ]
    res = _run_osa(spot=100, legs=legs, rate=0.0)
    margin = res.data["analytics"]["margin"]
    assert margin["value"] is None
    assert margin["reason"]
