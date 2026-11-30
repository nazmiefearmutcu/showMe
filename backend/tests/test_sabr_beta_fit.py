"""SABR calibration with beta fitted alongside (alpha, rho, nu).

Smiles are generated from the Hagan formula with known beta, so recovery is exact
up to the optimiser tolerance. No network.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from showme.engine.services.sabr_localvol import (
    BETA_BOUND_TOL,
    calibrate_sabr,
    sabr_grid,
    sabr_vol,
)
from showme.engine.services.vol_surface import build_surface_analytics

NOW = datetime(2026, 11, 29, 15, 0, tzinfo=timezone.utc)
STRIKES = [80.0, 85.0, 90.0, 95.0, 100.0, 105.0, 110.0, 115.0, 120.0]


def _smile(alpha: float, beta: float, rho: float, nu: float, t: float = 0.25) -> list[float]:
    return [sabr_vol(100.0, k, t, alpha, beta, rho, nu) for k in STRIKES]


@pytest.mark.parametrize("true_beta", [0.05, 0.3, 0.7])
def test_fitted_beta_recovers_the_generating_beta(true_beta: float) -> None:
    fit = calibrate_sabr(100.0, 0.25, STRIKES, _smile(0.22, true_beta, -0.35, 0.55))
    assert fit["status"] == "ok"
    assert fit["beta_fitted"] is True
    assert fit["beta"] == pytest.approx(true_beta, abs=1e-3)
    assert fit["alpha"] == pytest.approx(0.22, rel=1e-3)
    assert fit["rho"] == pytest.approx(-0.35, abs=1e-3)
    assert fit["nu"] == pytest.approx(0.55, rel=1e-3)
    assert fit["beta_at_bound"] is False


def test_fitted_beta_is_always_inside_the_bounds() -> None:
    fit = calibrate_sabr(100.0, 0.25, STRIKES, _smile(0.3, 0.9, -0.2, 0.4))
    assert fit["beta_bounds"] == [0.0, 1.0]
    assert 0.0 <= fit["beta"] <= 1.0
    assert fit["status"] == "ok"


def test_beta_near_the_lognormal_bound_stays_inside_and_fits_well() -> None:
    # beta = 1 is weakly identified against rho and nu on one smile, so the recovered beta
    # may sit below 1; it must stay inside [0, 1] and the smile must still be fitted.
    fit = calibrate_sabr(100.0, 0.25, STRIKES, _smile(0.2, 1.0, -0.3, 0.4))
    assert 0.8 <= fit["beta"] <= 1.0
    assert fit["rmse"] < 1e-4
    assert fit["status"] == "ok"


def test_beta_at_bound_flag_matches_the_fitted_value() -> None:
    fit = calibrate_sabr(100.0, 0.25, STRIKES, _smile(0.22, 0.3, -0.35, 0.55))
    assert fit["beta_at_bound"] == (fit["beta"] <= BETA_BOUND_TOL or fit["beta"] >= 1.0 - BETA_BOUND_TOL)


def test_fixed_beta_is_reported_as_given_and_not_fitted() -> None:
    fit = calibrate_sabr(100.0, 0.25, STRIKES, _smile(0.22, 0.5, -0.35, 0.55),
                         fit_beta=False, beta=0.5)
    assert fit["beta_fitted"] is False
    assert fit["beta"] == 0.5
    assert fit["alpha"] == pytest.approx(0.22, rel=1e-3)


def test_fixed_beta_off_the_true_value_leaves_a_larger_residual() -> None:
    vols = _smile(0.22, 0.3, -0.35, 0.55)
    free = calibrate_sabr(100.0, 0.25, STRIKES, vols)
    fixed = calibrate_sabr(100.0, 0.25, STRIKES, vols, fit_beta=False, beta=0.5)
    assert free["rmse"] < fixed["rmse"]


def test_out_of_range_starting_beta_is_rejected() -> None:
    with pytest.raises(ValueError):
        calibrate_sabr(100.0, 0.25, STRIKES, _smile(0.2, 0.5, -0.3, 0.4), beta=1.5)


def test_failed_fit_reports_no_beta() -> None:
    fit = calibrate_sabr(100.0, 0.25, STRIKES[:3], [0.2, 0.2, 0.2])
    assert fit["status"] == "insufficient_points"
    assert fit["beta"] is None
    assert fit["beta_at_bound"] is None


def test_sabr_grid_uses_the_fitted_beta() -> None:
    fit = calibrate_sabr(100.0, 0.25, STRIKES, _smile(0.22, 0.3, -0.35, 0.55))
    grid = sabr_grid([100.0], [0.25], [100.0], [fit])
    expected = sabr_vol(100.0, 100.0, 0.25, fit["alpha"], fit["beta"], fit["rho"], fit["nu"])
    assert grid[0][0] == pytest.approx(expected, rel=1e-6)


def test_surface_analytics_reports_the_fitted_beta_per_expiry() -> None:
    rows = []
    spot = 100.0
    for days in (30, 60):
        expiry = (NOW.date() + timedelta(days=days)).isoformat()
        for k in STRIKES:
            side = "CALL" if k >= spot else "PUT"
            vol = 0.2 + 0.1 * ((k / spot) - 1.0) ** 2
            rows.append({"expiry": expiry, "strike": k, "option_type": side, "vol": vol,
                         "mid": 1.0, "bid": 0.95, "ask": 1.05, "volume": 1.0,
                         "open_interest": 50.0})
    out = build_surface_analytics(rows, spot=spot, risk_free=0.04, dividend_yield=0.01, now=NOW)
    for fit in out["sabr"]:
        assert fit["beta_fitted"] is True
        assert fit["beta"] is not None and 0.0 <= fit["beta"] <= 1.0
    assert "beta fitted" in out["methods"]["sabr"]


def test_four_points_are_not_enough_to_fit_beta() -> None:
    # Four parameters on four points leave no spare point: the fit would be exact and beta unidentified.
    vols = _smile(0.22, 0.3, -0.35, 0.55)
    fit = calibrate_sabr(100.0, 0.25, STRIKES[:4], vols[:4])
    assert fit["status"] == "insufficient_points"
    assert fit["beta"] is None


def test_four_points_still_fit_with_beta_held_fixed() -> None:
    vols = _smile(0.22, 0.3, -0.35, 0.55)
    fit = calibrate_sabr(100.0, 0.25, STRIKES[:4], vols[:4], fit_beta=False, beta=0.3)
    assert fit["status"] == "ok"
    assert fit["beta"] == 0.3
    assert fit["beta_fitted"] is False


def test_entered_beta_is_a_start_and_the_fit_is_no_worse_than_it() -> None:
    vols = _smile(0.22, 0.3, -0.35, 0.55)
    from_start = calibrate_sabr(100.0, 0.25, STRIKES, vols, beta=0.3)
    default = calibrate_sabr(100.0, 0.25, STRIKES, vols)
    assert from_start["status"] == "ok"
    assert from_start["beta"] == pytest.approx(0.3, abs=1e-3)
    assert from_start["rmse"] <= default["rmse"] + 1e-12
