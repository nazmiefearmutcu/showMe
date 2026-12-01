"""Review fixes for the research-resear02 finish pass.

Pins the seeded simulation band to the DCF per-share path under the growth fade
flag, and the biotech pipeline's per-share reason. No network is used.
"""

from __future__ import annotations

import numpy as np
import pytest

from showme.analytical import sector_kpi as k
from showme.analytical.fcfe_paths import growth_path, simulate_per_share, value_per_share_paths
from showme.engine.functions.equity.dcf import _value_per_share


def test_zero_spread_simulation_equals_dcf_per_share_with_fade():
    kwargs = dict(fcfe0=120.0, years=7, g_terminal=0.025, discount_rate=0.09, shares=50.0)
    for fade in (False, True):
        sim = simulate_per_share(growth_mean=0.18, growth_sd=0.0, seed=7, samples=5, fade=fade,
                                 **kwargs)
        dcf_value, _ = _value_per_share(0.18, fcfe=120.0, years=7, g_terminal=0.025,
                                        wacc=0.09, shares=50.0, fade=fade)
        assert np.allclose(sim["per_share"], dcf_value, rtol=0, atol=1e-9), fade


def test_fade_changes_the_simulated_path_when_growth_differs_from_terminal():
    kwargs = dict(fcfe0=120.0, years=7, growth_mean=0.30, growth_sd=0.0, g_terminal=0.025,
                  discount_rate=0.09, shares=50.0, seed=1, samples=3)
    plain = simulate_per_share(fade=False, **kwargs)["per_share"][0]
    faded = simulate_per_share(fade=True, **kwargs)["per_share"][0]
    assert plain != faded
    # The faded path's last year grows at the terminal rate.
    assert growth_path(0.30, 7, 0.025, True)[-1] == pytest.approx(0.025)


def test_simulated_draws_follow_the_fade_mean_path():
    res = simulate_per_share(fcfe0=10.0, years=5, growth_mean=0.2, growth_sd=0.0, g_terminal=0.02,
                             discount_rate=0.08, shares=1.0, seed=3, samples=2, fade=True)
    expected = value_per_share_paths(10.0, growth_path(0.2, 5, 0.02, True), g_terminal=0.02,
                                     discount_rate=0.08, shares=1.0)["per_share"]
    assert np.allclose(res["growth"][0], growth_path(0.2, 5, 0.02, True))
    assert float(expected) == float(res["per_share"][0])


def test_biotech_per_share_reason_names_the_share_count_when_missing():
    out = k.biotech_pipeline(assets=[{"name": "A", "risk_adjusted_npv": 100.0}], shares=None)
    assert out["status"] == "ok"
    assert out["value"] == 100.0
    assert out["inputs"]["per_share"] is None
    assert out["reason"] and "share count" in out["reason"]
    assert "millions" not in out["formula"] and "millions" not in (out["reason"] or "")


def test_biotech_zero_share_count_is_not_a_per_share_value():
    out = k.biotech_pipeline(assets=[{"name": "A", "risk_adjusted_npv": 100.0}], shares=0)
    assert out["inputs"]["per_share"] is None
    assert out["reason"]
