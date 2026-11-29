"""Closed-form Vasicek and CIR bond pricers: limits, identities and invalid inputs. No network."""

from __future__ import annotations

import math

import pytest

from showme.engine.services import short_rate as sr


def test_vasicek_zero_volatility_limit_is_deterministic_path_average() -> None:
    r0, a, b, tau = 0.05, 0.4, 0.03, 4.0
    big_b = (1 - math.exp(-a * tau)) / a
    expected = math.exp(-b * tau - (r0 - b) * big_b)
    assert sr.vasicek_zero_price(r0, a, b, 0.0, tau) == pytest.approx(expected, rel=1e-12)


def test_vasicek_price_decreases_in_rate_and_maturity() -> None:
    p_low = sr.vasicek_zero_price(0.02, 0.5, 0.04, 0.01, 5)
    p_high = sr.vasicek_zero_price(0.06, 0.5, 0.04, 0.01, 5)
    assert p_low > p_high
    assert sr.vasicek_zero_price(0.04, 0.5, 0.04, 0.01, 1) > sr.vasicek_zero_price(0.04, 0.5, 0.04, 0.01, 10)


def test_zero_maturity_price_is_one_for_both_models() -> None:
    assert sr.vasicek_zero_price(0.04, 0.5, 0.04, 0.01, 0.0) == 1.0
    assert sr.cir_zero_price(0.04, 0.5, 0.04, 0.1, 0.0) == 1.0


def test_cir_price_matches_monte_carlo_within_tolerance() -> None:
    """Euler Monte Carlo of the CIR short rate (full truncation) as an independent check."""
    import numpy as np

    r0, a, b, sigma, tau = 0.04, 0.5, 0.04, 0.1, 2.0
    rng = np.random.default_rng(7)
    n, steps = 60000, 400
    dt = tau / steps
    r = np.full(n, r0)
    integral = np.zeros(n)
    for _ in range(steps):
        rp = np.maximum(r, 0.0)
        integral += rp * dt
        r = r + a * (b - rp) * dt + sigma * np.sqrt(rp * dt) * rng.standard_normal(n)
    mc = float(np.mean(np.exp(-integral)))
    closed = sr.cir_zero_price(r0, a, b, sigma, tau)
    assert closed is not None
    assert abs(mc - closed) < 0.002


def test_vasicek_price_matches_monte_carlo_within_tolerance() -> None:
    import numpy as np

    r0, a, b, sigma, tau = 0.03, 0.8, 0.04, 0.015, 3.0
    rng = np.random.default_rng(11)
    n, steps = 60000, 300
    dt = tau / steps
    r = np.full(n, r0)
    integral = np.zeros(n)
    for _ in range(steps):
        integral += r * dt
        r = r + a * (b - r) * dt + sigma * math.sqrt(dt) * rng.standard_normal(n)
    mc = float(np.mean(np.exp(-integral)))
    closed = sr.vasicek_zero_price(r0, a, b, sigma, tau)
    assert closed is not None
    assert abs(mc - closed) < 0.002


def test_yield_tends_to_short_rate_for_small_maturity() -> None:
    assert sr.vasicek_yield(0.04, 0.5, 0.04, 0.01, 1e-4) == pytest.approx(0.04, abs=1e-3)
    assert sr.cir_yield(0.04, 0.5, 0.04, 0.1, 1e-4) == pytest.approx(0.04, abs=1e-3)


def test_feller_condition_flag() -> None:
    assert sr.feller_satisfied(0.5, 0.04, 0.1) is True
    assert sr.feller_satisfied(0.1, 0.02, 0.5) is False
    assert sr.feller_satisfied(0.5, 0.04, 0.0) is None


def test_invalid_inputs_return_none_not_zero() -> None:
    assert sr.vasicek_zero_price(0.04, 0.0, 0.04, 0.01, 5) is None
    assert sr.cir_zero_price(0.04, 0.5, 0.04, 0.0, 5) is None
    assert sr.cir_zero_price(-0.01, 0.5, 0.04, 0.1, 5) is None
    assert sr.vasicek_zero_price(float("nan"), 0.5, 0.04, 0.01, 5) is None
    assert sr.yield_from_price(None, 5) is None
    assert sr.yield_from_price(0.9, 0) is None


def test_yield_curve_rows_carry_gaps_for_invalid_maturity() -> None:
    rows = sr.yield_curve("cir", 0.04, 0.5, 0.04, 0.1, [1.0, -1.0])
    assert rows[0]["yield"] is not None
    assert rows[1]["price"] is None and rows[1]["yield"] is None
