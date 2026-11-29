"""FCST views added in the cmpquant completion pass: the return sample for the
histogram, the isolation-forest decomposition method, and the ACF band output.
The price provider is an in-test stand-in; no network."""

from __future__ import annotations

import asyncio

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps
from showme.engine.core.instrument import AssetClass, Instrument

AAPL = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)


def _frame(n: int = 320, seed: int = 6) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    px = 100.0 * np.exp(np.cumsum(rng.normal(0.0003, 0.01, n)))
    idx = pd.bdate_range("2019-01-01", periods=n, tz="UTC")
    return pd.DataFrame({"open": px, "high": px, "low": px, "close": px, "volume": 1.0}, index=idx)


class _YF:
    def __init__(self, frame: pd.DataFrame) -> None:
        self.frame = frame

    async def fetch(self, request: object) -> pd.DataFrame:
        return self.frame.copy()


def _run(view: str, **params: object) -> dict:
    from showme.engine.functions.analytics.fcst import FCSTFunction

    fn = FCSTFunction()
    fn.deps = FunctionDeps(yfinance=_YF(_frame()))
    return asyncio.run(fn.execute(instrument=AAPL, view=view, **params)).data


def test_tests_view_returns_a_capped_return_sample_for_the_histogram() -> None:
    data = _run("tests")
    sample = data["tests"]["return_sample"]
    assert isinstance(sample, list) and len(sample) > 100
    assert all(v is None or isinstance(v, float) for v in sample)
    assert len(sample) <= 2000


def test_decompose_view_accepts_isolation_forest() -> None:
    data = _run("decompose", anomaly_method="isolation_forest", period=5, target="level")
    assert data["status"] == "ok"
    assert data["anomalies"]["method"] == "isolation_forest"
    assert data["anomalies"]["threshold"] == 0.6
    assert data["anomalies"]["basis"] == "simple_return"


def test_tests_view_correlogram_carries_the_bartlett_band_per_lag() -> None:
    data = _run("tests")
    cg = data["tests"]["correlogram"]
    assert "acf_band" in cg and len(cg["acf_band"]) == len(cg["acf"]) - 1
    assert cg["acf_band"][0] is not None
    assert "band_note" in cg


def test_return_histogram_percentiles_come_from_the_returned_sample() -> None:
    # Review fix: the histogram bars and its p5/p25/p75/p95 markers must describe the same sample.
    data = _run("tests")
    t = data["tests"]
    sample = np.asarray([v for v in t["return_sample"] if v is not None], dtype=float)
    assert t["return_sample_n"] == len(t["return_sample"])
    for k in (5, 25, 75, 95):
        assert t["return_sample_percentiles"][f"p{k}"] == pytest.approx(float(np.percentile(sample, k)))


def test_correlogram_pacf_keeps_white_noise_bound_as_its_own_series() -> None:
    data = _run("tests")
    cg = data["tests"]["correlogram"]
    assert cg["band"] == pytest.approx(1.96 / np.sqrt(cg["n"]), rel=0.03)
