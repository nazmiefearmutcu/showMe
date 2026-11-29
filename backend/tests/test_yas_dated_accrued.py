"""YAS dated bonds: accrued interest, dirty and clean price, day counts, next coupon, YTM to price.

Network-free: the FRED client is a stub and the bond terms are explicit.
Dates are fixed, so accrued interest and the next coupon are deterministic.
"""

from __future__ import annotations

import asyncio
import datetime as dt

import pytest

from showme.engine.core.base_function import FunctionDeps
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.bond import bond_schedule as bs
from showme.engine.functions.bond.yas import YASFunction


class _FRED:
    api_key = "test"

    async def series(self, series_id, frequency="d"):  # pragma: no cover - not used by dated bonds
        raise RuntimeError("network is not used in these tests")


def _run(**params):
    deps = FunctionDeps()
    deps.fred = _FRED()
    fn = YASFunction(deps)
    instrument = Instrument(symbol="XS1234567890", asset_class=AssetClass.BOND)
    return asyncio.run(fn.execute(instrument=instrument, **params))


def _summary(res) -> dict:
    return res.data["summary"]


def _metric(res, name: str) -> float:
    return {r["metric"]: r["value"] for r in res.data["rows"]}[name]


BASE = dict(
    price=99.0,
    coupon=0.05,
    frequency=2,
    face=100.0,
    settlement="2026-04-15",
    maturity_date="2030-06-15",
    day_count="act/act",
)


# ── calendar helpers ───────────────────────────────────────────────────


def test_add_months_keeps_month_end_dates_at_month_end() -> None:
    assert bs.add_months(dt.date(2026, 8, 31), -6) == dt.date(2026, 2, 28)
    assert bs.add_months(dt.date(2028, 8, 31), -6) == dt.date(2028, 2, 29)


def test_day_count_aliases_normalize() -> None:
    assert bs.normalize_day_count("Actual/Actual") == "act/act"
    assert bs.normalize_day_count("30/360") == "30/360"
    assert bs.normalize_day_count("ACT/360") == "act/360"
    assert bs.normalize_day_count("nonsense") is None


# ── accrued interest and coupon dates ──────────────────────────────────


def test_act_act_accrued_is_the_elapsed_share_of_the_coupon_period() -> None:
    res = _run(**BASE)
    # Previous coupon 2025-12-15, settlement 2026-04-15 (121 days), period 182 days.
    s = _summary(res)
    assert s["last_coupon_date"] == "2025-12-15"
    assert s["next_coupon_date"] == "2026-06-15"
    assert s["accrued_days"] == 121
    assert s["accrued_interest"] == pytest.approx(2.5 * 121 / 182, abs=1e-9)


def test_dirty_price_is_clean_plus_accrued() -> None:
    res = _run(**BASE)
    s = _summary(res)
    assert s["dirty_price"] == pytest.approx(s["clean_price"] + s["accrued_interest"], abs=1e-9)
    assert _metric(res, "dirty_price") == pytest.approx(s["dirty_price"], abs=1e-9)


def test_30_360_counts_the_accrued_days_on_the_bond_basis() -> None:
    res = _run(**{**BASE, "day_count": "30/360"})
    s = _summary(res)
    assert s["accrued_days"] == 120  # Dec 15 to Apr 15 is four 30-day months
    assert s["accrued_interest"] == pytest.approx(2.5 * 120 / 180, abs=1e-9)


def test_act_360_accrues_coupon_times_days_over_360() -> None:
    res = _run(**{**BASE, "day_count": "act/360"})
    assert _summary(res)["accrued_interest"] == pytest.approx(5.0 * 121 / 360, abs=1e-9)


def test_act_365_accrues_coupon_times_days_over_365() -> None:
    res = _run(**{**BASE, "day_count": "act/365"})
    assert _summary(res)["accrued_interest"] == pytest.approx(5.0 * 121 / 365, abs=1e-9)


def test_settlement_on_a_coupon_date_has_no_accrued_interest() -> None:
    res = _run(**{**BASE, "settlement": "2026-06-15"})
    assert _summary(res)["accrued_interest"] == pytest.approx(0.0, abs=1e-12)
    assert _summary(res)["next_coupon_date"] == "2026-12-15"


def test_month_end_maturity_pays_on_month_ends() -> None:
    res = _run(**{**BASE, "maturity_date": "2030-08-31", "settlement": "2026-04-15"})
    assert _summary(res)["next_coupon_date"] == "2026-08-31"
    assert _summary(res)["last_coupon_date"] == "2026-02-28"


# ── yield and price ────────────────────────────────────────────────────


def test_price_to_yield_round_trips_through_yield_to_price() -> None:
    priced = _run(**BASE)
    ytm = _summary(priced)["ytm"]
    back = _run(**{**{k: v for k, v in BASE.items() if k != "price"}, "ytm": ytm})
    assert _summary(back)["clean_price"] == pytest.approx(99.0, abs=1e-6)
    assert _summary(back)["price_mode"] == "yield_to_price"


def test_a_par_bond_at_its_coupon_yield_prices_at_par() -> None:
    res = _run(symbol="XS1234567890", coupon=0.05, frequency=2, face=100.0,
               settlement="2026-06-15", maturity_date="2030-06-15", day_count="act/act", ytm=0.05)
    assert res.data["status"] != "input_error"
    assert _summary(res)["clean_price"] == pytest.approx(100.0, abs=1e-6)


def test_typed_price_wins_over_a_typed_yield_and_says_so() -> None:
    res = _run(**{**BASE, "ytm": 0.09})
    assert _summary(res)["price_mode"] == "price_to_yield"
    assert any("ytm is ignored" in w for w in res.warnings)


def test_price_yield_curve_falls_as_yield_rises() -> None:
    res = _run(**BASE)
    curve = res.data["price_yield_curve"]
    assert len(curve) == 25
    prices = [row["clean_price"] for row in curve]
    assert all(a > b for a, b in zip(prices, prices[1:]))
    assert any(row["shift_bps"] == 0 for row in curve)


def test_sub_period_bill_has_no_compounded_price_yield_grid() -> None:
    # Four months to maturity is less than one semi-annual period: simple interest, no grid.
    res = _run(price=99.0, coupon=0.0, frequency=2, face=100.0, settlement="2026-04-15",
               maturity_date="2026-08-15", day_count="act/365")
    assert res.data["status"] != "input_error"
    assert res.data["price_yield_curve"] == []
    assert _summary(res)["ytm"] > 0


def test_dated_bond_reports_duration_and_convexity() -> None:
    res = _run(**BASE)
    assert _metric(res, "modified_duration") > 0
    assert _metric(res, "convexity") > 0


# ── honest input states ────────────────────────────────────────────────


def test_maturity_before_settlement_is_an_input_error() -> None:
    res = _run(**{**BASE, "maturity_date": "2026-01-01"})
    assert res.data["status"] == "input_error"
    assert "after the settlement" in res.data["reason"]


def test_unknown_day_count_is_refused() -> None:
    res = _run(**{**BASE, "day_count": "bus/252"})
    assert res.data["status"] == "input_error"
    assert "day_count" in res.data["reason"]


def test_malformed_maturity_date_is_refused() -> None:
    res = _run(**{**BASE, "maturity_date": "15/06/2030"})
    assert res.data["status"] == "input_error"


def test_missing_settlement_is_assumed_today_and_labelled() -> None:
    params = {k: v for k, v in BASE.items() if k not in ("settlement", "day_count")}
    res = _run(**params)
    assert any("settlement=" in w and "today" in w for w in res.warnings)
    assert any("day_count=act/act" in w for w in res.warnings)
    assert _summary(res)["day_count"] == "act/act"


def test_undated_bond_has_no_accrued_interest_and_says_no_dates() -> None:
    res = _run(price=99.5, coupon=0.0425, years_to_maturity=10, frequency=2)
    s = _summary(res)
    assert s["accrued_interest"] == pytest.approx(0.0, abs=1e-12)
    assert s["next_coupon_date"] is None
    assert s["day_count"] is None


# ── review fixes: no ZeroDivisionError, valid frequencies, uncapped simple accrual ──


def test_act_365_accrual_is_not_capped_at_one_coupon_when_the_period_is_short() -> None:
    # 183 days accrued on a 182.5-day basis: face x coupon x days / 365, not one coupon.
    sched = bs.dated_schedule(dt.date(2025, 12, 31), dt.date(2030, 7, 1), 2, "act/365", 100.0, 0.04)
    assert sched.accrued_days == 183
    assert sched.accrued_amount == pytest.approx(100.0 * 0.04 * 183 / 365, abs=1e-12)
    assert sched.accrued_amount > 2.0


def test_act_360_discount_time_to_next_coupon_is_not_capped_at_one_period() -> None:
    sched = bs.dated_schedule(dt.date(2025, 12, 31), dt.date(2030, 7, 1), 2, "act/360", 100.0, 0.04)
    assert sched.times[0] == pytest.approx(1 * 2 / 360, abs=1e-12)


def test_frequency_outside_one_two_four_twelve_is_refused() -> None:
    for freq in (3, 0):
        res = _run(**{**BASE, "frequency": freq})
        assert res.data["status"] == "input_error", freq
        assert "freq" in res.data["reason"]


def test_zero_price_is_refused_not_a_division_error() -> None:
    res = _run(price=0, coupon=0.0, maturity_years=0.25, frequency=2)
    assert res.data["status"] == "input_error"
    assert "price" in res.data["reason"]
    res_regular = _run(price=-1, coupon=0.05, maturity_years=5, frequency=2)
    assert res_regular.data["status"] == "input_error"
