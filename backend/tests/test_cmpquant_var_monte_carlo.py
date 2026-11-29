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


# ---------------------------------------------------------------------------
# Four-way VaR comparison in PVAR: simulated ES, disagreement flag, sample gaps.
# ---------------------------------------------------------------------------

from showme.engine.functions.portfolio import pvar as pvar_mod  # noqa: E402


class _PvarPos:
    def __init__(self, symbol: str, quantity: float, avg_cost: float) -> None:
        self.instrument = Instrument(symbol=symbol, asset_class=AssetClass.EQUITY)
        self.quantity = quantity
        self.avg_cost = avg_cost
        self.account = "main"
        self.currency = "USD"


class _PvarBook:
    def __init__(self, *_args: object, **_kwargs: object) -> None:
        self.positions = [_PvarPos("AAPL", 10.0, 100.0), _PvarPos("MSFT", 20.0, 100.0)]

    def import_legacy_crypto(self) -> int:
        return 0


def _pvar_returns(n: int) -> pd.Series:
    rng = np.random.default_rng(11)
    idx = pd.date_range(end="2026-09-20", periods=n, freq="D")
    return pd.Series(rng.standard_t(5, size=n) * 0.01, index=idx)


def _run_pvar(monkeypatch: pytest.MonkeyPatch, n: int = 120, **params: object) -> dict:
    import asyncio

    monkeypatch.setattr(pvar_mod, "PortfolioState", _PvarBook)
    monkeypatch.setattr(pvar_mod, "_download_returns", lambda s, d, t: (_pvar_returns(n), 105.0))
    res = asyncio.run(pvar_mod.PVARFunction().execute(**params))
    return res.data


def test_var_four_ways_reports_simulated_expected_shortfall() -> None:
    rng = np.random.default_rng(5)
    r = rng.standard_t(4, size=800) * 0.01
    out = fx.var_four_ways(r, confidence=0.99, horizon=1, n_sims=20000, seed=42)
    assert out["monte_carlo_cvar"] >= out["monte_carlo_var"] > 0
    # Simulated and historical tail should describe the same fat-tailed sample.
    assert abs(out["monte_carlo_cvar"] - out["historical_cvar"]) / out["historical_cvar"] < 0.5


def test_pvar_monte_carlo_headline_uses_simulated_es(monkeypatch: pytest.MonkeyPatch) -> None:
    d = _run_pvar(monkeypatch, method="monte_carlo", confidence=0.99)
    assert d["status"] == "ok", d.get("reason")
    assert d["es_method"] == "monte_carlo"
    assert d["expected_shortfall"] is not None and d["expected_shortfall"] >= d["var"]
    assert d["expected_shortfall"] == pytest.approx(d["monte_carlo_es_dollar"])


def test_pvar_payload_has_four_estimates_with_n_and_threshold(monkeypatch: pytest.MonkeyPatch) -> None:
    d = _run_pvar(monkeypatch, method="historical", confidence=0.99)
    est = d["var_estimates"]
    assert set(est) == {"parametric", "historical", "monte_carlo", "cornish_fisher"}
    assert all(est[k] is not None and est[k] > 0 for k in est)
    assert d["estimator_n"] >= 60 and d["estimator_n"] <= 120
    assert d["disagreement_threshold"] == pvar_mod._VAR_DISAGREEMENT_RATIO == 1.25
    assert isinstance(d["disagreement"], bool)
    assert d["disagreement_ratio"] == pytest.approx(max(est.values()) / min(est.values()))


def test_pvar_disagreement_flag_follows_threshold(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(pvar_mod, "_VAR_DISAGREEMENT_RATIO", 1.0)
    assert _run_pvar(monkeypatch, method="historical")["disagreement"] is True
    monkeypatch.setattr(pvar_mod, "_VAR_DISAGREEMENT_RATIO", 100.0)
    assert _run_pvar(monkeypatch, method="historical")["disagreement"] is False


def test_pvar_short_sample_leaves_monte_carlo_as_a_gap(monkeypatch: pytest.MonkeyPatch) -> None:
    d = _run_pvar(monkeypatch, n=40, method="historical", confidence=0.95)
    assert d["status"] == "ok", d.get("reason")
    assert d["monte_carlo_var_dollar"] is None
    assert d["var_estimates"]["monte_carlo"] is None
    assert "at least 60" in (d["monte_carlo_error"] or "")
    assert d["monte_carlo_seed"] is None


def test_pvar_monte_carlo_request_on_short_sample_is_an_input_error(monkeypatch: pytest.MonkeyPatch) -> None:
    d = _run_pvar(monkeypatch, n=40, method="monte_carlo", confidence=0.95)
    assert d["status"] == "input_error"
    assert d["var"] is None
