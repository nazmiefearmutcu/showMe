"""PORT_OPT minimum tracking error, exp-weighted covariance and benchmark handling.

Solver maths is checked on a case with a known zero-tracking-error portfolio.
PORT_OPT runs end to end through an offline yfinance fake (no network).
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.services import optimizer_methods as om

_NAMES = ["SPY", "QQQ", "IWM", "TLT"]


def _returns(seed: int, n: int = 400, k: int = 4) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    dates = pd.bdate_range("2025-01-01", periods=n)
    data = rng.normal(0.0003, 0.01, size=(n, k)) * np.linspace(1.0, 1.6, k)
    return pd.DataFrame(data, index=dates, columns=_NAMES[:k])


def test_port_opt_min_tracking_error_is_registered():
    import showme.engine.functions.portfolio.port_opt  # noqa: F401

    assert FunctionRegistry.get("PORT_OPT") is not None


def test_min_te_recovers_a_benchmark_that_is_an_exact_blend():
    rets = _returns(3)
    target = np.array([0.5, 0.3, 0.2, 0.0])
    bench = pd.Series(rets.to_numpy() @ target, index=rets.index)
    cov = rets.cov().to_numpy() * 252
    alloc = om.min_tracking_error_allocation(rets, bench, cov, 0.0, benchmark_symbol="SPY")
    assert alloc.weights.sum() == pytest.approx(1.0, abs=1e-9)
    assert np.all(alloc.weights >= -1e-12)
    assert alloc.weights == pytest.approx(target, abs=2e-2)
    assert alloc.extra["tracking_error"] < 1e-3
    assert alloc.extra["benchmark"] == "SPY"


def test_min_te_never_tracks_worse_than_equal_weight():
    rets = _returns(7)
    bench = pd.Series(rets.to_numpy() @ np.array([0.1, 0.1, 0.4, 0.4]) + 0.0001, index=rets.index)
    cov = rets.cov().to_numpy() * 252
    alloc = om.min_tracking_error_allocation(rets, bench, cov, 0.0)
    equal = np.full(4, 0.25)
    active_equal = rets.to_numpy() @ equal - bench.to_numpy()
    te_equal = float(np.std(active_equal, ddof=1)) * np.sqrt(252)
    assert alloc.extra["tracking_error"] <= te_equal + 1e-9
    assert alloc.converged is True


def test_min_te_requires_overlapping_benchmark_history():
    rets = _returns(1, n=10)
    bench = pd.Series(np.zeros(10), index=pd.bdate_range("2010-01-01", periods=10))
    with pytest.raises(ValueError, match="tracking error needs"):
        om.min_tracking_error_allocation(rets, bench, rets.cov().to_numpy() * 252, 0.0)


def test_benchmark_symbol_is_sanitised_to_spy_default():
    from showme.engine.functions.portfolio.port_opt import _benchmark_symbol

    assert _benchmark_symbol(None) == "SPY"
    assert _benchmark_symbol("  qqq ") == "QQQ"
    assert _benchmark_symbol("sp y;drop") == "SPY"
    assert _benchmark_symbol("^GSPC") == "^GSPC"


class _FakeYFinance:
    def __init__(self, names, n_days=600):
        rng = np.random.default_rng(21)
        end = datetime(2026, 10, 30, tzinfo=timezone.utc)
        dates = pd.bdate_range(end=end.date(), periods=n_days)
        self._closes = {}
        for i, name in enumerate(names):
            rets = 0.0003 + (0.006 + 0.002 * i) * rng.normal(size=n_days)
            self._closes[name] = pd.Series(100.0 * np.exp(np.cumsum(rets)), index=dates)

    async def fetch(self, request):
        close = self._closes[request.instrument.symbol]  # KeyError for unknown symbols, like a dead feed
        return pd.DataFrame({"close": close.to_numpy()}, index=close.index)


def _port(names, **params):
    from showme.engine.functions.portfolio.port_opt import PortOptFunction

    fn = PortOptFunction(deps=FunctionDeps(yfinance=_FakeYFinance(_NAMES)))
    return asyncio.run(fn.execute(symbols=names, live=True, days=756, **params))


def test_port_opt_min_te_mode_reports_ex_ante_stats_against_spy():
    result = _port(_NAMES, mode="min_tracking_error", risk_free=0.0)
    section = result.data["min_tracking_error"]
    assert sum(section["weights"].values()) == pytest.approx(1.0, abs=1e-9)
    assert section["tracking_error"] > 0.0
    for key in ("return", "vol", "sharpe"):
        assert key in section
    assert result.data["summary"]["covariance_model"] == "sample_cov"
    assert any("SPY" in w for w in result.warnings)


def test_port_opt_min_te_uses_requested_benchmark_and_gap_when_it_is_missing():
    result = _port(_NAMES, mode="methods", benchmark="GLD")
    assert "min_tracking_error" not in result.data
    assert any("GLD" in w and "min_tracking_error not computed" in w for w in result.warnings)
    assert "hrp" in result.data


def test_port_opt_methods_include_min_te_and_exp_cov_is_applied():
    result = _port(_NAMES, mode="methods", risk_model="exp_cov", risk_free=0.0)
    assert result.data["covariance_model"] == "exp_cov"
    assert "risk_model" not in result.data["unapplied_inputs"]
    assert "min_tracking_error" in result.data
    assert any(row["mode"] == "min_tracking_error" for row in result.data["rows"])


def test_exp_cov_is_reported_as_unapplied_for_legacy_modes():
    result = _port(_NAMES, mode="max_sharpe", risk_model="exp_cov")
    assert "risk_model" in result.data["unapplied_inputs"]


class _FlakyBenchmarkFeed(_FakeYFinance):
    """Prices the assets, but the benchmark's provider call fails outright."""

    async def fetch(self, request):
        if request.instrument.symbol == "BENCH":
            raise RuntimeError("feed down")
        return await super().fetch(request)


def test_benchmark_feed_failure_is_named_in_the_warning():
    from showme.engine.functions.portfolio.port_opt import PortOptFunction

    fn = PortOptFunction(deps=FunctionDeps(yfinance=_FlakyBenchmarkFeed(_NAMES)))
    result = asyncio.run(fn.execute(
        symbols=_NAMES, live=True, days=756, mode="min_tracking_error", risk_free=0.0, benchmark="BENCH",
    ))
    assert "min_tracking_error" not in result.data
    assert any("BENCH" in w and "feed down" in w for w in result.warnings)


def test_decay_applies_to_the_methods_but_min_te_states_it_keeps_sample_estimates():
    result = _port(_NAMES, mode="methods", risk_free=0.0, decay_half_life=63)
    assert result.data["covariance_model"] == "decay_weighted_sample"
    assert "min_tracking_error" in result.data and "hrp" in result.data
    assert any("decay_half_life does not apply to min_tracking_error" in w for w in result.warnings)


def test_min_te_without_decay_carries_no_decay_note():
    result = _port(_NAMES, mode="min_tracking_error", risk_free=0.0)
    assert not any("decay_half_life does not apply" in w for w in result.warnings)
