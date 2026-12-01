"""SURFCMP: PVAR method x confidence x horizon grid, Cornish-Fisher and exceedance back-test."""
from __future__ import annotations


import numpy as np
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.portfolio import pvar as pvar_mod
from showme.engine.services import var_grid as g
from showme.manifest import REGISTRY, load_seeds
from tests.test_pvar_wc1_g26 import _Book, _fake_download, _run


def _long_download(symbol, days, timeout):
    # 600 business-like daily returns, deterministic per symbol.
    rng = np.random.default_rng(len(symbol) + 7)
    import pandas as pd

    idx = pd.date_range(end="2026-09-20", periods=600, freq="D")
    return pd.Series(rng.normal(0.0002, 0.01, 600), index=idx), 105.0


def test_pvar_is_registered_for_the_app_catalog():
    load_seeds()
    assert FunctionRegistry.get("PVAR") is not None


def test_seed_offers_cornish_fisher_and_still_defaults_to_historical():
    spec = REGISTRY.get("PVAR")
    method = next(i for i in spec.inputs if i.name == "method")
    assert "cornish_fisher" in method.options
    assert spec.defaults["method"] == "historical"


def test_parametric_loss_matches_the_closed_form_on_a_known_sample():
    x = np.array([0.01, -0.01] * 50)
    sigma = float(x.std(ddof=1))
    mu = float(x.mean())
    from statistics import NormalDist

    z = NormalDist().inv_cdf(0.95)
    assert g.parametric_loss(x, 0.95, 1) == pytest.approx(-mu + z * sigma)
    assert g.parametric_loss(x, 0.95, 4) == pytest.approx(-mu * 4 + z * sigma * 2)


def test_cornish_fisher_equals_parametric_for_a_normal_sample_within_tolerance():
    rng = np.random.default_rng(3)
    x = rng.normal(0.0, 0.01, 5000)
    cf = g.cornish_fisher_loss(x, 0.99, 1)
    pa = g.parametric_loss(x, 0.99, 1)
    assert cf == pytest.approx(pa, rel=0.1)


def test_cornish_fisher_is_more_conservative_for_a_fat_left_tail():
    rng = np.random.default_rng(11)
    x = rng.standard_t(3, 2000) * 0.01  # symmetric but heavy-tailed
    x = np.where(x < -0.03, x * 2.0, x)  # extra left-tail mass -> negative skew
    assert g.cornish_fisher_loss(x, 0.99, 1) > g.parametric_loss(x, 0.99, 1)


def test_horizon_gap_when_history_cannot_fill_blocks():
    short = np.linspace(-0.01, 0.01, 50)
    assert g.historical_loss(short, 0.95, 5) is None  # 10 blocks < MIN_BLOCKS (20) -> gap


def test_build_grid_covers_every_method_confidence_horizon_and_marks_gaps():
    x = np.random.default_rng(5).normal(0, 0.01, 300)
    grid = g.build_grid(x)
    assert len(grid["rows"]) == 3 * 3 * 4
    by_key = {(r["method"], r["confidence"], r["horizon_days"]): r["var_pct"] for r in grid["rows"]}
    assert by_key[("parametric", 0.99, 1)] > by_key[("parametric", 0.90, 1)]
    assert by_key[("parametric", 0.95, 20)] > by_key[("parametric", 0.95, 1)]
    # 300 observations give 15 non-overlapping 20-day blocks, below MIN_BLOCKS: a gap, not zero.
    assert by_key[("historical", 0.95, 20)] is None
    assert by_key[("historical", 0.95, 1)] is not None
    assert by_key[("cornish_fisher", 0.95, 20)] is not None


def test_build_grid_short_sample_leaves_long_horizon_historical_as_gap():
    x = np.random.default_rng(6).normal(0, 0.01, 120)
    grid = g.build_grid(x)
    by_key = {(r["method"], r["confidence"], r["horizon_days"]): r["var_pct"] for r in grid["rows"]}
    assert by_key[("historical", 0.95, 20)] is None  # 6 blocks < MIN_BLOCKS
    assert by_key[("parametric", 0.95, 20)] is not None
    assert grid["sample_warning"] is not None


def test_exceedance_backtest_rate_near_expected_for_iid_normal():
    x = np.random.default_rng(21).normal(0, 0.01, 900)
    bt = g.exceedance_backtest(x, 0.95)
    assert bt["status"] == "ok"
    assert bt["tested_days"] == 900 - g.BACKTEST_WINDOW
    assert bt["exceedance_rate"] == pytest.approx(0.05, abs=0.03)
    assert bt["expected_exceedances"] == pytest.approx(0.05 * bt["tested_days"])


def test_exceedance_backtest_reports_insufficient_history_instead_of_zero():
    bt = g.exceedance_backtest(np.zeros(100), 0.95)
    assert bt["status"] == "insufficient_history"
    assert bt["exceedances"] is None


def test_pvar_payload_carries_grid_backtest_and_cornish_fisher(monkeypatch):
    monkeypatch.setattr(pvar_mod, "PortfolioState", _Book)
    monkeypatch.setattr(pvar_mod, "_download_returns", _long_download)
    res = _run(pvar_mod.PVARFunction().execute(confidence=0.95, method="historical"))
    d = res.data
    assert d["status"] == "ok"
    assert len(d["var_grid"]) == 36
    assert d["grid_horizons"] == [1, 5, 10, 20]
    assert d["cornish_fisher_var_dollar"] is not None
    assert d["es_method"] == "historical"
    bts = {b["confidence"]: b for b in d["backtests"]}
    assert bts[0.95]["status"] == "ok"
    assert d["sample_warning"] is None  # 600 observations, above the short-sample line


def test_pvar_cornish_fisher_method_drives_the_headline(monkeypatch):
    monkeypatch.setattr(pvar_mod, "PortfolioState", _Book)
    monkeypatch.setattr(pvar_mod, "_download_returns", _long_download)
    res = _run(pvar_mod.PVARFunction().execute(confidence=0.95, method="cornish_fisher"))
    d = res.data
    assert d["status"] == "ok"
    assert d["method"] == "cornish_fisher"
    assert d["var"] == pytest.approx(d["cornish_fisher_var_dollar"])
    assert d["es_method"] == "historical"


def test_pvar_short_history_warns_instead_of_pretending_precision(monkeypatch):
    monkeypatch.setattr(pvar_mod, "PortfolioState", _Book)
    monkeypatch.setattr(pvar_mod, "_download_returns", _fake_download)  # 80 observations
    res = _run(pvar_mod.PVARFunction().execute(confidence=0.95))
    assert res.data["sample_warning"] is not None
    assert res.data["backtests"][1]["status"] == "insufficient_history"


def test_pvar_simulated_returns_withhold_the_grid_and_backtest(monkeypatch):
    # live_risk=false feeds simulated template returns; the grid and exceedance
    # back-test must not be published as if they came from market history.
    monkeypatch.setattr(pvar_mod, "PortfolioState", _Book)
    monkeypatch.setattr(pvar_mod, "_download_returns", _long_download)
    res = _run(pvar_mod.PVARFunction().execute(confidence=0.95, live_risk=False))
    d = res.data
    assert d["status"] == "modeled"
    assert d["var_grid"] == []
    assert d["grid_horizons"] == []
    assert d["backtests"] == []
    assert d["sample_warning"] is None
