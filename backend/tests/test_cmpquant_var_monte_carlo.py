"""Monte Carlo VaR: PVAR accepts method=monte_carlo (shared estimator with FCST
risk), and the FCST risk horizon is read only from horizon_days, never from the
forecast-steps 'horizon' parameter. No network: the price provider is a stand-in."""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from showme.analytical import forecast as fx
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.core.instrument import AssetClass, Instrument

AAPL = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)


def _closes(n: int = 500, seed: int = 3) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    px = 100.0 * np.exp(np.cumsum(rng.normal(0.0004, 0.01, n)))
    idx = pd.bdate_range("2019-01-01", periods=n, tz="UTC")
    return pd.DataFrame({"open": px, "high": px, "low": px, "close": px, "volume": 1.0}, index=idx)


class _FakeYF:
    async def fetch(self, request: object) -> pd.DataFrame:
        return _closes()


def _execute(deps: FunctionDeps, *, instrument: Instrument | None, **params: object) -> object:
    import asyncio

    from showme.engine.functions.analytics.fcst import FCSTFunction

    fn = FCSTFunction()
    fn.deps = deps
    return asyncio.run(fn.execute(instrument=instrument, **params))


def test_pvar_is_registered_and_accepts_monte_carlo() -> None:
    import showme.engine.functions.portfolio.pvar  # noqa: F401
    from showme.engine.functions.portfolio import pvar

    assert FunctionRegistry.get("PVAR") is not None
    assert "monte_carlo" in pvar._SUPPORTED_METHODS
    assert "parametric" in pvar._SUPPORTED_METHODS and "historical" in pvar._SUPPORTED_METHODS


def test_pvar_manifest_offers_monte_carlo_option() -> None:
    from showme.manifest import REGISTRY, load_seeds

    load_seeds()
    manifest = REGISTRY.get("PVAR")
    method = next(i for i in manifest.inputs if i.name == "method")
    assert "monte_carlo" in method.options
    assert "not implemented" not in method.description.lower()


def test_var_four_ways_monte_carlo_is_seeded_and_reproducible() -> None:
    rng = np.random.default_rng(7)
    r = rng.standard_t(5, size=500) * 0.01
    a = fx.var_four_ways(r, confidence=0.99, horizon=1, n_sims=5000, seed=11)
    b = fx.var_four_ways(r, confidence=0.99, horizon=1, n_sims=5000, seed=11)
    assert a["monte_carlo_var"] == b["monte_carlo_var"]
    assert a["monte_carlo_var"] > 0
    assert a["seed"] == 11 and a["n_sims"] == 5000


def test_var_four_ways_monte_carlo_tracks_parametric_for_normal_sample() -> None:
    rng = np.random.default_rng(3)
    r = rng.normal(0.0, 0.01, size=2000)
    out = fx.var_four_ways(r, confidence=0.99, horizon=1, n_sims=40000, seed=1)
    # Gaussian-like sample: the simulated tail sits close to the parametric one.
    assert abs(out["monte_carlo_var"] - out["parametric_var"]) / out["parametric_var"] < 0.15


def test_fcst_risk_ignores_forecast_steps_horizon_param() -> None:
    res_plain = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="risk",
                         confidence=0.99, n_sims=2000, seed=42)
    res_steps = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="risk",
                         confidence=0.99, n_sims=2000, seed=42, horizon=30)
    assert res_steps.data["assumptions"]["horizon_days"] == 1
    assert res_plain.data["var"]["parametric_var"] == pytest.approx(res_steps.data["var"]["parametric_var"])


def test_fcst_risk_reads_horizon_days() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="risk",
                   confidence=0.99, n_sims=2000, seed=42, horizon_days=10, horizon=2)
    assert res.data["assumptions"]["horizon_days"] == 10
