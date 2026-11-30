"""OVDV control strip: DTE window, strike window and the ATM vol estimator.

Covers the four controls end to end through ``OVDVFunction.execute``:
validation, the DTE filter, the strike-window filter on the smile wings, the
EWMA estimator and the explicit no-tenor and input-error states. The network
is never used: ``_close_series`` is replaced by a deterministic close path.
"""

from __future__ import annotations

import asyncio
import math
from statistics import NormalDist

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.fx import _funcs as fx
from showme.engine.functions.fx import _ovdv_controls as ctl


def _run(coro):
    return asyncio.run(coro)


def _closes(n: int, start: float = 1.10) -> list[float]:
    out = [start]
    for i in range(1, n):
        out.append(out[-1] * math.exp(0.004 * math.sin(i / 7.0) + (0.0005 if i % 3 else -0.0003)))
    return out


@pytest.fixture
def history(monkeypatch):
    closes = _closes(400)

    async def _fake_close_series(fn, pair, params):  # noqa: ARG001
        return closes

    monkeypatch.setattr(fx, "_close_series", _fake_close_series)
    return closes


@pytest.fixture
def no_history(monkeypatch):
    async def _empty(fn, pair, params):  # noqa: ARG001
        return []

    monkeypatch.setattr(fx, "_close_series", _empty)


def _tenor_labels(result) -> list[str]:
    return [row["tenor"] for row in result.data["series"]]


# --------------------------------------------------------------- registration


def test_ovdv_is_registered_so_the_app_can_call_it() -> None:
    assert FunctionRegistry.get("OVDV") is not None


# --------------------------------------------------------------- validation


def test_blank_controls_resolve_to_seed_defaults_and_say_so() -> None:
    controls, error = ctl.parse_controls(dte_min=None, dte_max="", strike_window_pct=None, iv_method=None)
    assert error is None
    assert controls is not None
    assert controls["dte_min"] is None and controls["dte_max"] is None
    assert controls["strike_window_pct"] == ctl.DEFAULT_STRIKE_WINDOW_PCT == 0.0
    assert controls["iv_method"] == ctl.DEFAULT_IV_METHOD == "realized_stdev"
    assert controls["source"] == {
        "dte_min": "unbounded",
        "dte_max": "unbounded",
        "strike_window_pct": "seed_default",
        "iv_method": "seed_default",
    }


@pytest.mark.parametrize(
    "kwargs, fragment",
    [
        ({"dte_min": 50, "dte_max": 10}, "greater than dte_max"),
        ({"dte_min": -1}, "dte_min must be"),
        ({"dte_max": "soon"}, "dte_max must be"),
        ({"dte_max": 99999}, "dte_max must be"),
        ({"strike_window_pct": 150}, "strike_window_pct must be"),
        ({"strike_window_pct": -5}, "strike_window_pct must be"),
        ({"iv_method": "newton"}, "iv_method 'newton' is not supported"),
    ],
)
def test_invalid_controls_are_named_not_silently_replaced(kwargs, fragment) -> None:
    base = {"dte_min": None, "dte_max": None, "strike_window_pct": None, "iv_method": None}
    controls, error = ctl.parse_controls(**{**base, **kwargs})
    assert controls is None
    assert error is not None and fragment in error


def test_user_values_are_marked_as_user_supplied() -> None:
    controls, error = ctl.parse_controls(dte_min=7, dte_max=90, strike_window_pct=8, iv_method="realized_ewma")
    assert error is None
    assert controls["source"] == {
        "dte_min": "user",
        "dte_max": "user",
        "strike_window_pct": "user",
        "iv_method": "user",
    }


# --------------------------------------------------------------- DTE window


def test_dte_window_keeps_only_tenors_whose_calendar_days_fall_inside() -> None:
    tenors = fx._parse_tenors("1W,1M,3M,6M,1Y", default=("3M",))
    kept, dropped = ctl.split_tenors_by_dte(tenors, 31, 120)
    assert [t["label"] for t in kept] == ["3M"]
    assert dropped == ["1W", "1M", "6M", "1Y"]


def test_one_month_is_thirty_point_four_calendar_days() -> None:
    assert ctl.tenor_days(1 / 12) == pytest.approx(30.4166, rel=1e-4)


def test_default_run_has_no_dte_exclusions(history) -> None:
    result = _run(fx.OVDVFunction().execute(pair="EURUSD"))
    assert result.data["excluded_tenors"] == []
    assert result.data["tenors"] == ["1W", "1M", "3M", "6M", "1Y"]
    assert result.data["controls"]["source"]["dte_max"] == "unbounded"


def test_dte_max_drops_longer_tenors_and_names_them(history) -> None:
    result = _run(fx.OVDVFunction().execute(pair="EURUSD", dte_max=20))
    assert result.data.get("status") in (None, "ok")
    assert result.data["tenors"] == ["1W"]
    assert _tenor_labels(result) == ["1W"]
    assert result.data["excluded_tenors"] == ["1M", "3M", "6M", "1Y"]
    assert result.data["tenors_requested"] == ["1W", "1M", "3M", "6M", "1Y"]
    joined = " | ".join(result.warnings)
    assert "3M" in joined and "6M" in joined and "1Y" in joined
    assert {row["tenor"] for row in result.data["surface"]} == {"1W"}


def test_no_tenor_inside_the_window_is_an_explicit_state_not_a_surface(history) -> None:
    result = _run(fx.OVDVFunction().execute(pair="EURUSD", tenors="6M,1Y", dte_max=30))
    assert result.data["status"] == "no_tenors_in_range"
    assert result.data["surface"] == []
    assert result.data["series"] == []
    assert "inside the DTE window" in result.data["reason"]
    assert result.data["excluded_tenors"] == ["6M", "1Y"]


def test_inverted_dte_window_is_an_input_error_and_fetches_nothing(monkeypatch) -> None:
    async def _must_not_fetch(fn, pair, params):  # noqa: ARG001
        raise AssertionError("an invalid control must not reach the history provider")

    monkeypatch.setattr(fx, "_close_series", _must_not_fetch)
    result = _run(fx.OVDVFunction().execute(pair="EURUSD", dte_min=60, dte_max=10))
    assert result.data["status"] == "input_error"
    assert result.data["surface"] == []
    assert "greater than dte_max" in result.data["reason"]


def test_unknown_iv_method_is_an_input_error(monkeypatch) -> None:
    async def _must_not_fetch(fn, pair, params):  # noqa: ARG001
        raise AssertionError("an invalid control must not reach the history provider")

    monkeypatch.setattr(fx, "_close_series", _must_not_fetch)
    result = _run(fx.OVDVFunction().execute(pair="EURUSD", iv_method="newton"))
    assert result.data["status"] == "input_error"
    assert "realized_stdev" in result.data["reason"]


# --------------------------------------------------------------- strike window


def test_delta_strike_offsets_follow_black_76_forward_delta() -> None:
    assert ctl.delta_strike_offset("ATM", 0.085, 1.0) == 0.0
    # 25C at 1Y: d1 = N^-1(0.25); K/F - 1 = exp(-d1*sigma*sqrt(T) + sigma^2*T/2) - 1.
    expected_25c = math.exp(-NormalDist().inv_cdf(0.25) * 0.085 + 0.5 * 0.085**2) - 1.0
    assert ctl.delta_strike_offset("25C", 0.085, 1.0) == pytest.approx(expected_25c)
    assert ctl.delta_strike_offset("25C", 0.085, 1.0) == pytest.approx(0.0628, abs=1e-4)
    assert ctl.delta_strike_offset("10P", 0.085, 1.0) == pytest.approx(-0.1000, abs=1e-4)
    assert ctl.delta_strike_offset("10P", 0.085, 0.0) is None  # no tenor, no offset


def test_zero_window_keeps_every_bucket_and_a_window_drops_deep_wings() -> None:
    assert ctl.inside_strike_window("10P", 0.085, 1.0, 0.0) is True
    assert ctl.inside_strike_window("10P", 0.085, 1.0, 6.0) is False
    assert ctl.inside_strike_window("25P", 0.085, 1.0, 6.0) is True
    assert ctl.inside_strike_window("ATM", 0.085, 1.0, 1.0) is True


def test_strike_window_removes_wings_from_the_surface_and_says_which(history) -> None:
    result = _run(
        fx.OVDVFunction().execute(
            pair="EURUSD",
            tenors="1Y",
            atm_vol=0.085,
            risk_reversal_25d=0.002,
            butterfly_25d=0.0015,
            strike_window_pct=8,
        )
    )
    deltas = sorted(row["delta"] for row in result.data["surface"])
    assert deltas == ["25C", "25P", "ATM"]
    assert result.data["removed_cells"] == ["1Y 10P", "1Y 10C"]
    assert any("left out 2 wing cell(s)" in w and "1Y 10P" in w for w in result.warnings)
    assert result.data["controls"]["strike_window_pct"] == 8.0
    assert result.data["controls"]["source"]["strike_window_pct"] == "user"


def test_strike_window_is_a_no_op_without_a_quoted_smile(history) -> None:
    result = _run(fx.OVDVFunction().execute(pair="EURUSD", strike_window_pct=5))
    assert result.data["removed_cells"] == []
    assert {row["delta"] for row in result.data["surface"]} == {"ATM"}
    # The window is set but cannot act, so the result must say so rather than look applied.
    assert any("strike window +/-5% has no effect" in w for w in result.warnings)


def test_a_one_sided_smile_quote_is_named_and_not_used(history) -> None:
    result = _run(
        fx.OVDVFunction().execute(pair="EURUSD", tenors="1M", risk_reversal_25d=0.002)
    )
    assert result.data["smile_source"] == "not_quoted"
    assert result.data["risk_reversal_25d_pct"] is None
    assert any("must both be supplied" in w for w in result.warnings)


@pytest.mark.parametrize(
    "kwargs",
    [
        {"risk_reversal_25d": "abc", "butterfly_25d": 0.0015},
        {"risk_reversal_25d": 0.5, "butterfly_25d": 0.0015},
        {"risk_reversal_25d": 0.002, "butterfly_25d": -0.001},
        {"risk_reversal_25d": float("nan"), "butterfly_25d": 0.0015},
    ],
)
def test_an_invalid_smile_quote_is_an_input_error_not_a_crash(monkeypatch, kwargs) -> None:
    async def _must_not_fetch(fn, pair, params):  # noqa: ARG001
        raise AssertionError("an invalid quote must not reach the history provider")

    monkeypatch.setattr(fx, "_close_series", _must_not_fetch)
    result = _run(fx.OVDVFunction().execute(pair="EURUSD", **kwargs))
    assert result.data["status"] == "input_error"
    assert result.data["surface"] == []
    assert "decimal vol" in result.data["reason"]


def test_a_blank_quote_is_not_quoted_and_no_seed_number_is_substituted() -> None:
    assert ctl.parse_smile_quotes(None, None) == (None, None, None)
    assert ctl.parse_smile_quotes("", "  ") == (None, None, None)
    assert ctl.parse_smile_quotes(-0.002, 0.0015) == (-0.002, 0.0015, None)


def test_without_one_month_the_atm_card_is_a_gap_not_a_neighbour_or_zero(history) -> None:
    result = _run(fx.OVDVFunction().execute(pair="EURUSD", tenors="1W,3M", dte_max=60))
    assert result.data["surface"]
    assert result.data["atm_1m_vol_pct"] is None
    assert result.data["atm_vol_pct"] is None
    assert result.data["cards"]["atm_vol_pct"] is None
    assert result.data["series"][0]["atm_vol_pct"] is not None


# --------------------------------------------------------------- vol estimator


def test_ewma_of_constant_magnitude_returns_is_that_magnitude_annualized() -> None:
    returns = [0.01 if i % 2 == 0 else -0.01 for i in range(60)]
    assert ctl.ewma_annualized_vol(returns) == pytest.approx(0.01 * math.sqrt(252), rel=1e-9)
    assert ctl.ewma_annualized_vol([0.01]) is None


def test_ewma_estimator_anchors_the_atm_curve_and_is_labelled(history) -> None:
    result = _run(fx.OVDVFunction().execute(pair="EURUSD", tenors="1M", iv_method="realized_ewma"))
    assert result.data["vol_source"] == "live_realized_vol"
    assert result.data["controls"]["iv_method"] == "realized_ewma"
    assert result.data["controls"]["source"]["iv_method"] == "user"

    returns = fx._log_returns(history)[-21:]
    expected_pct = round(ctl.ewma_annualized_vol(returns) * 100, 4)
    assert result.data["series"][0]["atm_vol_pct"] == expected_pct
    assert "realized_ewma" in result.data["methodology"]


def test_stdev_estimator_remains_the_default_anchor(history) -> None:
    default = _run(fx.OVDVFunction().execute(pair="EURUSD", tenors="1M"))
    stdev = _run(fx.OVDVFunction().execute(pair="EURUSD", tenors="1M", iv_method="realized_stdev"))
    assert default.data["series"][0]["atm_vol_pct"] == stdev.data["series"][0]["atm_vol_pct"]
    assert default.data["controls"]["source"]["iv_method"] == "seed_default"


def test_iv_method_is_reported_as_ignored_when_an_explicit_atm_is_given() -> None:
    result = _run(fx.OVDVFunction().execute(pair="EURUSD", atm_vol=0.09, iv_method="realized_ewma"))
    assert any("iv_method realized_ewma is not used" in w for w in result.warnings)
    assert result.data["series"][0]["atm_vol_pct"] == 9.0


# --------------------------------------------------------------- honest no-history state


def test_no_history_keeps_the_controls_visible_on_the_unavailable_state(no_history) -> None:
    result = _run(fx.OVDVFunction().execute(pair="EURUSD", dte_max=60, iv_method="realized_ewma"))
    assert result.data["status"] == "provider_unavailable"
    assert result.data["surface"] == []
    assert result.data["controls"]["dte_max"] == 60.0
    assert result.data["controls"]["iv_method"] == "realized_ewma"
    assert result.data["excluded_tenors"] == ["3M", "6M", "1Y"]
