"""TopK-Dropout over an index's constituents (QLAB mode=topk, index=...).

The index universe comes from ICX's bundled keyless constituent table. Prices are
replaced through QLAB's RUNTIME hooks; nothing hits the network. An index with no
bundled list is an honest not_configured state that names the user-universe
alternative, never an invented universe.
"""

from __future__ import annotations

import asyncio

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.quant import qlab
from showme.engine.functions.screen import icx


def _ohlcv(symbol: str, n: int = 160) -> pd.DataFrame:
    rng = np.random.default_rng(sum(ord(c) for c in symbol))
    idx = pd.date_range("2024-01-01", periods=n, freq="D")
    close = 100 * np.exp(np.cumsum(rng.normal(0.0004, 0.012, n)))
    return pd.DataFrame(
        {"open": close, "high": close * 1.01, "low": close * 0.99, "close": close, "volume": 1000.0},
        index=idx,
    )


@pytest.fixture(autouse=True)
def _fake_prices():
    calls: list[str] = []

    async def _ohlcv_fake(symbol, days, interval):
        calls.append(symbol)
        return _ohlcv(symbol)

    qlab.RUNTIME.ohlcv = _ohlcv_fake
    qlab.RUNTIME.depth = None
    yield calls
    qlab.RUNTIME.ohlcv = None
    qlab.RUNTIME.depth = None


def _run(**params):
    cls = FunctionRegistry.get("QLAB")
    return asyncio.run(cls().execute(**params)).data


def _spx_first(n: int) -> list[str]:
    return [sym.strip().upper() for sym, _ in icx._index_members("SPX")][:n]


def test_handler_is_registered_for_topk_index_tests():
    assert FunctionRegistry.get("QLAB") is qlab.QLABFunction


def test_spx_universe_uses_bundled_constituents_and_says_so(_fake_prices):
    out = _run(mode="topk", index="SPX", universe_size=6, k=2, n_drop=1, rebalance_every=10)

    assert out["status"] == "ok"
    assert out["universe_source"] == "index:SPX"
    assert out["index"] == "SPX"
    assert out["index_members_total"] == len(icx._index_members("SPX"))
    assert out["index_members_used"] == 6
    assert "not ranked by market cap" in out["universe_note"]
    assert out["index_source"].startswith("ICX bundled")
    # Only the first six bundled members were priced, so no other name was fetched.
    assert set(_fake_prices) <= set(_spx_first(6))


def test_index_holdings_are_drawn_from_the_index_universe(_fake_prices):
    out = _run(mode="topk", index="SPX", universe_size=7, k=3, n_drop=1, rebalance_every=10)

    universe = set(_spx_first(7))
    assert out["holdings"], "the rebalance log must be emitted"
    for snap in out["holdings"]:
        assert set(snap["holdings"]) <= universe
        assert len(snap["holdings"]) <= 3


def test_ndx_index_resolves_through_the_alias_table(_fake_prices):
    out = _run(mode="topk", index="NASDAQ 100", universe_size=5, k=2, n_drop=0, rebalance_every=10)

    assert out["status"] == "ok"
    assert out["index"] == "NDX"


def test_regional_index_runs_from_its_bundled_list(_fake_prices):
    out = _run(mode="topk", index="FTSE", universe_size=5, k=2, n_drop=0, rebalance_every=10)

    assert out["status"] == "ok"
    assert out["index"] == "FTSE"
    assert set(_fake_prices) <= {sym.strip().upper() for sym, _ in icx._index_members("FTSE")[:5]}


def test_index_key_error_from_provider_is_not_configured(monkeypatch, _fake_prices):
    def _missing(code):
        raise KeyError(code)

    monkeypatch.setattr(icx, "_index_members", _missing)
    out = _run(mode="topk", index="SPX", universe_size=5, k=2)

    assert out["status"] == "not_configured"
    assert out["alternative"]
    assert _fake_prices == []


def test_empty_bundled_list_is_not_configured_and_fetches_nothing(monkeypatch, _fake_prices):
    monkeypatch.setattr(icx, "_index_members", lambda code: [])
    out = _run(mode="topk", index="SPX", universe_size=5, k=2)

    assert out["status"] == "not_configured"
    assert out["alternative"]
    assert out["equity"] is None
    assert _fake_prices == []


def test_unknown_index_code_is_not_configured(_fake_prices):
    out = _run(mode="topk", index="NOPE", universe_size=5, k=2)

    assert out["status"] == "not_configured"
    assert "NOPE" in out["reason"]
    assert _fake_prices == []


def test_universe_size_out_of_bounds_is_an_input_error(_fake_prices):
    out = _run(mode="topk", index="SPX", universe_size=99, k=2)

    assert out["status"] == "invalid_input"
    assert "universe_size" in out["reason"]
    assert _fake_prices == []


def test_user_universe_still_runs_when_no_index_is_selected(_fake_prices):
    out = _run(mode="topk", index="none", universe=["AAPL", "MSFT", "NVDA"], k=2, n_drop=1, rebalance_every=10)

    assert out["status"] == "ok"
    assert out["universe_source"] == "user"
    assert set(_fake_prices) == {"AAPL", "MSFT", "NVDA"}
