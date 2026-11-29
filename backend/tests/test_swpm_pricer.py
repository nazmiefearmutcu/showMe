"""SWPM Swap Manager — pricing, DV01, honest states (network mocked).

FRED is reached only through the injected ``_http_client`` seam, so no test
touches the network. The fake serves a flat or sloped Treasury curve.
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

from showme.engine.core.base_function import FunctionDeps  # noqa: E402
from showme.engine.functions._fred_csv import reset_fred_csv_cache  # noqa: E402
from showme.engine.functions.derivative.swpm import (  # noqa: E402
    SWPMFunction,
    SwapInputs,
    _parse_inputs,
    par_rate,
    price_swap,
)
from showme.engine.functions.derivative._rates_curve import build_curve  # noqa: E402

_FLAT = {
    "DGS1MO": 4.0, "DGS3MO": 4.0, "DGS6MO": 4.0, "DGS1": 4.0, "DGS2": 4.0, "DGS3": 4.0,
    "DGS5": 4.0, "DGS7": 4.0, "DGS10": 4.0, "DGS20": 4.0, "DGS30": 4.0,
}
_SLOPED = {
    "DGS1MO": 3.0, "DGS3MO": 3.2, "DGS6MO": 3.4, "DGS1": 3.6, "DGS2": 3.9, "DGS3": 4.1,
    "DGS5": 4.3, "DGS7": 4.5, "DGS10": 4.6, "DGS20": 4.8, "DGS30": 4.9,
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
    def __init__(self, values: dict[str, float], sofr: float | None = 3.9, date: str = "2026-11-20") -> None:
        self.values = values
        self.sofr = sofr
        self.date = date
        self.urls: list[str] = []

    async def get(self, url, timeout=None):
        self.urls.append(url)
        sid = url.rsplit("id=", 1)[-1]
        if sid == "SOFR":
            if self.sofr is None:
                raise RuntimeError("no SOFR")
            return _Resp(f"observation_date,value\n{self.date},{self.sofr}\n")
        if sid not in self.values:
            raise RuntimeError(f"{sid} not served")
        return _Resp(f"observation_date,value\n{self.date},{self.values[sid]}\n")


def _run(coro):
    return asyncio.run(coro)


def _fn(client: FakeFred) -> SWPMFunction:
    fn = SWPMFunction(FunctionDeps())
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


def _inputs(**overrides) -> SwapInputs:
    base = dict(notional=10_000_000.0, tenor_years=5.0, fixed_rate=0.04, direction="PAYER",
                fixed_freq=2, float_freq=4, use_sofr=False)
    base.update(overrides)
    return SwapInputs(**base)


# ── pricing core ─────────────────────────────────────────────────────


def test_value_at_par_rate_is_zero():
    curve = _curve(_SLOPED)
    base = price_swap(curve, _inputs(fixed_rate=None), None)
    k_par = par_rate(base, 10_000_000.0)
    priced = price_swap(curve, _inputs(fixed_rate=k_par), None)
    assert priced.value == pytest.approx(0.0, abs=1e-3)


def test_payer_and_receiver_are_equal_and_opposite():
    curve = _curve(_SLOPED)
    payer = price_swap(curve, _inputs(direction="PAYER", fixed_rate=0.035), None)
    receiver = price_swap(curve, _inputs(direction="RECEIVER", fixed_rate=0.035), None)
    assert payer.value == pytest.approx(-receiver.value, rel=1e-12)


def test_fixed_rate_below_par_gives_positive_payer_value():
    curve = _curve(_FLAT)
    base = price_swap(curve, _inputs(fixed_rate=None), None)
    k_par = par_rate(base, 10_000_000.0)
    assert price_swap(curve, _inputs(fixed_rate=k_par - 0.005), None).value > 0
    assert price_swap(curve, _inputs(fixed_rate=k_par + 0.005), None).value < 0


def test_par_rate_is_close_to_four_percent_on_a_flat_four_percent_curve():
    curve = _curve(_FLAT)
    base = price_swap(curve, _inputs(fixed_rate=None), None)
    assert par_rate(base, 10_000_000.0) == pytest.approx(0.0399, abs=3e-4)


def test_fixed_leg_pv_is_notional_times_rate_times_annuity():
    curve = _curve(_FLAT)
    priced = price_swap(curve, _inputs(fixed_rate=0.04), None)
    assert priced.fixed_pv == pytest.approx(10_000_000.0 * 0.04 * priced.annuity, rel=1e-12)


def test_first_sofr_fixing_replaces_only_the_first_floating_rate():
    curve = _curve(_FLAT)
    plain = price_swap(curve, _inputs(fixed_rate=None), None)
    fixed = price_swap(curve, _inputs(fixed_rate=None), 0.039)
    assert fixed.float_rows[0]["rate_source"] == "sofr_fixing"
    assert fixed.float_rows[0]["rate_pct"] == pytest.approx(3.9)
    assert all(row["rate_source"] == "curve_forward" for row in fixed.float_rows[1:])
    assert plain.float_pv != pytest.approx(fixed.float_pv)


def test_schedule_lengths_match_frequency():
    priced = price_swap(_curve(_FLAT), _inputs(fixed_rate=0.04), None)
    assert len(priced.fixed_rows) == 10
    assert len(priced.float_rows) == 20


# ── parsing ──────────────────────────────────────────────────────────


def test_parse_flags_out_of_range_inputs():
    inputs, problems = _parse_inputs({"tenor_years": 45})
    assert inputs is None
    assert any("tenor_years" in p for p in problems)


def test_parse_flags_non_numeric_notional():
    inputs, problems = _parse_inputs({"notional": "lots"})
    assert inputs is None
    assert any("notional" in p for p in problems)


def test_parse_accepts_locale_comma_fixed_rate():
    inputs, problems = _parse_inputs({"tenor_years": "5", "fixed_rate_pct": "4,25"})
    assert problems == []
    assert inputs is not None
    assert inputs.fixed_rate == pytest.approx(0.0425)


# ── execute: the envelope and the honest states ──────────────────────


def test_execute_values_the_swap_on_the_treasury_curve():
    res = _run(_fn(FakeFred(_SLOPED)).execute(tenor_years=5, fixed_rate_pct=4.0))
    data = res.data
    assert data["status"] == "ok"
    assert data["as_of"] == "2026-11-20"
    assert "Treasury" in data["curve_basis"]
    assert data["swap_value"] is not None
    assert data["fixed_leg_pv"] is not None
    assert data["dv01"]["position"] is not None
    assert res.sources == ["fred", "fred:SOFR"]
    assert res.metadata["live"] is True


def test_missing_fixed_rate_is_input_required_with_null_value_not_zero():
    res = _run(_fn(FakeFred(_SLOPED)).execute(tenor_years=5))
    data = res.data
    assert data["status"] == "input_required"
    assert data["missing_inputs"] == ["fixed_rate_pct"]
    assert data["swap_value"] is None
    assert data["fixed_leg_pv"] is None
    assert data["dv01"]["fixed_leg"] is None
    assert data["par_swap_rate"] is not None
    assert data["floating_leg_pv"] is not None


def test_dv01_legs_sum_to_position_dv01_and_fixed_leg_is_negative_for_payer():
    res = _run(_fn(FakeFred(_SLOPED)).execute(tenor_years=5, fixed_rate_pct=4.0))
    dv01 = res.data["dv01"]
    assert dv01["floating_leg"] - dv01["fixed_leg"] == pytest.approx(dv01["position"], abs=0.05)
    assert dv01["fixed_leg"] < 0 < dv01["floating_leg"]


def test_tenor_beyond_longest_curve_point_is_input_error_not_extrapolation():
    served = {sid: v for sid, v in _SLOPED.items() if sid != "DGS30"}
    res = _run(_fn(FakeFred(served)).execute(tenor_years=25, fixed_rate_pct=4.0))
    assert res.data["status"] == "input_error"
    assert res.data["rows"] == []


def test_curve_outage_is_provider_unavailable_and_returns_no_rows():
    res = _run(_fn(FakeFred({})).execute(tenor_years=5, fixed_rate_pct=4.0))
    assert res.data["status"] == "provider_unavailable"
    assert res.data["fixed_schedule"] == []
    assert res.sources == []
    assert res.metadata["live"] is False


def test_sofr_outage_projects_every_period_from_curve_and_says_so():
    res = _run(_fn(FakeFred(_SLOPED, sofr=None)).execute(tenor_years=5, fixed_rate_pct=4.0))
    assert res.data["status"] == "ok"
    assert res.data["first_floating_fixing"]["source"] == "curve_forward"
    assert res.sources == ["fred"]
    assert any("SOFR" in w for w in res.warnings)


def test_no_network_is_touched_when_a_client_is_injected():
    client = FakeFred(_FLAT)
    _run(_fn(client).execute(tenor_years=5, fixed_rate_pct=4.0))
    assert client.urls
    assert all("fredgraph.csv" in url for url in client.urls)
