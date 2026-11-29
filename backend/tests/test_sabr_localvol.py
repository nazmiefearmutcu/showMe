"""SABR smile fit and Dupire local vol: exact-formula checks, calibration recovery, honest gaps.

Smiles are generated from the SABR formula itself with known parameters, so the
calibration must recover them. No network: the surface integration test feeds
synthetic chain rows directly into ``build_surface_analytics``.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from showme.engine.services.sabr_localvol import (
    calibrate_sabr,
    dupire_local_vol,
    sabr_grid,
    sabr_vol,
)
from showme.engine.services.vol_surface import build_surface_analytics

NOW = datetime(2026, 11, 29, 15, 0, tzinfo=timezone.utc)


def test_atm_matches_closed_form() -> None:
    f, t, alpha, beta, rho, nu = 100.0, 1.0, 0.2, 0.5, -0.3, 0.4
    expected = (alpha / f ** (1 - beta)) * (
        1
        + (((1 - beta) ** 2 / 24) * alpha**2 / f ** (2 - 2 * beta)
           + rho * beta * nu * alpha / (4 * f ** (1 - beta))
           + (2 - 3 * rho**2) / 24 * nu**2) * t
    )
    assert sabr_vol(f, f, t, alpha, beta, rho, nu) == pytest.approx(expected, rel=1e-12)


def test_atm_is_limit_of_off_atm_formula() -> None:
    near = sabr_vol(100.0, 100.0 + 1e-7, 0.5, 0.25, 0.5, -0.2, 0.5)
    atm = sabr_vol(100.0, 100.0, 0.5, 0.25, 0.5, -0.2, 0.5)
    assert near == pytest.approx(atm, rel=1e-6)


def test_lognormal_limit_is_flat_smile() -> None:
    # beta=1, nu->0: the smile collapses to the constant alpha.
    for k in (80.0, 100.0, 120.0):
        assert sabr_vol(100.0, k, 1.0, 0.2, 1.0, 0.0, 1e-7) == pytest.approx(0.2, rel=1e-5)


@pytest.mark.parametrize(
    "args",
    [
        (0.0, 100.0, 1.0, 0.2, 0.5, 0.0, 0.4),
        (100.0, 100.0, 0.0, 0.2, 0.5, 0.0, 0.4),
        (100.0, 100.0, 1.0, 0.2, 0.5, 1.0, 0.4),
        (100.0, 100.0, 1.0, 0.2, 0.5, 0.0, -0.1),
        (100.0, float("nan"), 1.0, 0.2, 0.5, 0.0, 0.4),
    ],
)
def test_invalid_inputs_return_none(args: tuple) -> None:
    assert sabr_vol(*args) is None


def _smile(f: float, t: float, params: tuple[float, float, float], beta: float, strikes: list[float]) -> list[float]:
    alpha, rho, nu = params
    return [sabr_vol(f, k, t, alpha, beta, rho, nu) for k in strikes]


def test_calibration_recovers_known_parameters() -> None:
    f, t = 100.0, 0.25
    strikes = [80.0, 85.0, 90.0, 95.0, 100.0, 105.0, 110.0, 115.0, 120.0]
    truth = (0.22, -0.35, 0.55)
    vols = _smile(f, t, truth, 0.5, strikes)
    fit = calibrate_sabr(f, t, strikes, vols)
    assert fit["status"] == "ok"
    assert fit["alpha"] == pytest.approx(truth[0], rel=1e-3)
    assert fit["rho"] == pytest.approx(truth[1], abs=1e-3)
    assert fit["nu"] == pytest.approx(truth[2], rel=1e-3)
    assert fit["rmse"] < 1e-6
    assert fit["n_points"] == len(strikes)
    assert len(fit["residuals"]) == len(strikes)


def test_calibration_reports_insufficient_points_without_parameters() -> None:
    fit = calibrate_sabr(100.0, 0.25, [95.0, 100.0, 105.0], [0.2, 0.19, 0.2])
    assert fit["status"] == "insufficient_points"
    assert fit["alpha"] is None and fit["rho"] is None and fit["nu"] is None
    assert fit["residuals"] == []


def test_calibration_ignores_points_outside_moneyness_band() -> None:
    f, t = 100.0, 0.25
    strikes = [80.0, 90.0, 100.0, 110.0, 120.0]
    vols = _smile(f, t, (0.2, -0.2, 0.4), 0.5, strikes)
    # Deep wing far beyond |ln(K/F)| <= 0.5 must not be used.
    fit = calibrate_sabr(f, t, strikes + [1000.0], vols + [0.9])
    assert fit["n_points"] == len(strikes)
    assert fit["status"] == "ok"


def test_sabr_grid_is_null_without_a_fit() -> None:
    fits = [{"status": "insufficient_points"}, {"status": "ok", "alpha": 0.2, "beta": 0.5, "rho": -0.1, "nu": 0.4}]
    grid = sabr_grid([100.0, 100.0], [0.1, 0.2], [90.0, 100.0], fits)
    assert grid[0] == [None, None]
    assert grid[1][0] is not None and grid[1][1] is not None


def _flat_iv_grid(vol: float, n_t: int, n_k: int) -> tuple[list[float], list[float], list[list[float]]]:
    times = [0.1 * (i + 1) for i in range(n_t)]
    strikes = [80.0 + 40.0 * j / (n_k - 1) for j in range(n_k)]
    return times, strikes, [[vol] * n_k for _ in range(n_t)]


def test_dupire_flat_surface_returns_the_flat_vol() -> None:
    times, strikes, iv = _flat_iv_grid(0.23, 5, 9)
    lv = dupire_local_vol(100.0, 0.03, 0.01, times, strikes, iv)
    for i in range(1, len(times) - 1):
        # Outer strikes have no second neighbour on the grid, so they are gaps by design.
        assert lv[i][0] is None and lv[i][-1] is None
        for j in range(1, len(strikes) - 1):
            assert lv[i][j] == pytest.approx(0.23, abs=1e-6)


def test_dupire_edge_expiries_and_missing_cells_are_none() -> None:
    times, strikes, iv = _flat_iv_grid(0.2, 4, 7)
    iv[2][3] = None
    lv = dupire_local_vol(100.0, 0.0, 0.0, times, strikes, iv)
    assert all(v is None for v in lv[0]) and all(v is None for v in lv[-1])
    assert lv[2][3] is None


def test_dupire_never_reports_negative_local_variance() -> None:
    times, strikes, iv = _flat_iv_grid(0.2, 4, 7)
    # Total variance falling with time at one node makes dw/dT negative: that cell must be a gap.
    iv[2] = [0.05] * len(strikes)
    lv = dupire_local_vol(100.0, 0.0, 0.0, times, strikes, iv)
    assert all(v is None or v > 0 for line in lv for v in line)


def test_surface_analytics_carries_sabr_and_local_vol_grids() -> None:
    rows = []
    spot = 100.0
    for days in (30, 60, 90):
        expiry = (NOW.date() + timedelta(days=days)).isoformat()
        for k in (80.0, 85.0, 90.0, 95.0, 100.0, 105.0, 110.0, 115.0, 120.0):
            side = "CALL" if k >= spot else "PUT"
            vol = 0.2 + 0.1 * ((k / spot) - 1.0) ** 2 + 0.01 * (90 - days) / 60
            rows.append({"expiry": expiry, "strike": k, "option_type": side, "vol": vol,
                         "mid": 1.0, "bid": 0.95, "ask": 1.05, "volume": 10.0, "open_interest": 10.0})
    out = build_surface_analytics(rows, spot=spot, risk_free=0.04, dividend_yield=0.01, now=NOW)
    assert out["status"] == "ok"
    assert "sabr_iv" in out["grids"] and "local_vol" in out["grids"]
    assert len(out["sabr"]) == 3
    assert all(fit["status"] == "ok" for fit in out["sabr"])
    assert "sabr_iv" in out["methods"] and "local_vol" in out["methods"]
    assert out["grids"]["sabr_iv"][0][4] is not None


def test_sabr_grid_is_not_evaluated_outside_the_fitted_band() -> None:
    # Review fix: the model must not be extrapolated into wings the fit never saw.
    fits = [{"status": "ok", "alpha": 0.2, "beta": 0.5, "rho": -0.1, "nu": 0.4}]
    grid = sabr_grid([100.0], [0.5], [10.0, 90.0, 100.0, 1000.0], fits)
    assert grid[0][0] is None and grid[0][3] is None
    assert grid[0][1] is not None and grid[0][2] is not None


def test_dupire_neighbour_hole_is_a_gap_not_bridged() -> None:
    # Review fix: a missing strike in a neighbouring expiry must not be interpolated across.
    times, strikes, iv = _flat_iv_grid(0.2, 4, 7)
    iv[0][3] = None
    lv = dupire_local_vol(100.0, 0.03, 0.0, times, strikes, iv)
    assert lv[1][3] is None
    assert lv[1][4] is None
    assert lv[1][1] is not None
