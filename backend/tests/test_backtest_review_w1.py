"""Review fixes for the w1 backtest package (offline: every provider is a fake).

Covers the adversarial-review findings: named live-run states (never the
no-run placeholder), one headline Sharpe per run, and the BTFW summary reading
the same measurement as the metrics block.
"""

from __future__ import annotations

import asyncio

import numpy as np
import pandas as pd

from showme.engine.core.base_function import FunctionDeps
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.portfolio import btfw as btfw_mod
from showme.engine.functions.portfolio.btfw import BTFWFunction


def _inst() -> Instrument:
    return Instrument(symbol="TEST", asset_class=AssetClass.EQUITY)


def _bars(n: int = 900) -> pd.DataFrame:
    rng = np.random.default_rng(11)
    close = 100 + np.cumsum(rng.normal(0.05, 1.0, n))
    close = np.abs(close) + 10.0
    idx = pd.date_range(end="2026-06-01", periods=n, freq="B")
    return pd.DataFrame({"open": close, "high": close * 1.01, "low": close * 0.99,
                         "close": close, "volume": 1_000_000.0}, index=idx)


class _FakeYF:
    async def fetch(self, req):  # noqa: ARG002 - the request is irrelevant offline
        return _bars()


def _run(deps: FunctionDeps, **params):
    return asyncio.run(BTFWFunction(deps).execute(instrument=_inst(), live=True, **params))


def test_live_summary_headline_is_the_same_measurement_as_metrics() -> None:
    res = _run(FunctionDeps(yfinance=_FakeYF()), strategy="sma_crossover")
    assert res.data["status"] == "ok"
    summary = res.data["summary"]
    metrics = res.data["metrics"]
    # One annualised, interval-aware Sharpe per run, not a second legacy figure.
    assert summary["oos_sharpe"] == metrics["sharpe"]
    assert summary["oos_cagr"] == metrics["cagr"]
    assert summary["oos_max_drawdown"] == metrics["max_drawdown"]


def test_engine_failure_is_a_named_run_failed_state_not_a_placeholder(monkeypatch) -> None:
    class _Boom:
        def __init__(self, *a, **k):
            raise ValueError("history too short for folds")

    monkeypatch.setattr(btfw_mod, "WalkForwardBacktest", _Boom)
    res = _run(FunctionDeps(yfinance=_FakeYF()), strategy="sma_crossover")
    assert res.data["status"] == "run_failed"
    assert res.data["is_placeholder"] is False
    assert res.data["metrics"] is None
    assert res.data["equity_curve"] == []
    assert res.metadata["is_placeholder"] is False
    assert "history too short" in res.data["reason"]
    assert "local_backtest_model" not in res.sources


def test_missing_provider_is_provider_unavailable_not_placeholder() -> None:
    res = _run(FunctionDeps(yfinance=None), strategy="sma_crossover")
    assert res.data["status"] == "provider_unavailable"
    assert res.data["is_placeholder"] is False
    assert res.data["measured"] is False
    assert res.data["summary"]["oos_sharpe"] is None
    assert res.metadata["live"] is True


def test_no_run_placeholder_still_marks_live_false() -> None:
    inst = _inst()
    res = asyncio.run(BTFWFunction().execute(instrument=inst, live=False,
                                             strategy="sma_crossover"))
    assert res.data["status"] == "placeholder"
    assert res.data["is_placeholder"] is True
    assert res.data["equity_curve"] == []
