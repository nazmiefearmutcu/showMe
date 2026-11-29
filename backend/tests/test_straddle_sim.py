"""Short ATM straddle simulator: exact model values, re-centring, honest gaps. No network."""

from __future__ import annotations

import math

import pytest

from showme.engine.services.greeks import bs_call_price, bs_put_price
from showme.engine.services.straddle_sim import MODEL_LABEL, simulate_short_straddle

IV = 0.25
R = 0.04
Q = 0.0
T = 30 / 365.0


def _bars(prices: list[float | None], minutes: int = 60) -> list[dict]:
    start = "2026-11-27T14:30:00+00:00"
    from datetime import datetime, timedelta

    t0 = datetime.fromisoformat(start)
    out = []
    for i, p in enumerate(prices):
        out.append({"ts": (t0 + timedelta(minutes=minutes * i)).isoformat(), "close": p})
    return out


def test_flat_spot_keeps_the_premium_when_costs_are_zero() -> None:
    bars = _bars([100.0, 100.0, 100.0, 100.0])
    res = simulate_short_straddle(bars, iv=IV, time_to_expiry_years=T, risk_free=R, dividend_yield=Q, threshold=0.05)
    assert res["status"] == "ok"
    premium = bs_call_price(100.0, 100.0, IV, T, R, Q) + bs_put_price(100.0, 100.0, IV, T, R, Q)
    # Spot never moves, so at the end the straddle is worth only its residual time value, which is
    # not zero here: the last bar is 3 hours before the window ends, so value = call+put at T_left.
    assert res["summary"]["total_pnl"] == pytest.approx(res["pnl"][-1]["cum_pnl"], abs=1e-9)
    assert res["summary"]["total_pnl"] > 0
    assert res["summary"]["total_pnl"] < premium


def test_recentre_closes_and_reopens_when_spot_moves_past_threshold() -> None:
    bars = _bars([100.0, 100.5, 102.0, 102.1, 102.2])
    res = simulate_short_straddle(bars, iv=IV, time_to_expiry_years=T, risk_free=R, dividend_yield=Q, threshold=0.01)
    reasons = [t["reason"] for t in res["trades"]]
    assert reasons[0] == "recentre"
    # The bars end hours before the 30-day expiry, so the last close is an end-of-bars mark, not expiry.
    assert reasons[-1] == "end_of_bars"
    assert res["summary"]["recentres"] == 1
    assert res["trades"][0]["strike"] == 100.0
    assert res["trades"][1]["strike"] == pytest.approx(102.0)


def test_gaps_are_skipped_and_counted_never_zeroed() -> None:
    bars = _bars([100.0, None, float("nan"), 100.0, -5.0, 100.2])
    res = simulate_short_straddle(bars, iv=IV, time_to_expiry_years=T, risk_free=R, dividend_yield=Q)
    assert res["status"] == "ok"
    assert res["skipped_bars"] == 3
    assert all(row["spot"] > 0 for row in res["pnl"])
    assert res["summary"]["skipped_bars"] == 3


def test_costs_reduce_pnl_by_the_premium_fraction() -> None:
    bars = _bars([100.0, 100.0, 100.0])
    free = simulate_short_straddle(bars, iv=IV, time_to_expiry_years=T, risk_free=R, dividend_yield=Q, slippage_pct=0.0)
    paid = simulate_short_straddle(bars, iv=IV, time_to_expiry_years=T, risk_free=R, dividend_yield=Q, slippage_pct=0.01)
    assert paid["summary"]["total_costs"] > 0
    assert paid["summary"]["total_pnl"] == pytest.approx(
        free["summary"]["total_pnl"] - paid["summary"]["total_costs"], abs=1e-6
    )


def test_insufficient_bars_returns_status_without_series() -> None:
    res = simulate_short_straddle(_bars([100.0]), iv=IV, time_to_expiry_years=T, risk_free=R, dividend_yield=Q)
    assert res["status"] == "insufficient_bars"
    assert res["pnl"] == [] and res["trades"] == [] and res["summary"] is None


def test_missing_iv_or_expiry_is_reported_not_simulated() -> None:
    bars = _bars([100.0, 101.0])
    assert simulate_short_straddle(bars, iv=float("nan"), time_to_expiry_years=T, risk_free=R, dividend_yield=Q)["status"] == "no_iv"
    assert simulate_short_straddle(bars, iv=IV, time_to_expiry_years=0.0, risk_free=R, dividend_yield=Q)["status"] == "no_expiry"


def test_unsorted_bars_are_refused() -> None:
    bars = _bars([100.0, 101.0, 102.0])
    bars[1], bars[2] = bars[2], bars[1]
    res = simulate_short_straddle(bars, iv=IV, time_to_expiry_years=T, risk_free=R, dividend_yield=Q)
    assert res["status"] == "unsorted_bars"


def test_every_result_states_it_is_a_model_simulation() -> None:
    res = simulate_short_straddle(_bars([100.0, 101.0]), iv=IV, time_to_expiry_years=T, risk_free=R, dividend_yield=Q)
    assert res["model"] == MODEL_LABEL
    assert "Not historical option prices" in res["model"]
    assert math.isfinite(res["summary"]["max_drawdown"])
    assert res["summary"]["max_drawdown"] >= 0


def test_mixed_naive_and_aware_bar_timestamps_do_not_crash() -> None:
    # Review fix: a naive timestamp compared with an aware one raised TypeError.
    bars = [
        {"ts": "2026-11-27T14:30:00", "close": 100.0},
        {"ts": "2026-11-27T15:30:00+00:00", "close": 100.5},
        {"ts": "2026-11-27T16:30:00", "close": 100.7},
    ]
    res = simulate_short_straddle(bars, iv=IV, time_to_expiry_years=T, risk_free=R, dividend_yield=Q)
    assert res["status"] == "ok"
    assert res["skipped_bars"] == 0


def test_run_ending_before_expiry_is_labelled_end_of_bars() -> None:
    res = simulate_short_straddle(_bars([100.0, 100.0]), iv=IV, time_to_expiry_years=T, risk_free=R, dividend_yield=Q)
    assert res["trades"][-1]["reason"] == "end_of_bars"
