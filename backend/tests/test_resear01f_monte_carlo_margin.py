"""DCFS simulation band with margin sampling (wave 6 finish for research-monte-carlo-regression).

The band samples stage-1 growth and, when a base FCFE margin is given, the margin as well.
Network is never touched: no yfinance adapter is wired, and the caller supplies FCFE, shares and rate.
"""

from __future__ import annotations

import asyncio

import numpy as np
import pytest

from showme.analytical.fcfe_paths import simulate_per_share
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.core.instrument import AssetClass, Instrument

AAPL = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)


@pytest.fixture(autouse=True)
def _isolated_app_home(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path / "home"))


def _dcfs():
    import showme.engine.functions.equity.dcfs  # noqa: F401

    return FunctionRegistry.get("DCFS")


def _band(**over):
    params = {
        "wacc": 0.09,
        "fcfe": 1.0e10,
        "shares_outstanding": 1.0e9,
        "years": 5,
        "growth_rate": 0.08,
        "grid_width": 3,
        "mc_samples": 400,
        "mc_seed": 9,
    }
    params.update(over)
    return asyncio.run(_dcfs()(FunctionDeps()).execute(AAPL, **params))


def test_dcfs_is_registered_for_the_margin_band():
    assert _dcfs() is not None


def test_growth_only_band_reports_no_margin_sampling():
    sim = _band().data["simulation"]
    assert sim["status"] == "ok"
    assert sim["dimensions"] == ["growth"]
    assert sim["margin_sampled"] is False
    assert sim["margin_base"] is None and sim["margin_sd"] is None


def test_margin_band_reports_seed_samples_and_margin_spread_source():
    res = _band(margin_base=0.25, mc_margin_sd=0.03)
    sim = res.data["simulation"]
    assert sim["status"] == "ok"
    assert sim["dimensions"] == ["growth", "margin"]
    assert sim["margin_sampled"] is True
    assert sim["seed"] == 9 and sim["samples"] == 400
    assert sim["margin_base"] == 0.25 and sim["margin_mean"] == 0.25
    assert sim["margin_sd"] == 0.03 and sim["margin_sd_source"] == "input"
    assert "margin" in sim["label"].lower()
    assert len(sim["samples_per_share"]) == 400


def test_margin_spread_defaults_to_zero_and_says_so():
    sim = _band(margin_base=0.25).data["simulation"]
    assert sim["margin_sd"] == 0.0 and sim["margin_sd_source"] == "default"


def test_margin_band_is_reproducible_for_the_same_seed_and_inputs():
    a = _band(margin_base=0.25, mc_margin_sd=0.04)
    b = _band(margin_base=0.25, mc_margin_sd=0.04)
    assert a.data["simulation"]["percentiles"] == b.data["simulation"]["percentiles"]
    assert a.data["simulation"]["samples_per_share"] == b.data["simulation"]["samples_per_share"]


def test_margin_spread_widens_the_percentile_band():
    flat = _band(margin_base=0.25, mc_margin_sd=0.0, mc_growth_sd=0.0).data["simulation"]
    wide = _band(margin_base=0.25, mc_margin_sd=0.06, mc_growth_sd=0.0).data["simulation"]
    assert wide["percentiles"]["p5"] < flat["percentiles"]["p5"]
    assert wide["percentiles"]["p95"] > flat["percentiles"]["p95"]
    assert flat["percentiles"]["p50"] == pytest.approx(wide["percentiles"]["p50"], rel=0.05)


def test_zero_margin_spread_at_the_base_margin_equals_the_base_fair_value():
    res = _band(margin_base=0.25, mc_margin_sd=0.0, mc_growth_sd=0.0, mc_samples=50)
    base = res.data["base_fair_value"]
    sim = res.data["simulation"]
    assert sim["status"] == "ok"
    assert sim["percentiles"]["p50"] == pytest.approx(base, rel=1e-9)


def test_margin_mean_shift_scales_the_value_linearly_with_the_margin_ratio():
    # Value per share is linear in starting FCFE, so a margin mean of half the base
    # margin with no spread halves the per-share value.
    res = _band(margin_base=0.20, mc_margin_mean=0.10, mc_margin_sd=0.0, mc_growth_sd=0.0, mc_samples=40)
    base = res.data["base_fair_value"]
    sim = res.data["simulation"]
    assert sim["margin_mean"] == 0.10
    assert sim["percentiles"]["p50"] == pytest.approx(base * 0.5, rel=1e-9)


def test_margin_band_without_a_base_margin_is_a_named_gap_not_a_range():
    sim = _band(mc_margin_sd=0.03).data["simulation"]
    assert sim["status"] == "needs_input"
    assert "margin_base" in sim["reason"]
    assert sim["percentiles"] is None and sim["samples_per_share"] is None


def test_margin_band_rejects_out_of_range_margin_spread():
    sim = _band(margin_base=0.25, mc_margin_sd=2.0).data["simulation"]
    assert sim["status"] == "input_error"
    assert sim["percentiles"] is None


def test_margin_band_rejects_out_of_range_margin_mean():
    sim = _band(margin_base=0.25, mc_margin_mean=1.5).data["simulation"]
    assert sim["status"] == "input_error"


def test_margin_band_keeps_the_growth_draws_of_the_growth_only_band():
    # Margin draws come after the growth draws on the same generator: the growth
    # path samples are identical with or without margin sampling.
    growth_only = simulate_per_share(
        fcfe0=1.0e10, years=5, growth_mean=0.08, growth_sd=0.02, g_terminal=0.025,
        discount_rate=0.09, shares=1.0e9, seed=9, samples=200,
    )
    with_margin = simulate_per_share(
        fcfe0=1.0e10, years=5, growth_mean=0.08, growth_sd=0.02, g_terminal=0.025,
        discount_rate=0.09, shares=1.0e9, seed=9, samples=200,
        margin_base=0.25, margin_mean=0.25, margin_sd=0.03,
    )
    assert np.array_equal(growth_only["growth"], with_margin["growth"])
    assert "margin" in with_margin and "margin" not in growth_only
    assert with_margin["margin"].shape == (200,)


def test_zero_base_margin_keeps_the_band_growth_only_as_the_manifest_says():
    zero = _band(margin_base=0.0, mc_growth_sd=0.02).data["simulation"]
    growth_only = _band(mc_growth_sd=0.02).data["simulation"]
    assert zero["status"] == "ok"
    assert zero["margin_sampled"] is False and zero["dimensions"] == ["growth"]
    assert zero["percentiles"] == growth_only["percentiles"]


def test_base_margin_above_one_is_an_input_error():
    sim = _band(margin_base=1.5).data["simulation"]
    assert sim["status"] == "input_error"
    assert sim["percentiles"] is None


def test_negative_base_margin_is_an_input_error_not_a_silent_growth_only_band():
    sim = _band(margin_base=-0.2).data["simulation"]
    assert sim["status"] == "input_error"
    assert sim["percentiles"] is None and sim["samples_per_share"] is None
    assert "0 or greater" in sim["reason"]


def test_margin_spread_above_the_base_margin_is_an_input_error():
    # A 3% spread on a 0.1% base would scale the starting FCFE by up to 30x either way.
    sim = _band(margin_base=0.001, mc_margin_sd=0.03).data["simulation"]
    assert sim["status"] == "input_error"
    assert sim["percentiles"] is None
    assert "must not exceed the base margin" in sim["reason"]


def test_margin_spread_equal_to_the_base_margin_is_still_accepted():
    sim = _band(margin_base=0.25, mc_margin_sd=0.25).data["simulation"]
    assert sim["status"] == "ok"
    assert sim["margin_sd"] == 0.25
