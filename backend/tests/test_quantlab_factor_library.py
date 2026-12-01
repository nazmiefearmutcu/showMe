"""QLAB factor library, select mode and per-processor statistics (quantlab factor_expr).

The OHLCV provider is replaced through qlab.RUNTIME.ohlcv with deterministic bars
built inside each test, so nothing is fetched from the network. The services
module showme.engine.services.factor_expr (FACT/FACM) is a different evaluator and
is covered by test_factor_expr.py.
"""

from __future__ import annotations

import asyncio

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.quant import qlab
from showme.engine.quantlab import factor_expr as qfx
from showme.engine.quantlab import factor_library

BARS = 300


def _bars(symbol: str, *, growth: float | None = None, n: int = BARS) -> pd.DataFrame:
    """Bars for one symbol. With ``growth`` the close is exp(growth * t): noiseless and
    ordered by growth, so cross-sectional ranks of the close equal forward-return ranks."""
    idx = pd.bdate_range("2024-01-01", periods=n)
    rng = np.random.default_rng(sum(ord(c) for c in symbol))
    if growth is None:
        close = 100.0 * np.exp(np.cumsum(rng.normal(0.0, 0.01, n)))
    else:
        close = 100.0 * np.exp(growth * np.arange(n, dtype=float))
    return pd.DataFrame(
        {
            "open": close * (1.0 + rng.normal(0.0, 0.002, n)),
            "high": close * 1.01,
            "low": close * 0.99,
            "close": close,
            "volume": rng.uniform(1e5, 2e5, n),
        },
        index=idx,
    )


@pytest.fixture(autouse=True)
def _reset_runtime():
    qlab.RUNTIME.ohlcv = None
    qlab.RUNTIME.depth = None
    yield
    qlab.RUNTIME.ohlcv = None
    qlab.RUNTIME.depth = None


def _install(frames: dict[str, pd.DataFrame]) -> None:
    async def fake(symbol: str, days: int, interval: str):
        return frames.get(symbol)

    qlab.RUNTIME.ohlcv = fake


def _run(**params):
    cls = FunctionRegistry.get("QLAB")
    return asyncio.run(cls().execute(**params)).data


def test_qlab_is_registered_and_lists_the_new_modes():
    assert FunctionRegistry.get("QLAB") is not None
    assert "library" in qlab.MODES and "select" in qlab.MODES


def test_library_holds_about_twenty_documented_factors_with_citations():
    entries = factor_library.library_entries()
    assert len(entries) >= 20
    names = [e["name"] for e in entries]
    assert len(set(names)) == len(names)
    for entry in entries:
        for key in ("name", "family", "expression", "description", "citation"):
            assert isinstance(entry[key], str) and entry[key].strip(), (entry["name"], key)


def test_every_library_expression_passes_the_expression_whitelist():
    for entry in factor_library.library_entries():
        qfx.validate_expression(entry["expression"])


def test_library_entries_cannot_be_mutated_through_the_accessor():
    entries = factor_library.library_entries()
    entries[0]["expression"] = "__import__('os')"
    assert factor_library.library_entries()[0]["expression"] != "__import__('os')"


def test_a_non_whitelisted_expression_is_refused():
    with pytest.raises(qfx.FactorExprError):
        qfx.validate_expression("__import__('os').system('x')")


def test_library_mode_returns_every_factor_marked_valid_without_fetching():
    calls: list[str] = []

    async def spy(symbol: str, days: int, interval: str):
        calls.append(symbol)
        return None

    qlab.RUNTIME.ohlcv = spy
    data = _run(mode="library")
    assert data["status"] == "ok"
    assert data["count"] == len(factor_library.library_entries())
    assert all(f["valid"] for f in data["factors"])
    assert calls == []


def test_library_expressions_evaluate_on_an_ohlcv_panel():
    frames = {s: _bars(s) for s in ("AAA", "BBB", "CCC")}
    panel = qlab._build_panel(frames)
    for entry in factor_library.library_entries():
        values = qfx.evaluate(entry["expression"], panel)
        assert values.shape == (BARS, 3), entry["name"]
        assert values.notna().to_numpy().any(), entry["name"]


def test_processor_stats_are_recorded_before_and_after_each_step():
    df = pd.DataFrame(
        np.arange(1.0, 25.0).reshape(8, 3) ** 1.3,
        index=pd.bdate_range("2026-01-05", periods=8),
        columns=["A", "B", "C"],
    )
    out, steps = qfx.apply_processors_traced(df, ["zscore", "winsorize", "tanh"])
    assert [s["processor"] for s in steps] == ["zscore", "winsorize", "tanh"]
    for step in steps:
        for side in ("before", "after"):
            for key in ("n", "mean", "std", "min", "max"):
                assert key in step[side]
    assert steps[0]["after"]["mean"] == pytest.approx(0.0, abs=1e-9)
    pd.testing.assert_frame_equal(out, qfx.apply_processors(df, ["zscore", "winsorize", "tanh"]))


def test_factor_mode_reports_processor_stats_for_the_pipeline():
    frames = {s: _bars(s) for s in ("AAA", "BBB", "CCC")}
    _install(frames)
    data = _run(
        mode="factor", universe="AAA,BBB,CCC",
        expression="close / delay(close, 5) - 1", processors="zscore,tanh",
    )
    assert data["status"] == "ok"
    assert [s["processor"] for s in data["processor_stats"]] == ["zscore", "tanh"]


def test_select_ranks_the_strongest_factor_first_and_marks_the_top_k():
    # Growth-ordered universe: momentum over any window ranks exactly like the
    # forward return, so mom_20 has a mean rank IC of +1. volume is noise, so its
    # |IC| is below 1 and it must rank second.
    growths = {"AAA": 0.001, "BBB": 0.002, "CCC": 0.003, "DDD": 0.004, "EEE": 0.005}
    _install({s: _bars(s, growth=g) for s, g in growths.items()})
    data = _run(
        mode="select", universe="AAA,BBB,CCC,DDD,EEE", factors="mom_20",
        expression="rank(volume)", ic_horizon=5, top_k=1,
    )
    assert data["status"] == "ok"
    measured = [r for r in data["ranking"] if r["status"] == "ok"]
    assert [r["name"] for r in measured] == ["mom_20", "custom"]
    assert measured[0]["mean_ic"] == pytest.approx(1.0, abs=1e-6)
    assert measured[0]["rank"] == 1 and measured[1]["rank"] == 2
    assert measured[0]["selected"] is True and measured[1]["selected"] is False
    assert data["selected"] == ["mom_20"]


def test_select_orders_by_absolute_mean_ic_and_picks_top_k_across_the_library():
    frames = {s: _bars(s) for s in ("AAA", "BBB", "CCC", "DDD", "EEE")}
    _install(frames)
    data = _run(mode="select", universe="AAA,BBB,CCC,DDD,EEE", top_k=3, ic_horizon=5)
    measured = [r for r in data["ranking"] if r["status"] == "ok"]
    assert measured, "library factors should produce IC on five symbols"
    magnitudes = [abs(r["mean_ic"]) for r in measured]
    assert magnitudes == sorted(magnitudes, reverse=True)
    assert [r["rank"] for r in measured] == list(range(1, len(measured) + 1))
    assert data["selected"] == [r["name"] for r in measured[:3]]


def test_select_reports_unknown_factor_names_instead_of_dropping_them():
    _install({s: _bars(s, growth=g) for s, g in {"AAA": 0.001, "BBB": 0.002, "CCC": 0.003}.items()})
    data = _run(mode="select", universe="AAA,BBB,CCC", factors="mom_20,not_a_factor", ic_horizon=5)
    assert data["unknown_factors"] == ["not_a_factor"]
    assert any(r["name"] == "mom_20" for r in data["ranking"])


def test_select_with_one_priced_symbol_is_an_insufficient_universe_not_zeros():
    _install({"AAA": _bars("AAA")})
    data = _run(mode="select", universe="AAA,BBB", ic_horizon=5)
    assert data["status"] == "insufficient_universe"
    assert data["ranking"] is None
    assert data["missing_symbols"] == ["BBB"]


def test_select_needs_at_least_two_symbols():
    data = _run(mode="select", universe="AAA", ic_horizon=5)
    assert data["status"] == "needs_input"
