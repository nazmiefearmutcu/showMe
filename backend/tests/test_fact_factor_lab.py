"""FACT Factor Lab: math, registration, manifest and handler honesty.

All market data is an offline deterministic fake of the yfinance adapter; no
test touches the network.
"""

from __future__ import annotations

import asyncio
import math
from datetime import datetime, timezone

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.services import factor_lab as fl


def test_fact_is_registered_in_the_function_registry():
    import showme.engine.functions.portfolio.fact  # noqa: F401

    assert FunctionRegistry.get("FACT") is not None
    assert "FACT" in FunctionRegistry.codes()


def test_fact_manifest_is_registered_and_declares_read_inputs():
    import showme.manifest.seeds.fact_seed  # noqa: F401
    from showme.manifest.registry import REGISTRY

    manifest = REGISTRY.get("FACT")
    names = {spec.name for spec in manifest.inputs}
    assert {"universe", "factor", "horizon", "buckets", "target", "regressors", "days"} <= names
    assert manifest.semantic_tests


def test_student_t_p_value_matches_known_values():
    assert fl.student_t_two_sided_p(0.0, 10) == pytest.approx(1.0)
    # Cauchy distribution (df = 1): P(|T| > 1) = 1/2.
    assert fl.student_t_two_sided_p(1.0, 1) == pytest.approx(0.5, abs=1e-9)
    # Large df approaches the normal: two-sided p at 1.96 is about 0.05.
    assert fl.student_t_two_sided_p(1.96, 10_000) == pytest.approx(0.05, abs=2e-3)
    assert fl.student_t_two_sided_p(None, 10) is None


def test_ic_is_one_when_signal_orders_forward_returns_exactly():
    dates = pd.bdate_range("2025-01-01", periods=6)
    names = list("ABCDEFG")
    base = np.arange(len(names), dtype=float)
    signal = pd.DataFrame([base] * len(dates), index=dates, columns=names)
    forward = pd.DataFrame([base * 0.01 + 0.002] * len(dates), index=dates, columns=names)
    ic = fl.cross_sectional_ic(signal, forward)
    assert ic["ic"].tolist() == pytest.approx([1.0] * len(dates))
    assert ic["rank_ic"].tolist() == pytest.approx([1.0] * len(dates))
    assert (ic["n"] == len(names)).all()


def test_thin_cross_section_gives_gap_not_zero():
    dates = pd.bdate_range("2025-01-01", periods=3)
    signal = pd.DataFrame([[1.0, 2.0, np.nan]] * 3, index=dates, columns=["A", "B", "C"])
    forward = pd.DataFrame([[0.1, 0.2, 0.3]] * 3, index=dates, columns=["A", "B", "C"])
    ic = fl.cross_sectional_ic(signal, forward, min_names=5)
    assert ic["ic"].isna().all()
    assert (ic["n"] == 2).all()


def test_ic_summary_reports_icir_and_p_value():
    summary = fl.ic_summary(pd.Series([0.1, 0.2, 0.15, 0.05, 0.12]))
    assert summary["n"] == 5
    assert summary["mean"] == pytest.approx(0.124)
    assert summary["icir"] == pytest.approx(summary["mean"] / summary["std"])
    assert 0.0 <= summary["p_value"] <= 1.0
    assert summary["positive_rate"] == pytest.approx(1.0)
    empty = fl.ic_summary(pd.Series([], dtype=float))
    assert empty["icir"] is None and empty["n"] == 0


def test_quantile_spread_is_positive_and_monotone_for_a_monotone_signal():
    rng = np.random.default_rng(3)
    dates = pd.bdate_range("2025-01-01", periods=40)
    names = [f"S{i}" for i in range(20)]
    signal = pd.DataFrame(np.tile(np.arange(20, dtype=float), (40, 1)), index=dates, columns=names)
    forward = signal * 0.001 + rng.normal(0.0, 1e-6, size=signal.shape)
    result = fl.quantile_returns(signal, forward, buckets=5, min_names=10)
    means = [row["mean_return"] for row in result["bucket_rows"]]
    assert len(means) == 5
    assert all(b > a for a, b in zip(means, means[1:]))
    assert result["monotonicity"] == pytest.approx(1.0)
    assert result["spread"]["mean"] > 0
    assert result["bucket_rows"][0]["avg_names"] == pytest.approx(4.0)


def test_ols_recovers_known_coefficients_with_newey_west_errors():
    rng = np.random.default_rng(11)
    n = 400
    X = pd.DataFrame({"x1": rng.normal(size=n), "x2": rng.normal(size=n)})
    y = 0.5 + 2.0 * X["x1"] - 1.0 * X["x2"] + rng.normal(0.0, 0.1, size=n)
    result = fl.ols_regression(y, X, hac_lags=5)
    coefs = {row["name"]: row for row in result["coefficients"]}
    assert coefs["x1"]["coef"] == pytest.approx(2.0, abs=0.05)
    assert coefs["x2"]["coef"] == pytest.approx(-1.0, abs=0.05)
    assert coefs["const"]["coef"] == pytest.approx(0.5, abs=0.05)
    assert result["cov_type"] == "newey_west"
    assert result["r2"] > 0.95
    assert result["adj_r2"] <= result["r2"]
    assert coefs["x1"]["p_value"] < 1e-6
    assert coefs["x1"]["ci_low"] < 2.0 < coefs["x1"]["ci_high"]


def test_ols_returns_none_when_too_few_observations():
    X = pd.DataFrame({"x": [1.0, 2.0, 3.0]})
    assert fl.ols_regression(pd.Series([1.0, 2.0, 3.0]), X) is None


# ----------------------------------------------------------- handler ---


class _FakeAdapter:
    """Offline stand-in for the yfinance adapter (prices and batch fundamentals)."""

    def __init__(self, names, *, fundamentals=True, unavailable=()):
        rng = np.random.default_rng(7)
        end = datetime(2026, 10, 30, tzinfo=timezone.utc)
        dates = pd.bdate_range(end=end.date(), periods=900)
        self._closes: dict[str, pd.Series] = {}
        for i, name in enumerate(names):
            if name in unavailable:
                continue
            drift = 0.0002 + 0.0004 * i
            rets = drift + 0.01 * rng.normal(size=len(dates))
            self._closes[name] = pd.Series(100.0 * np.exp(np.cumsum(rets)), index=dates)
        self._fundamentals = fundamentals
        self.names = names

    async def fetch(self, request):
        sym = request.instrument.symbol
        if sym not in self._closes:
            raise RuntimeError(f"no data for {sym}")
        close = self._closes[sym]
        return pd.DataFrame({"close": close.to_numpy()}, index=close.index)

    async def fetch_refdata_batch(self, symbols, **_kwargs):
        if not self._fundamentals:
            return {}
        out = {}
        for i, sym in enumerate(symbols):
            out[sym] = {"marketCap": 1e9 * (i + 1), "priceToBook": 1.0 + i}
        return out


_UNIVERSE = ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF"]
_REGRESSORS = ["SPY", "IWM", "VLUE", "MTUM", "QUAL", "USMV"]


def _run(adapter, **params):
    from showme.engine.functions.portfolio.fact import FactFunction

    fn = FactFunction(deps=FunctionDeps(yfinance=adapter))
    return asyncio.run(fn.execute(**params))


def test_fact_computes_ic_quantiles_and_exposure_from_live_style_data():
    adapter = _FakeAdapter(_UNIVERSE + _REGRESSORS)
    result = _run(adapter, symbols=_UNIVERSE, regressors=_REGRESSORS, target="AAA", factor="momentum",
                  days=1460, horizon=21, buckets=3)
    data = result.data
    assert data["status"] == "ok"
    assert data["symbols"] == _UNIVERSE
    assert data["as_of"]
    by_key = {row["key"]: row for row in data["factors"]}
    assert by_key["momentum"]["available"] is True
    assert by_key["momentum"]["ic"]["n"] > 0
    assert by_key["momentum"]["ic"]["p_value"] is not None
    # Quality is never estimated.
    assert by_key["quality"]["available"] is False and by_key["quality"]["reason"]
    assert data["quantiles"]["buckets"] == 3
    assert len(data["quantiles"]["bucket_rows"]) == 3
    assert data["exposure"]["status"] == "ok"
    names = [c["name"] for c in data["exposure"]["coefficients"]]
    assert names[0] == "const" and set(_REGRESSORS) <= set(names)
    assert data["exposure"]["cov_type"] == "newey_west"
    # Every coefficient carries a 95 percent interval: coef plus or minus 1.96 times the HAC se.
    for row in data["exposure"]["coefficients"]:
        assert row["ci_low"] is not None and row["ci_high"] is not None
        assert row["ci_low"] < row["coef"] < row["ci_high"]
        assert row["ci_high"] - row["coef"] == pytest.approx(1.96 * row["se"], rel=1e-6)
    assert data["snapshot"] and data["snapshot"][0]["symbol"] == "AAA"
    assert "yfinance" in result.sources


def test_value_and_size_are_gaps_without_fundamentals():
    adapter = _FakeAdapter(_UNIVERSE + _REGRESSORS, fundamentals=False)
    result = _run(adapter, symbols=_UNIVERSE, regressors=_REGRESSORS, target="AAA", factor="value",
                  days=1460, horizon=21, buckets=3)
    by_key = {row["key"]: row for row in result.data["factors"]}
    assert by_key["value"]["available"] is False
    assert by_key["value"]["reason"]
    assert result.data["quantiles"]["status"] == "unavailable"
    assert all(row["value"] is None for row in result.data["snapshot"])
    assert any("unavailable" in w.lower() for w in result.warnings)


def test_short_universe_is_an_input_error_not_a_bogus_ic():
    adapter = _FakeAdapter(_UNIVERSE + _REGRESSORS)
    result = _run(adapter, symbols=["AAA", "BBB"], regressors=_REGRESSORS)
    assert result.data["status"] == "input_error"


def test_missing_provider_names_the_gap_instead_of_zeros():
    result = _run(None, symbols=_UNIVERSE, regressors=_REGRESSORS)
    assert result.data["status"] == "provider_unavailable"
    assert result.data["dropped_symbols"] == _UNIVERSE
    assert "No factor values" in result.data["reason"]


def test_unsupported_factor_and_bad_horizon_are_rejected():
    adapter = _FakeAdapter(_UNIVERSE + _REGRESSORS)
    assert _run(adapter, symbols=_UNIVERSE, factor="sentiment").data["status"] == "input_error"
    assert _run(adapter, symbols=_UNIVERSE, horizon=2).data["status"] == "input_error"


def test_partial_universe_drops_symbols_without_history():
    adapter = _FakeAdapter(_UNIVERSE + _REGRESSORS, unavailable=("FFF",))
    result = _run(adapter, symbols=_UNIVERSE, regressors=_REGRESSORS, target="AAA", days=1460)
    assert result.data["status"] == "partial"
    assert result.data["dropped_symbols"] == ["FFF"]
    assert "FFF" not in result.data["symbols"]


def test_factor_math_helpers_are_gap_safe():
    prices = pd.DataFrame({"A": np.linspace(100, 200, 400)}, index=pd.bdate_range("2024-01-01", periods=400))
    mom = fl.momentum_12_1(prices)
    assert mom.iloc[:252].isna().all().all()
    assert math.isfinite(mom.iloc[-1, 0])
    vol = fl.low_volatility(prices.pct_change())
    assert vol.iloc[:10].isna().all().all()
    assert np.isfinite(fl.forward_returns(prices, 21).dropna().to_numpy()).all()


def test_every_manifest_must_have_key_is_returned_on_every_path():
    import showme.manifest.seeds.fact_seed  # noqa: F401
    from showme.manifest.registry import REGISTRY

    must_have = REGISTRY.get("FACT").output_contract.must_have
    paths = {
        "ok": _run(_FakeAdapter(_UNIVERSE + _REGRESSORS), symbols=_UNIVERSE, regressors=_REGRESSORS,
                   target="AAA", days=1460),
        "partial": _run(_FakeAdapter(_UNIVERSE + _REGRESSORS, unavailable=("FFF",)), symbols=_UNIVERSE,
                        regressors=_REGRESSORS, target="AAA", days=1460),
        "input_error": _run(_FakeAdapter(_UNIVERSE), symbols=["AAA", "BBB"]),
        "provider_unavailable": _run(None, symbols=_UNIVERSE, regressors=_REGRESSORS),
    }
    for name, result in paths.items():
        missing = [key for key in must_have if key not in result.data]
        assert not missing, f"FACT {name} path misses must_have keys: {missing}"
    assert paths["ok"].data["data_mode"] == "delayed_reference"
    assert paths["partial"].data["data_mode"] == "delayed_reference"
    assert paths["input_error"].data["data_mode"] == "unavailable"
    assert paths["provider_unavailable"].data["data_mode"] == "unavailable"
    # Gap paths carry no numbers: empty lists and an unavailable exposure, never zeros.
    assert paths["provider_unavailable"].data["factors"] == []
    assert paths["provider_unavailable"].data["exposure"]["status"] == "unavailable"
