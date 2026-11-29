"""CDSW CDS Pricer — calibration, upfront identity and honest states (network mocked).

The Treasury curve is served by an injected fake FRED client (the
``_http_client`` seam). No test reaches the network.
"""

from __future__ import annotations

import asyncio
import math
import sys
from pathlib import Path

import pytest

_HERE = Path(__file__).resolve()
_BACKEND_DIR = _HERE.parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from showme.engine.core.base_function import FunctionDeps  # noqa: E402
from showme.engine.functions._fred_csv import reset_fred_csv_cache  # noqa: E402
from showme.engine.functions.derivative._rates_curve import build_curve  # noqa: E402
from showme.engine.functions.derivative.cdsw import (  # noqa: E402
    CDSWFunction,
    calibrate_hazard,
    par_spread,
    premium_rpv01,
    protection_per_unit,
)

_FLAT = {
    "DGS1MO": 4.0, "DGS3MO": 4.0, "DGS6MO": 4.0, "DGS1": 4.0, "DGS2": 4.0, "DGS3": 4.0,
    "DGS5": 4.0, "DGS7": 4.0, "DGS10": 4.0, "DGS20": 4.0, "DGS30": 4.0,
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
    def __init__(self, values: dict[str, float]) -> None:
        self.values = values
        self.urls: list[str] = []

    async def get(self, url, timeout=None):
        self.urls.append(url)
        sid = url.rsplit("id=", 1)[-1]
        if sid not in self.values:
            raise RuntimeError(f"{sid} not served")
        return _Resp(f"observation_date,value\n2026-11-20,{self.values[sid]}\n")


def _run(coro):
    return asyncio.run(coro)


def _fn(client: FakeFred) -> CDSWFunction:
    fn = CDSWFunction(FunctionDeps())
    fn._http_client = client
    return fn


def _curve(yields_pct: dict[str, float]):
    names = {
        "DGS1MO": ("1M", 1 / 12), "DGS3MO": ("3M", 0.25), "DGS6MO": ("6M", 0.5), "DGS1": ("1Y", 1.0),
        "DGS2": ("2Y", 2.0), "DGS3": ("3Y", 3.0), "DGS5": ("5Y", 5.0), "DGS7": ("7Y", 7.0),
        "DGS10": ("10Y", 10.0), "DGS20": ("20Y", 20.0), "DGS30": ("30Y", 30.0),
    }
    rows = [(names[s][0], names[s][1], pct / 100.0) for s, pct in yields_pct.items()]
    return build_curve(rows, {label: "2026-11-20" for label, _, _ in rows})


# ── calibration and the par identity ─────────────────────────────────


def test_calibrated_hazard_reproduces_the_market_spread():
    curve = _curve(_FLAT)
    for spread_bps in (25.0, 120.0, 650.0):
        h = calibrate_hazard(curve, spread_bps / 1e4, 5.0, 0.40)
        assert par_spread(curve, h, 5.0, 0.40) * 1e4 == pytest.approx(spread_bps, abs=1e-6)


def test_small_spread_hazard_is_close_to_credit_triangle():
    curve = _curve(_FLAT)
    h = calibrate_hazard(curve, 0.0020, 5.0, 0.40)
    assert h == pytest.approx(0.0020 / 0.60, rel=0.05)


def test_zero_spread_gives_zero_hazard():
    assert calibrate_hazard(_curve(_FLAT), 0.0, 5.0, 0.40) == 0.0


def test_protection_and_premium_legs_are_positive_and_risky_annuity_below_riskless():
    curve = _curve(_FLAT)
    h = 0.02
    riskless = sum(0.25 * curve.df(end) for end in [0.25 * k for k in range(1, 21)])
    rpv01 = premium_rpv01(curve, h, 5.0)
    assert 0 < rpv01 < riskless
    assert protection_per_unit(curve, h, 5.0, 0.40) > 0


# ── upfront identity and sign ───────────────────────────────────────


def test_upfront_equals_spread_minus_coupon_times_risky_annuity():
    res = _run(_fn(FakeFred(_FLAT)).execute(spread_bps=120, recovery_pct=40, coupon_bps=100, notional=10_000_000))
    data = res.data
    assert data["status"] == "ok"
    rpv01 = data["risky_pv01"] / (10_000_000 * 1e-4)
    expected = (120 - 100) / 1e4 * rpv01 * 10_000_000
    assert data["upfront_value"] == pytest.approx(expected, rel=1e-4)
    assert data["upfront_points"] == pytest.approx(expected / 10_000_000 * 100, rel=1e-4)


def test_coupon_equal_to_par_spread_gives_near_zero_upfront():
    first = _run(_fn(FakeFred(_FLAT)).execute(spread_bps=150, recovery_pct=40, coupon_bps=100))
    par_bps = first.data["breakeven_spread_bps"]
    res = _run(_fn(FakeFred(_FLAT)).execute(spread_bps=150, recovery_pct=40, coupon_bps=par_bps))
    assert abs(res.data["upfront_value"]) < 1.0


def test_spread_above_coupon_pays_the_buyer_and_below_costs_the_buyer():
    wide = _run(_fn(FakeFred(_FLAT)).execute(spread_bps=500, recovery_pct=40, coupon_bps=100))
    tight = _run(_fn(FakeFred(_FLAT)).execute(spread_bps=50, recovery_pct=40, coupon_bps=100))
    assert wide.data["upfront_value"] > 0
    assert tight.data["upfront_value"] < 0


def test_breakeven_spread_equals_supplied_spread():
    res = _run(_fn(FakeFred(_FLAT)).execute(spread_bps=120, recovery_pct=40))
    assert res.data["breakeven_spread_bps"] == pytest.approx(120.0, abs=1e-6)


def test_hazard_and_survival_are_consistent_with_a_flat_hazard():
    res = _run(_fn(FakeFred(_FLAT)).execute(spread_bps=120, recovery_pct=40, maturity_years=5))
    h = res.data["hazard_rate"] / 100.0
    assert res.data["survival_probability"] == pytest.approx(100.0 * math.exp(-h * 5), rel=1e-5)
    assert res.data["hazard_term_structure"] == "flat"


def test_survival_starts_at_one_and_never_rises():
    res = _run(_fn(FakeFred(_FLAT)).execute(spread_bps=300, recovery_pct=40, maturity_years=5))
    values = [row["survival_pct"] for row in res.data["survival_curve"]]
    assert values[0] == 100.0
    assert all(a >= b for a, b in zip(values, values[1:]))
    assert res.data["premium_payments"] == 20


# ── honest states ────────────────────────────────────────────────────


def test_missing_spread_is_input_required_and_prices_nothing():
    res = _run(_fn(FakeFred(_FLAT)).execute(recovery_pct=40))
    assert res.data["status"] == "input_required"
    assert res.data["missing_inputs"] == ["spread_bps"]
    assert "upfront_value" not in res.data
    assert res.data["rows"] == []


def test_missing_recovery_is_input_required_never_assumed():
    res = _run(_fn(FakeFred(_FLAT)).execute(spread_bps=120))
    assert res.data["status"] == "input_required"
    assert res.data["missing_inputs"] == ["recovery_pct"]
    assert "upfront_value" not in res.data


def test_recovery_of_one_hundred_percent_is_invalid():
    res = _run(_fn(FakeFred(_FLAT)).execute(spread_bps=120, recovery_pct=100))
    assert res.data["status"] == "input_error"


def test_non_numeric_spread_is_input_error_not_zero():
    res = _run(_fn(FakeFred(_FLAT)).execute(spread_bps="wide", recovery_pct=40))
    assert res.data["status"] == "input_error"
    assert "upfront_value" not in res.data


def test_curve_outage_is_provider_unavailable_with_no_price():
    res = _run(_fn(FakeFred({})).execute(spread_bps=120, recovery_pct=40))
    assert res.data["status"] == "provider_unavailable"
    assert "upfront_value" not in res.data
    assert res.sources == []


def test_maturity_beyond_curve_is_input_error():
    served = {sid: v for sid, v in _FLAT.items() if sid != "DGS30"}
    res = _run(_fn(FakeFred(served)).execute(spread_bps=120, recovery_pct=40, maturity_years=25))
    assert res.data["status"] == "input_error"
