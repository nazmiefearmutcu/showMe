"""QLAB is reachable through the catalog and its modes answer without the network.

Provider calls are replaced through QLAB's RUNTIME hooks; nothing hits the network.
"""
from __future__ import annotations

import asyncio
import importlib
import pkgutil

import numpy as np
import pandas as pd
import pytest

import showme.manifest.seeds as seeds_pkg
from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.quant import qlab
from showme.manifest import registry as manifest_registry
from showme.manifest.enums import ControlKind


def _load_seeds() -> None:
    for mod in pkgutil.iter_modules(seeds_pkg.__path__):
        importlib.import_module(f"{seeds_pkg.__name__}.{mod.name}")


def _ohlcv(symbol: str, n: int = 120, seed: int = 0) -> pd.DataFrame:
    rng = np.random.default_rng(seed + len(symbol))
    idx = pd.date_range("2024-01-01", periods=n, freq="D")
    close = 100 * np.exp(np.cumsum(rng.normal(0.0005, 0.01, n)))
    return pd.DataFrame(
        {"open": close, "high": close * 1.01, "low": close * 0.99, "close": close, "volume": 1000.0},
        index=idx,
    )


@pytest.fixture(autouse=True)
def _reset_runtime():
    qlab.RUNTIME.ohlcv = None
    qlab.RUNTIME.depth = None
    yield
    qlab.RUNTIME.ohlcv = None
    qlab.RUNTIME.depth = None


def _run(**params):
    cls = FunctionRegistry.get("QLAB")
    fn = cls()
    return asyncio.run(fn.execute(**params)).data


def test_handler_is_registered_under_its_code():
    assert FunctionRegistry.get("QLAB") is qlab.QLABFunction


def test_handler_declares_a_one_line_description():
    assert qlab.QLABFunction.description
    assert "\n" not in qlab.QLABFunction.description


def test_manifest_seeded_and_every_declared_input_is_read_by_handler():
    _load_seeds()
    assert "QLAB" in manifest_registry.REGISTRY
    manifest = manifest_registry.REGISTRY.get("QLAB")
    assert manifest.code == "QLAB"
    source = open(qlab.__file__, encoding="utf-8").read()
    for spec in manifest.inputs:
        assert f'"{spec.name}"' in source or f"'{spec.name}'" in source, f"dead control: {spec.name}"
    assert ControlKind.SELECT in {s.control for s in manifest.inputs}


def test_unknown_mode_is_refused():
    with pytest.raises(ValueError):
        _run(mode="unknown")


def test_labels_without_provider_is_a_named_state_not_zeros():
    async def _boom(symbol, days, interval):
        raise RuntimeError("down")

    qlab.RUNTIME.ohlcv = _boom
    data = _run(mode="labels", symbol="AAPL")
    assert data["status"] == "provider_unavailable"
    assert data["labels"] is None


def test_labels_with_data_report_purge_horizon_and_dates():
    async def _fetch(symbol, days, interval):
        return _ohlcv(symbol)

    qlab.RUNTIME.ohlcv = _fetch
    data = _run(mode="labels", symbol="AAPL", label_method="fixed_horizon", horizon=3)
    assert data["status"] == "ok"
    assert data["purge_bars"] == 3
    assert len(data["labels"]) == len(data["dates"]) == 120
    assert data["labels"][-1] is None


def test_factor_mode_ranks_universe_and_marks_missing_symbols():
    async def _fetch(symbol, days, interval):
        if symbol == "NOPE":
            return None
        return _ohlcv(symbol, seed=len(symbol))

    qlab.RUNTIME.ohlcv = _fetch
    data = _run(
        mode="factor",
        universe="AAA, BBBB, CCCCC, NOPE",
        expression="close / delay(close, 20) - 1",
        processors="zscore",
    )
    assert data["status"] == "ok"
    assert data["missing_symbols"] == ["NOPE"]
    assert [row["rank"] for row in data["scores"]] == list(range(1, len(data["scores"]) + 1))


def test_factor_mode_refuses_unsafe_expression_before_fetching():
    calls: list[str] = []

    async def _fetch(symbol, days, interval):
        calls.append(symbol)
        return _ohlcv(symbol)

    qlab.RUNTIME.ohlcv = _fetch
    data = _run(mode="factor", universe="AAA,BBB", expression="__import__('os')")
    assert data["status"] == "invalid_input"
    assert calls == []


def test_topk_mode_returns_equity_and_summary():
    async def _fetch(symbol, days, interval):
        return _ohlcv(symbol, seed=len(symbol) * 3)

    qlab.RUNTIME.ohlcv = _fetch
    data = _run(mode="topk", universe="AAA,BBB,CCC,DDD", k=2, n_drop=1, rebalance_every=10)
    assert data["status"] == "ok"
    assert data["summary"]["rebalances"] == len(data["dates"]) > 0
    assert len(data["equity"]) == len(data["dates"])


def test_cfa_sample_size_needs_no_provider():
    data = _run(mode="cfa", analysis="sample_size", sigma=1.0, margin=0.1, confidence=0.95)
    assert data["status"] == "ok"
    assert data["result"]["n"] == 385


def test_book_mode_without_depth_reports_provider_state():
    async def _none(symbol):
        return None

    qlab.RUNTIME.depth = _none
    data = _run(mode="book", symbol="BTCUSDT", side="buy", size=1)
    assert data["status"] == "no_data"
    assert data["walk"] is None


def test_book_mode_walks_published_ladder():
    async def _depth(symbol):
        return {"asks": [["101", "2"], ["102", "3"]], "bids": [["99", "1"]]}

    qlab.RUNTIME.depth = _depth
    data = _run(mode="book", symbol="BTCUSDT", side="buy", size=4)
    assert data["walk"]["avg_fill"] == pytest.approx(101.5)
    assert data["status"] == "ok"


def test_avs_mode_is_a_pure_model():
    data = _run(mode="avs", mid=100, inventory=2, gamma=0.1, sigma=0.02, time_left=1, k=1.5)
    assert data["status"] == "ok"
    assert data["quotes"]["bid"] < data["quotes"]["ask"]


def test_book_invalid_side_is_refused_before_any_depth_fetch():
    calls: list[str] = []

    async def _depth(symbol):
        calls.append(symbol)
        return {"asks": [["101", "2"]], "bids": [["99", "1"]]}

    qlab.RUNTIME.depth = _depth
    data = _run(mode="book", symbol="BTCUSDT", side="hold", size=1)
    assert data["status"] == "invalid_input"
    assert calls == []


def test_book_rate_limit_is_a_provider_state_not_no_data(monkeypatch):
    class _Resp:
        status_code = 429

        def json(self):
            return {}

    class _Client:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def get(self, url, params=None):
            return _Resp()

    monkeypatch.setattr(qlab.httpx, "AsyncClient", lambda **kwargs: _Client())
    data = _run(mode="book", symbol="BTCUSDT", side="buy", size=1)
    assert data["status"] == "provider_unavailable"
    assert data["walk"] is None


def test_book_unknown_symbol_400_is_no_data(monkeypatch):
    class _Resp:
        status_code = 400

    class _Client:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def get(self, url, params=None):
            return _Resp()

    monkeypatch.setattr(qlab.httpx, "AsyncClient", lambda **kwargs: _Client())
    data = _run(mode="book", symbol="NOPE", side="buy", size=1)
    assert data["status"] == "no_data"


def test_book_depth_exceeded_keeps_the_partial_walk():
    async def _depth(symbol):
        return {"asks": [["101", "2"]], "bids": [["99", "1"]]}

    qlab.RUNTIME.depth = _depth
    data = _run(mode="book", symbol="BTCUSDT", side="buy", size=5)
    assert data["status"] == "exceeds_displayed_depth"
    assert data["walk"]["filled"] == pytest.approx(2.0)
    assert data["walk"]["unfilled"] == pytest.approx(3.0)


def test_factor_and_rotation_payloads_name_their_source():
    async def _fetch(symbol, days, interval):
        return _ohlcv(symbol, seed=len(symbol) * 5)

    qlab.RUNTIME.ohlcv = _fetch
    factor = _run(mode="factor", universe="AAA,BBB,CCC", expression="close / delay(close, 5) - 1")
    assert factor["source"] == "yfinance"
    rot = _run(mode="topk", universe="AAA,BBB,CCC", k=2, n_drop=1, rebalance_every=10)
    assert rot["source"] == "yfinance"
