"""FCST handler: registration, input states, and each view over a mocked
provider. No network: the yfinance and FRED adapters are in-test stand-ins."""

from __future__ import annotations

import asyncio
import math
from typing import Any

import numpy as np
import pandas as pd

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.core.instrument import AssetClass, Instrument


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


def _closes(n: int = 500, seed: int = 3, start: str = "2019-01-01") -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    t = np.arange(n)
    px = 100.0 * np.exp(np.cumsum(rng.normal(0.0004, 0.01, n))) * (1.0 + 0.02 * np.sin(2 * math.pi * t / 5))
    idx = pd.bdate_range(start, periods=n, tz="UTC")
    return pd.DataFrame({"open": px, "high": px, "low": px, "close": px, "volume": 1.0}, index=idx)


class _FakeYF:
    def __init__(self, frame: pd.DataFrame | None = None, fail: bool = False) -> None:
        self.frame = frame if frame is not None else _closes()
        self.fail = fail
        self.calls: list[str] = []

    async def fetch(self, request: Any) -> pd.DataFrame:
        self.calls.append(request.instrument.symbol if request.instrument else "")
        if self.fail:
            raise RuntimeError("upstream down")
        return self.frame.copy()


class _FakeFred:
    def __init__(self) -> None:
        idx = pd.date_range("2000-01-01", periods=240, freq="MS")
        self.frame = pd.DataFrame({"date": idx, "value": np.linspace(100, 160, 240)})

    async def series(self, series_id: str, start: Any = None, **_: Any) -> pd.DataFrame:
        return self.frame.copy()


def _execute(deps: FunctionDeps, *, instrument: Instrument | None, **params: Any) -> Any:
    from showme.engine.functions.analytics.fcst import FCSTFunction

    fn = FCSTFunction()
    fn.deps = deps
    return _run(fn.execute(instrument=instrument, **params))


AAPL = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)


def test_fcst_is_registered_in_function_registry() -> None:
    import showme.engine.functions.analytics.fcst  # noqa: F401

    assert FunctionRegistry.get("FCST") is not None
    assert "FCST" in FunctionRegistry.codes()


def test_fcst_manifest_is_discovered() -> None:
    from showme.manifest import REGISTRY, load_seeds

    load_seeds()
    manifest = REGISTRY.get("FCST")
    assert manifest.code == "FCST"
    declared = {i.name for i in manifest.inputs}
    assert {"view", "horizon", "season", "model", "confidence", "seed"} <= declared


def test_no_instrument_and_no_fred_is_input_required() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=None, view="forecast")
    assert res.data["status"] == "input_required"
    assert res.data["next_actions"]


def test_unknown_view_is_input_error() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="nonsense")
    assert res.data["status"] == "input_error"


def test_missing_provider_is_provider_unavailable_not_estimated() -> None:
    res = _execute(FunctionDeps(), instrument=AAPL, view="forecast")
    assert res.data["status"] == "provider_unavailable"
    assert res.data.get("forecast") is None


def test_provider_failure_is_reported_with_reason() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF(fail=True)), instrument=AAPL, view="forecast")
    assert res.data["status"] == "provider_unavailable"
    assert "upstream down" in res.data["reason"]


def test_short_history_is_insufficient_not_zero() -> None:
    short = _closes(n=40)
    res = _execute(FunctionDeps(yfinance=_FakeYF(short)), instrument=AAPL, view="forecast")
    assert res.data["status"] == "insufficient_history"


def test_forecast_view_returns_model_output_with_bands_and_scorecard() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="forecast",
                   horizon=12, season=5, model="arima", d="1")
    data = res.data
    assert data["status"] == "ok"
    assert data["series"]["source"] == "yfinance daily close"
    assert data["series"]["as_of"] == data["series"]["last_date"]
    fc = data["forecast"]
    assert len(fc["dates"]) == 12
    assert len(fc["mean"]) == 12 and all(v is not None for v in fc["mean"])
    assert all(lo <= m <= hi for lo, m, hi in zip(fc["lo80"], fc["mean"], fc["hi80"]))
    assert len(fc["fan"]["p50"]) == 12
    assert data["fit"]["order"][1] == 1
    assert data["scorecard"]["baseline"] == "seasonal_naive"
    assert any(r["model"] == "arima" for r in data["scorecard"]["rows"])
    assert res.sources == ["yfinance"]


def test_forecast_auto_model_uses_scorecard_winner() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="forecast", horizon=5)
    assert res.data["model"]["chosen"] == res.data["scorecard"]["best_model"]


def test_baseline_forecast_has_no_fabricated_intervals() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="forecast",
                   horizon=5, model="naive")
    fc = res.data["forecast"]
    assert fc.get("lo80") is None
    assert len(fc["mean"]) == 5


def test_return_target_skips_differencing() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="forecast",
                   target="return", horizon=5, model="arima")
    assert res.data["status"] == "ok"
    assert res.data["model"]["d"] == 0


def test_decompose_view_flags_and_counts() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="decompose", period=5)
    data = res.data
    assert data["status"] == "ok"
    n = len(data["dates"])
    assert len(data["observed"]) == n and len(data["resid"]) == n
    assert data["anomalies"]["method"] == "residual_mad"
    assert data["anomalies"]["count"] >= len(data["anomalies"]["flags"])
    assert data["anomalies"]["threshold"] == 3.5
    assert "not trading signals" in data["caption"]


def test_decompose_defaults_to_stl_and_keeps_residual_identity() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="decompose", period=5)
    data = res.data
    assert data["status"] == "ok"
    assert data["decomposition"] == "stl"
    assert "STL" in data["method"] and "not STL" not in data["method"]
    assert data["assumptions"]["decompose_method"] == "stl"
    obs = np.array([np.nan if v is None else v for v in data["observed"]], dtype=float)
    trend = np.array([np.nan if v is None else v for v in data["trend"]], dtype=float)
    seas = np.array([np.nan if v is None else v for v in data["seasonal"]], dtype=float)
    resid = np.array([np.nan if v is None else v for v in data["resid"]], dtype=float)
    assert np.all(np.isfinite(trend))
    assert np.nanmax(np.abs(obs - trend - seas - resid)) < 1e-6


def test_decompose_classical_is_labelled_not_stl() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="decompose", period=5,
                   decompose_method="classical")
    data = res.data
    assert data["status"] == "ok"
    assert data["decomposition"] == "classical"
    assert "Not STL" in data["method"]


def test_decompose_rejects_unknown_method() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="decompose", period=5,
                   decompose_method="x13")
    assert res.data["status"] == "input_error"


def test_tests_view_reports_stationarity_and_null_granger_without_second_symbol() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="tests")
    tests = res.data["tests"]
    assert tests["stationarity"]["verdict"] in ("stationary", "unit_root", "conflicting", "inconclusive")
    assert tests["recommended_d"]["steps"]
    assert tests["granger"]["status"] == "not_requested"
    assert "ljung_box" in tests and "jarque_bera" in tests


def test_tests_view_granger_runs_with_second_symbol() -> None:
    yf = _FakeYF()
    res = _execute(FunctionDeps(yfinance=yf), instrument=AAPL, view="tests", granger_with="msft", granger_lag=2)
    assert "MSFT" in yf.calls
    assert res.data["tests"]["granger"]["status"] in ("ok", "insufficient_history")


def test_risk_view_symbol_returns_four_estimates_and_windows() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="risk",
                   confidence=0.99, horizon_days=1, n_sims=2000, seed=42)
    data = res.data
    assert data["status"] == "ok"
    var = data["var"]
    assert var["confidence"] == 0.99
    assert var["parametric_var"] > 0 and var["historical_var"] > 0 and var["monte_carlo_var"] > 0
    assert var["seed"] == 42
    assert len(data["windows"]) == 9
    assert all(w["status"] in ("ok", "no_history") for w in data["windows"])


def test_risk_view_rejects_unsupported_confidence() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="risk", confidence=0.9)
    assert res.data["status"] == "input_error"


def test_fred_series_forecast_path() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF(), fred=_FakeFred()), instrument=None,
                   fred_id="CPIAUCSL", view="forecast", target="level", horizon=6, model="drift")
    assert res.data["status"] == "ok"
    assert res.data["series"]["source"] == "FRED"
    assert len(res.data["forecast"]["mean"]) == 6
    assert res.sources == ["FRED"]


def test_fred_adapter_missing_is_reported() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=None, fred_id="CPIAUCSL", view="forecast")
    assert res.data["status"] == "provider_unavailable"


def test_portfolio_risk_uses_held_positions_and_excludes_missing_history(monkeypatch: Any) -> None:
    from showme.engine.portfolio import state as state_mod

    class _Asset:
        def __init__(self, value: str) -> None:
            self.value = value

    class _Inst:
        def __init__(self, symbol: str) -> None:
            self.symbol = symbol
            self.asset_class = _Asset("EQUITY")

    class _Pos:
        def __init__(self, symbol: str, qty: float, cost: float) -> None:
            self.instrument = _Inst(symbol)
            self.quantity = qty
            self.avg_cost = cost

    class _FakePortfolio:
        def __init__(self) -> None:
            self.positions = [_Pos("AAPL", 10, 100.0), _Pos("MSFT", 5, 200.0), _Pos("NOPE", 3, 50.0)]

        def import_legacy_crypto(self) -> None:
            return None

    monkeypatch.setattr(state_mod, "PortfolioState", _FakePortfolio)
    yf = _FakeYF()

    async def _fetch(request: Any) -> pd.DataFrame:
        if request.instrument.symbol == "NOPE":
            raise RuntimeError("no such symbol")
        frame = _closes(seed=5 if request.instrument.symbol == "AAPL" else 9)
        yf.calls.append(request.instrument.symbol)
        return frame

    yf.fetch = _fetch  # type: ignore[method-assign]
    res = _execute(FunctionDeps(yfinance=yf), instrument=None, view="risk", scope="portfolio",
                   confidence=0.95, n_sims=1000)
    assert res.data["status"] == "ok"
    assert res.data["series"]["scope"] == "portfolio"
    symbols = [p["symbol"] for p in res.data["positions"]]
    assert set(symbols) == {"AAPL", "MSFT"}
    assert abs(sum(p["weight"] for p in res.data["positions"]) - 1.0) < 1e-9
    assert any("NOPE" in w for w in res.warnings)
    assert res.data["var"]["confidence"] == 0.95


def test_auto_model_refuses_to_name_a_winner_without_a_common_origin(monkeypatch: Any) -> None:
    from showme.analytical import forecast as fx

    real = fx._forecast_by_name

    def never_arima(name: str, train: Any, h: int, season: int, d: int) -> Any:
        if name == "arima":
            raise ValueError("cannot fit")
        return real(name, train, h, season, d)

    monkeypatch.setattr(fx, "_forecast_by_name", never_arima)
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="forecast", horizon=5, model="auto")
    assert res.data["status"] == "insufficient_history"
    assert "choose a model explicitly" in res.data["reason"]
    assert res.data["scorecard"]["comparable"] is False


def test_arima_forecast_publishes_95_band_and_fan_quartiles() -> None:
    res = _execute(FunctionDeps(yfinance=_FakeYF()), instrument=AAPL, view="forecast",
                   horizon=6, model="arima", d="1")
    fc = res.data["forecast"]
    assert len(fc["lo95"]) == 6 and len(fc["hi95"]) == 6
    assert all(lo <= hi for lo, hi in zip(fc["lo95"], fc["hi95"]))
    assert {"p10", "p25", "p50", "p75", "p90"} <= set(fc["fan"])
