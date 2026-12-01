"""Treasury discount-curve core shared by SWPM and CDSW (network mocked).

The bootstrap is checked by repricing: every par bond the curve was built from
must price to 1.0 with the curve's own discount factors. No live FRED call is
made: the fetcher is driven through the injected ``client`` seam.
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest

_HERE = Path(__file__).resolve()
_BACKEND_DIR = _HERE.parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from showme.engine.functions._fred_csv import reset_fred_csv_cache  # noqa: E402
from showme.engine.functions.derivative._rates_curve import (  # noqa: E402
    build_curve,
    bootstrap_knots,
    cash_date,
    fetch_sofr,
    fetch_treasury_curve,
    interpolate_df,
    schedule,
    to_bool,
    to_choice,
    to_float,
)

_FLAT_YIELDS = {
    "DGS1MO": 4.0,
    "DGS3MO": 4.0,
    "DGS6MO": 4.0,
    "DGS1": 4.0,
    "DGS2": 4.0,
    "DGS3": 4.0,
    "DGS5": 4.0,
    "DGS7": 4.0,
    "DGS10": 4.0,
    "DGS20": 4.0,
    "DGS30": 4.0,
}


@pytest.fixture(autouse=True)
def _fresh_cache():
    reset_fred_csv_cache()
    yield
    reset_fred_csv_cache()


class _Resp:
    def __init__(self, text: str) -> None:
        self.text = text

    def raise_for_status(self) -> None:
        return None


class FakeFred:
    """Serves one dated observation per FRED id; ids absent from ``values`` fail."""

    def __init__(self, values: dict[str, float], sofr: float | None = None, date: str = "2026-11-20") -> None:
        self.values = values
        self.sofr = sofr
        self.date = date
        self.urls: list[str] = []

    async def get(self, url, timeout=None):
        self.urls.append(url)
        sid = url.rsplit("id=", 1)[-1]
        if sid == "SOFR":
            if self.sofr is None:
                raise RuntimeError("SOFR not served")
            return _Resp(f"observation_date,value\n{self.date},{self.sofr}\n")
        if sid not in self.values:
            raise RuntimeError(f"{sid} not served")
        return _Resp(f"observation_date,value\n{self.date},{self.values[sid]}\n")


def _run(coro):
    return asyncio.run(coro)


def _curve_from(yields_pct: dict[str, float]):
    rows = []
    tenor_years = {
        "DGS1MO": ("1M", 1 / 12), "DGS3MO": ("3M", 0.25), "DGS6MO": ("6M", 0.5),
        "DGS1": ("1Y", 1.0), "DGS2": ("2Y", 2.0), "DGS3": ("3Y", 3.0), "DGS5": ("5Y", 5.0),
        "DGS7": ("7Y", 7.0), "DGS10": ("10Y", 10.0), "DGS20": ("20Y", 20.0), "DGS30": ("30Y", 30.0),
    }
    for sid, pct in yields_pct.items():
        label, t = tenor_years[sid]
        rows.append((label, t, pct / 100.0))
    return build_curve(rows, {label: "2026-11-20" for label, _, _ in rows})


# ── bootstrap reprices the par bonds it was built from ───────────────


def test_bootstrapped_par_bonds_reprice_to_par():
    curve = _curve_from({sid: 3.5 + 0.05 * i for i, sid in enumerate(_FLAT_YIELDS)})
    for label, tenor, y in curve.par_yields:
        if tenor < 1.0:
            continue
        coupons = sum((y / 2.0) * curve.df(end) for _, end in schedule(tenor, 2) if end < tenor - 1e-9)
        price = coupons + (1.0 + y / 2.0) * curve.df(tenor)
        assert price == pytest.approx(1.0, abs=1e-9), label


def test_bill_discount_factor_is_simple_money_market():
    curve = _curve_from(_FLAT_YIELDS)
    assert curve.df(1 / 12) == pytest.approx(1.0 / (1.0 + 0.04 / 12), rel=1e-12)


def test_discount_factors_are_decreasing_and_in_unit_interval():
    curve = _curve_from({sid: 2.0 + 0.1 * i for i, sid in enumerate(_FLAT_YIELDS)})
    times = [i / 4.0 for i in range(1, 121)]
    values = [curve.df(t) for t in times]
    assert all(0.0 < v <= 1.0 for v in values)
    assert all(a > b for a, b in zip(values, values[1:]))


def test_flat_four_percent_zero_rate_is_near_four_percent():
    curve = _curve_from(_FLAT_YIELDS)
    # Semi-annual par 4% is ~3.96% continuously compounded; the 5Y zero must be close.
    assert curve.zero_rate(5.0) == pytest.approx(0.0396, abs=2e-4)


def test_one_basis_point_parallel_bump_lowers_the_five_year_df():
    curve = _curve_from(_FLAT_YIELDS)
    bumped = curve.bumped(1.0)
    ratio = bumped.df(5.0) / curve.df(5.0)
    # d ln DF / dz = -t, so a 1bp zero move lowers DF(5Y) by about 5bp relative.
    # A par-yield bump moves the 5Y zero by a little under 1bp, hence the band.
    assert 4.5e-4 < 1.0 - ratio < 5.5e-4


def test_bootstrap_knots_are_sorted_and_start_at_unit_df():
    nodes = bootstrap_knots([(0.5, 0.04), (2.0, 0.04), (1.0, 0.04)])
    times = [t for t, _ in nodes]
    assert times == sorted(times)
    assert nodes[0] == (0.0, 1.0)


def test_interpolation_extrapolates_flat_zero_past_last_node():
    nodes = [(0.0, 1.0), (1.0, 0.96)]
    assert interpolate_df(nodes, 2.0) == pytest.approx(0.96 ** 2, rel=1e-12)


# ── schedules ─────────────────────────────────────────────────────────


def test_semiannual_schedule_for_five_years_has_ten_periods():
    periods = schedule(5.0, 2)
    assert len(periods) == 10
    assert periods[-1] == (4.5, 5.0)


def test_stub_period_ends_at_maturity():
    periods = schedule(1.25, 2)
    assert periods[-1] == (1.0, 1.25)
    assert len(periods) == 3


def test_empty_schedule_for_non_positive_maturity():
    assert schedule(0.0, 4) == []


def test_cash_date_adds_year_fraction_to_as_of():
    assert cash_date("2026-11-20", 1.0) == "2027-11-20"
    assert cash_date(None, 1.0) is None


# ── input parsing ─────────────────────────────────────────────────────


def test_to_float_accepts_locale_comma_and_rejects_junk():
    assert to_float("1,5") == 1.5
    assert to_float(" 2.25 ") == 2.25
    assert to_float("abc") is None
    assert to_float(float("nan")) is None
    assert to_float(True) is None
    assert to_float(None) is None


def test_to_bool_and_choice_defaults():
    assert to_bool(None, True) is True
    assert to_bool("off", True) is False
    assert to_choice("PAYER", ("payer", "receiver"), "payer") == "payer"
    assert to_choice("Receiver", ("payer", "receiver"), "payer") == "receiver"
    assert to_choice("collar", ("payer", "receiver"), "payer") is None
    assert to_choice(None, ("payer",), "payer") == "payer"


# ── fetch seam: outages and partial curves ──────────────────────────


def test_fetch_builds_curve_from_served_series_and_records_dates():
    client = FakeFred(_FLAT_YIELDS)
    curve, reason = _run(fetch_treasury_curve(client))
    assert reason == ""
    assert curve is not None
    assert curve.as_of == "2026-11-20"
    assert curve.max_tenor_years == 30.0
    assert len(client.urls) == 11


def test_fetch_with_no_series_returns_none_not_a_model_curve():
    curve, reason = _run(fetch_treasury_curve(FakeFred({})))
    assert curve is None
    assert "fewer than two" in reason


def test_partial_curve_reports_its_longest_tenor_honestly():
    served = {sid: v for sid, v in _FLAT_YIELDS.items() if sid != "DGS30"}
    curve, _ = _run(fetch_treasury_curve(FakeFred(served)))
    assert curve is not None
    assert curve.max_tenor_years == 20.0


def test_sofr_is_read_when_served_and_none_when_not():
    assert _run(fetch_sofr(FakeFred({}, sofr=3.9))) == {"value_pct": 3.9, "as_of": "2026-11-20"}
    # The FRED CSV TTL cache would replay the first value, so reset it before the second call.
    reset_fred_csv_cache()
    assert _run(fetch_sofr(FakeFred({}, sofr=None))) is None


def test_one_year_note_is_a_semiannual_par_bond_not_a_simple_bill():
    # A 1Y Treasury par yield is semi-annual bond-equivalent: DF(1Y) = 1 / (1 + y/2)^2 on a flat curve.
    curve = _curve_from(_FLAT_YIELDS)
    assert curve.df(1.0) == pytest.approx(1.0 / (1.0 + 0.02) ** 2, rel=1e-8)
    assert curve.df(1.0) != pytest.approx(1.0 / 1.04, rel=1e-6)
