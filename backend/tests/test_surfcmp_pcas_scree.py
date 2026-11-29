"""SURFCMP: PCAS scree (variance explained + cumulative) and PC-by-asset loading grid."""
from __future__ import annotations


import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.portfolio import pcas as pcas_mod
from showme.manifest import load_seeds
from tests.test_p2a_g07_pcas import _pcas_live, _pcas_run


def test_pcas_is_registered_for_the_app_catalog():
    load_seeds()
    assert FunctionRegistry.get("PCAS") is not None


def test_pcas_scree_cumulative_reaches_total_and_matches_ratios(monkeypatch):
    res = _pcas_run(_pcas_live(monkeypatch), live="true", live_prices="true", n_factors=1)
    scree = res.data["scree"]
    assert len(scree) >= 2
    assert [row["component"] for row in scree[:3]] == ["PC1", "PC2", "PC3"]
    cumulative = [row["cumulative_pct"] for row in scree]
    assert cumulative == sorted(cumulative)
    assert scree[0]["explained_pct"] == pytest.approx(cumulative[0])
    assert cumulative[-1] <= 100.0 + 1e-6
    # Four assets give at most four components; the scree never exceeds that.
    assert len(scree) <= 4


def test_pcas_loading_matrix_is_pc_by_asset_and_matches_the_symbols(monkeypatch):
    res = _pcas_run(_pcas_live(monkeypatch), live="true", live_prices="true", n_factors=1)
    grid = res.data["loading_matrix"]
    assert grid["symbols"] == ["AAA", "BBB", "CCC", "DDD"]
    assert grid["pcs"][0] == "PC1"
    assert len(grid["values"]) == len(grid["pcs"])
    assert all(len(row) == len(grid["symbols"]) for row in grid["values"])
    assert all(isinstance(v, float) for row in grid["values"] for v in row)


def test_pcas_sample_warning_flags_short_history():
    assert pcas_mod._pca_sample_warning(30, 2) is not None
    assert "30" in pcas_mod._pca_sample_warning(30, 2)
    assert pcas_mod._pca_sample_warning(500, 4) is None


def test_pcas_sample_warning_flags_too_few_observations_per_asset():
    message = pcas_mod._pca_sample_warning(70, 40)
    assert message is not None and "3 per asset" in message
