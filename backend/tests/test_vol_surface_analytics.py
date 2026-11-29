"""Volatility-surface analytics: OTM grid, greeks, skew, liquidity and implied dividend.

Pure-function tests use Black-Scholes prices generated from known vol and
dividend inputs, so the expected outputs are exact. One handler test drives
IVOLFunction.execute through a fake option-chain adapter (no network).
"""

from __future__ import annotations

import asyncio
import math
from datetime import datetime, timedelta, timezone
from typing import Any

import pandas as pd
import pytest

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.derivative._stubs import IVOLFunction, _ivol_rates
from showme.engine.services.greeks import (
    bs_call_price,
    bs_delta_call,
    bs_delta_put,
    bs_put_price,
)
from showme.engine.services.vol_surface import (
    build_surface_analytics,
    implied_dividend_by_expiry,
    otm_cells,
    skew_by_expiry,
    years_to_expiry,
)

NOW = datetime(2026, 11, 29, 15, 0, tzinfo=timezone.utc)
SPOT = 100.0
R = 0.045
Q = 0.02
EXP_30 = "2026-12-29"  # 30 calendar days after NOW
EXP_60 = "2027-01-28"  # 60 calendar days after NOW
T30 = 30 / 365.0
T60 = 60 / 365.0


def _chain(expiry: str, t: float, vol_fn, strikes, q: float = Q) -> list[dict[str, Any]]:
    """Call and put rows priced with Black-Scholes at vol_fn(strike, side) and dividend q."""
    rows: list[dict[str, Any]] = []
    for k in strikes:
        for side in ("CALL", "PUT"):
            vol = vol_fn(k, side)
            price = (bs_call_price if side == "CALL" else bs_put_price)(SPOT, k, vol, t, R, q)
            rows.append({
                "expiry": expiry,
                "strike": float(k),
                "option_type": side,
                "vol": vol,
                "mid": price,
                "bid": price - 0.05,
                "ask": price + 0.05,
                "volume": 100.0,
                "open_interest": 500.0,
            })
    return rows


STRIKES = [80, 85, 90, 95, 100, 105, 110, 115, 120]


def _flat(_k, _side):
    return 0.25


# ---- helpers ----------------------------------------------------------------

def test_years_to_expiry_counts_calendar_days_and_rejects_past_or_same_day():
    assert years_to_expiry(EXP_30, NOW) == pytest.approx((30 / 365.0, 30))
    assert years_to_expiry("2026-11-29", NOW) is None
    assert years_to_expiry("2026-11-01", NOW) is None
    assert years_to_expiry("not-a-date", NOW) is None
    assert years_to_expiry(None, NOW) is None


def test_otm_cells_pick_call_above_spot_and_put_below_and_skip_gaps():
    rows = _chain(EXP_30, T30, _flat, [90, 100, 110])
    rows.append({"expiry": EXP_30, "strike": 95.0, "option_type": "PUT", "vol": None})
    cells = otm_cells(rows, SPOT)
    assert cells[(EXP_30, 90.0)]["option_type"] == "PUT"
    assert cells[(EXP_30, 100.0)]["option_type"] == "CALL"
    assert cells[(EXP_30, 110.0)]["option_type"] == "CALL"
    assert (EXP_30, 95.0) not in cells  # missing vol is a gap, not a zero


# ---- greeks grid -------------------------------------------------------------

def test_delta_grid_matches_black_scholes_on_the_otm_side_and_gaps_are_null():
    rows = _chain(EXP_30, T30, _flat, STRIKES)
    # Remove the 85 put: that cell must become a gap, not a zero.
    rows = [r for r in rows if not (r["strike"] == 85.0 and r["option_type"] == "PUT")]
    out = build_surface_analytics(rows, spot=SPOT, risk_free=R, dividend_yield=Q, now=NOW)
    assert out["status"] == "ok"
    strikes = out["axes"]["strikes"]
    assert strikes == [float(s) for s in STRIKES]
    z_delta = out["grids"]["delta"][0]
    assert z_delta[strikes.index(85.0)] is None
    assert z_delta[strikes.index(80.0)] == pytest.approx(bs_delta_put(SPOT, 80, 0.25, T30, R, Q), abs=1e-7)
    assert z_delta[strikes.index(110.0)] == pytest.approx(bs_delta_call(SPOT, 110, 0.25, T30, R, Q), abs=1e-7)
    assert all(v is None or v != 0.0 for v in z_delta)


def test_vega_is_per_vol_point_and_gamma_is_positive_for_otm_cells():
    rows = _chain(EXP_30, T30, _flat, STRIKES)
    out = build_surface_analytics(rows, spot=SPOT, risk_free=R, dividend_yield=Q, now=NOW)
    vega = out["grids"]["vega"][0]
    gamma = out["grids"]["gamma"][0]
    idx = out["axes"]["strikes"].index(100.0)
    assert 0.0 < vega[idx] < 0.5  # per 1 vol point, ATM 30d at 25% vol is about 0.03 to 0.06
    assert gamma[idx] > 0.0


def test_iv_grid_reports_provider_vol_and_liquidity_grids_use_otm_side_fields():
    rows = _chain(EXP_30, T30, lambda k, s: 0.25 + (0.02 if s == "PUT" and k < SPOT else 0.0), STRIKES)
    for r in rows:
        if r["strike"] == 90.0 and r["option_type"] == "PUT":
            r["volume"] = None  # a missing volume is a gap, not a zero
    out = build_surface_analytics(rows, spot=SPOT, risk_free=R, dividend_yield=Q, now=NOW)
    strikes = out["axes"]["strikes"]
    iv = out["grids"]["iv"][0]
    assert iv[strikes.index(90.0)] == pytest.approx(0.27)  # OTM put side at 90
    assert iv[strikes.index(110.0)] == pytest.approx(0.25)  # OTM call side at 110
    spread = out["grids"]["liquidity_spread_pct"][0][strikes.index(110.0)]
    assert spread == pytest.approx(0.1 / bs_call_price(SPOT, 110, 0.25, T30, R, Q) * 100, rel=1e-3)
    assert out["grids"]["liquidity_open_interest"][0][0] == 500.0
    assert out["grids"]["liquidity_volume"][0][strikes.index(90.0)] is None
    assert out["grids"]["liquidity_volume"][0][strikes.index(100.0)] == 100.0


def test_no_spot_is_unavailable_and_empty_chain_is_unavailable():
    assert build_surface_analytics([], spot=None, risk_free=R, dividend_yield=Q, now=NOW)["status"] == "unavailable"
    empty = build_surface_analytics([], spot=SPOT, risk_free=R, dividend_yield=Q, now=NOW)
    assert empty["status"] == "unavailable"


# ---- skew --------------------------------------------------------------------

def test_flat_vol_has_zero_risk_reversal_and_butterfly():
    rows = _chain(EXP_30, T30, _flat, STRIKES)
    (row,) = skew_by_expiry(rows, SPOT, R, Q, NOW)
    assert row["buckets"]["ATM"] == pytest.approx(0.25, abs=1e-9)
    assert row["buckets"]["25P"] == pytest.approx(0.25, abs=1e-9)
    assert row["risk_reversal_25d"] == pytest.approx(0.0, abs=1e-9)
    assert row["butterfly_25d"] == pytest.approx(0.0, abs=1e-9)


def test_put_skew_gives_negative_risk_reversal_and_positive_butterfly():
    # Put wing 3 vol points higher: 25D put IV above the call IV, so RR (call - put) < 0.
    rows = _chain(EXP_30, T30, lambda k, s: 0.28 if s == "PUT" else 0.25, STRIKES)
    (row,) = skew_by_expiry(rows, SPOT, R, Q, NOW)
    assert row["risk_reversal_25d"] is not None and row["risk_reversal_25d"] < 0
    assert row["buckets"]["25P"] == pytest.approx(0.28, abs=1e-6)


def test_skew_targets_outside_the_observed_delta_range_are_gaps_not_extrapolations():
    rows = _chain(EXP_30, T30, _flat, [98, 100, 102])
    (row,) = skew_by_expiry(rows, SPOT, R, Q, NOW)
    assert row["buckets"]["10P"] is None
    assert row["buckets"]["10C"] is None
    assert row["risk_reversal_25d"] is None
    assert row["butterfly_25d"] is None


# ---- implied dividend --------------------------------------------------------

def test_implied_dividend_recovers_the_yield_used_to_price_the_chain():
    rows = _chain(EXP_30, T30, _flat, STRIKES, q=Q)
    (row,) = implied_dividend_by_expiry(rows, SPOT, R, NOW)
    assert row["q"] == pytest.approx(Q, abs=1e-6)
    # Strikes 90..105 sit inside the 10% band; 110 is on the edge and may fall outside it.
    assert 4 <= row["strikes_used"] <= 5
    assert row["q_stdev"] == pytest.approx(0.0, abs=1e-6)


def test_implied_dividend_is_null_without_a_matched_call_and_put():
    rows = [r for r in _chain(EXP_30, T30, _flat, [100.0]) if r["option_type"] == "CALL"]
    (row,) = implied_dividend_by_expiry(rows, SPOT, R, NOW)
    assert row["q"] is None
    assert row["strikes_used"] == 0


# ---- handler integration -----------------------------------------------------

class _ChainYF:
    def __init__(self, rows_by_expiry: dict[str, list[dict[str, Any]]], spot: float) -> None:
        self.rows_by_expiry = rows_by_expiry
        self.spot = spot

    async def fetch(self, request: DataRequest) -> Any:
        assert request.kind == DataKind.OPTIONS_CHAIN
        if not request.extra or "expiry" not in request.extra:
            return {"underlyingPrice": self.spot, "expiries": list(self.rows_by_expiry)}
        rows = self.rows_by_expiry[request.extra["expiry"]]
        calls = pd.DataFrame([
            {"strike": r["strike"], "impliedVolatility": r["vol"], "bid": r["bid"], "ask": r["ask"],
             "lastPrice": r["mid"], "volume": r["volume"], "openInterest": r["open_interest"]}
            for r in rows if r["option_type"] == "CALL"
        ])
        puts = pd.DataFrame([
            {"strike": r["strike"], "impliedVolatility": r["vol"], "bid": r["bid"], "ask": r["ask"],
             "lastPrice": r["mid"], "volume": r["volume"], "openInterest": r["open_interest"]}
            for r in rows if r["option_type"] == "PUT"
        ])
        return {"calls": calls, "puts": puts}


class _Deps:
    def __init__(self, yfinance: Any) -> None:
        self.yfinance = yfinance


def test_ivol_handler_attaches_analytics_with_the_grids_skew_and_dividend():
    future = (datetime.now(timezone.utc) + timedelta(days=90)).date().isoformat()
    rows = _chain(future, 90 / 365.0, _flat, STRIKES, q=Q)
    fake = _ChainYF({future: rows}, SPOT)
    fn = IVOLFunction(_Deps(fake))
    instrument = Instrument(symbol="TEST", asset_class=AssetClass.EQUITY)
    # An explicit spot skips the quote adapter (the fake only serves the option chain).
    result = asyncio.run(fn.execute(instrument=instrument, spot=SPOT))
    analytics = result.data["analytics"]
    assert analytics["status"] == "ok"
    assert set(analytics["grids"]) >= {"iv", "delta", "gamma", "vega", "theta",
                                       "liquidity_volume", "liquidity_open_interest", "liquidity_spread_pct"}
    assert analytics["risk_free"] == pytest.approx(0.045)
    assert analytics["dividend_yield_input"] == pytest.approx(0.015)
    assert analytics["implied_dividend"][0]["q"] == pytest.approx(Q, abs=1e-6)
    assert analytics["skew"][0]["risk_reversal_25d"] == pytest.approx(0.0, abs=1e-9)
    assert "Black-Scholes" in analytics["methods"]["delta"]


def test_rate_params_fall_back_to_seed_defaults_with_a_warning_when_invalid():
    assert _ivol_rates({}) == (0.045, 0.015, [])
    rate, div, warnings = _ivol_rates({"risk_free": "9", "dividend_yield": 0.03})
    assert rate == 0.045 and div == 0.03
    assert len(warnings) == 1 and "risk_free" in warnings[0]
    rate, div, warnings = _ivol_rates({"risk_free": "0.03", "dividend_yield": "nan"})
    assert rate == pytest.approx(0.03) and div == 0.015
    assert len(warnings) == 1 and "dividend_yield" in warnings[0]
    assert not any(math.isnan(x) for x in (rate, div))


# ---- review fixes ------------------------------------------------------------

def test_implied_dividend_ignores_rows_without_both_bid_and_ask():
    # A row whose mid fell back to the last trade (no bid/ask) must not feed parity.
    rows = _chain(EXP_30, T30, _flat, STRIKES, q=Q)
    for r in rows:
        r["bid"] = None
    (row,) = implied_dividend_by_expiry(rows, SPOT, R, NOW)
    assert row["q"] is None
    assert row["strikes_used"] == 0


def test_surface_rows_keep_a_reported_zero_open_interest():
    from showme.engine.functions.derivative._stubs import _surface_rows

    calls = [{
        "strike": 100.0,
        "expiry": EXP_30,
        "impliedVolatility": 0.25,
        "bid": 2.0,
        "ask": 2.2,
        "volume": 0,
        "openInterest": 0,
    }]
    (row,) = _surface_rows(calls, [], spot=SPOT)
    assert row["open_interest"] == 0.0
