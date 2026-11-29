"""TopK-Dropout over an index's constituents (QLAB mode=topk, index=...).

The index universe is the largest members by keyless market cap. The bundled ICX
constituent table gives the member list; market caps come from the keyless Yahoo quote
batch through QLAB's RUNTIME hooks. Prices are replaced too, so nothing hits the network.
An index with no bundled list, or with no usable market caps, is an honest not_configured
state that names the user-universe alternative, never an invented universe.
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


def _unique_members(code: str) -> list[str]:
    return list(dict.fromkeys(sym.strip().upper() for sym, _ in icx._index_members(code)))


def _largest(code: str, n: int) -> list[str]:
    """Fake caps grow with bundled position, so the largest names are the LAST bundled ones."""
    return list(reversed(_unique_members(code)))[:n]


@pytest.fixture(autouse=True)
def _fake_sources():
    priced: list[str] = []
    cap_requests: list[list[str]] = []
    state: dict = {"caps": None}

    async def _ohlcv_fake(symbol, days, interval):
        priced.append(symbol)
        return _ohlcv(symbol)

    async def _marketcap_fake(symbols):
        cap_requests.append(list(symbols))
        if state["caps"] is not None:
            return state["caps"](symbols)
        return {
            sym: {"market_cap": float(1_000_000_000 * (i + 1)), "currency": "USD"}
            for i, sym in enumerate(symbols)
        }

    qlab.RUNTIME.ohlcv = _ohlcv_fake
    qlab.RUNTIME.marketcap = _marketcap_fake
    qlab.RUNTIME.depth = None
    yield {"priced": priced, "cap_requests": cap_requests, "state": state}
    qlab.RUNTIME.ohlcv = None
    qlab.RUNTIME.marketcap = None
    qlab.RUNTIME.depth = None


def _run(**params):
    cls = FunctionRegistry.get("QLAB")
    return asyncio.run(cls().execute(**params)).data


def test_handler_is_registered_for_topk_index_tests():
    assert FunctionRegistry.get("QLAB") is qlab.QLABFunction


def test_spx_universe_is_the_largest_members_by_market_cap(_fake_sources):
    out = _run(mode="topk", index="SPX", universe_size=6, k=2, n_drop=1, rebalance_every=10)

    assert out["status"] == "ok"
    assert out["universe_source"] == "index:SPX"
    assert out["index"] == "SPX"
    assert out["index_members_total"] == len(icx._index_members("SPX"))
    assert out["index_members_used"] == 6
    assert out["index_source"].startswith("ICX bundled constituent list")
    assert "Largest 6" in out["universe_note"]
    assert "as of" in out["universe_note"]
    assert [row["symbol"] for row in out["index_ranking"]] == _largest("SPX", 6)
    assert out["index_ranking_currency"] == "USD"
    assert out["index_ranking_as_of"]
    # Only the six largest names were priced.
    assert set(_fake_sources["priced"]) == set(_largest("SPX", 6))


def test_market_cap_request_covers_the_full_bundled_list(_fake_sources):
    _run(mode="topk", index="SPX", universe_size=5, k=2, n_drop=0, rebalance_every=10)

    (request,) = _fake_sources["cap_requests"]
    assert request == _unique_members("SPX")


def test_index_holdings_are_drawn_from_the_ranked_universe(_fake_sources):
    out = _run(mode="topk", index="SPX", universe_size=7, k=3, n_drop=1, rebalance_every=10)

    universe = set(_largest("SPX", 7))
    assert out["holdings"], "the rebalance log must be emitted"
    for snap in out["holdings"]:
        assert set(snap["holdings"]) <= universe
        assert len(snap["holdings"]) <= 3


def test_ndx_index_resolves_through_the_alias_table(_fake_sources):
    out = _run(mode="topk", index="NASDAQ 100", universe_size=5, k=2, n_drop=0, rebalance_every=10)

    assert out["status"] == "ok"
    assert out["index"] == "NDX"


def test_regional_index_ranks_its_bundled_list(_fake_sources):
    out = _run(mode="topk", index="FTSE", universe_size=5, k=2, n_drop=0, rebalance_every=10)

    assert out["status"] == "ok"
    assert out["index"] == "FTSE"
    assert set(_fake_sources["priced"]) == set(_largest("FTSE", 5))


def test_ranking_uses_caps_not_bundled_order(_fake_sources):
    """A cap map that favours the first bundled members must pick those members."""
    members = _unique_members("SPX")

    def _first_biggest(symbols):
        return {sym: {"market_cap": float(10**12 - i), "currency": "USD"} for i, sym in enumerate(symbols)}

    _fake_sources["state"]["caps"] = _first_biggest
    out = _run(mode="topk", index="SPX", universe_size=5, k=2, n_drop=0, rebalance_every=10)

    assert [row["symbol"] for row in out["index_ranking"]] == members[:5]


def test_members_in_another_currency_are_left_out_of_the_ranking(_fake_sources):
    def _mixed(symbols):
        caps = {}
        for i, sym in enumerate(symbols):
            currency = "GBP" if i % 5 == 0 else "USD"
            caps[sym] = {"market_cap": float(10**9 * (i + 1)), "currency": currency}
        return caps

    _fake_sources["state"]["caps"] = _mixed
    out = _run(mode="topk", index="SPX", universe_size=5, k=2, n_drop=0, rebalance_every=10)

    unique = _unique_members("SPX")
    assert out["index_ranking_currency"] == "USD"
    assert out["index_excluded_other_currency"] == len([i for i in range(len(unique)) if i % 5 == 0])
    assert all(row["currency"] == "USD" for row in out["index_ranking"])
    assert len(out["index_ranking"]) == 5
    assert "Left out:" in out["universe_note"]
    assert out["index_excluded_without_market_cap"] == 0


def test_no_market_caps_is_not_configured_and_fetches_nothing(_fake_sources):
    _fake_sources["state"]["caps"] = lambda symbols: {}
    out = _run(mode="topk", index="SPX", universe_size=5, k=2)

    assert out["status"] == "not_configured"
    assert out["equity"] is None
    assert "Market-cap ranking" in out["reason"]
    assert out["alternative"]
    assert _fake_sources["priced"] == []


def test_market_cap_provider_failure_is_not_configured(_fake_sources):
    async def _boom(symbols):
        raise RuntimeError("quote service down")

    qlab.RUNTIME.marketcap = _boom
    out = _run(mode="topk", index="SPX", universe_size=5, k=2)

    assert out["status"] == "not_configured"
    assert out["alternative"]
    assert _fake_sources["priced"] == []


def test_index_key_error_from_provider_is_not_configured(monkeypatch, _fake_sources):
    def _missing(code):
        raise KeyError(code)

    monkeypatch.setattr(icx, "_index_members", _missing)
    out = _run(mode="topk", index="SPX", universe_size=5, k=2)

    assert out["status"] == "not_configured"
    assert out["alternative"]
    assert _fake_sources["priced"] == []


def test_empty_bundled_list_is_not_configured_and_fetches_nothing(monkeypatch, _fake_sources):
    monkeypatch.setattr(icx, "_index_members", lambda code: [])
    out = _run(mode="topk", index="SPX", universe_size=5, k=2)

    assert out["status"] == "not_configured"
    assert out["alternative"]
    assert out["equity"] is None
    assert _fake_sources["priced"] == []


def test_unknown_index_code_is_not_configured(_fake_sources):
    out = _run(mode="topk", index="NOPE", universe_size=5, k=2)

    assert out["status"] == "not_configured"
    assert "NOPE" in out["reason"]
    assert _fake_sources["priced"] == []


def test_universe_size_out_of_bounds_is_an_input_error(_fake_sources):
    out = _run(mode="topk", index="SPX", universe_size=99, k=2)

    assert out["status"] == "invalid_input"
    assert "universe_size" in out["reason"]
    assert _fake_sources["priced"] == []


def test_user_universe_still_runs_when_no_index_is_selected(_fake_sources):
    out = _run(mode="topk", index="none", universe=["AAPL", "MSFT", "NVDA"], k=2, n_drop=1, rebalance_every=10)

    assert out["status"] == "ok"
    assert out["universe_source"] == "user"
    assert set(_fake_sources["priced"]) == {"AAPL", "MSFT", "NVDA"}
    assert _fake_sources["cap_requests"] == []


def test_members_without_a_market_cap_are_counted_as_left_out(_fake_sources):
    def _partial(symbols):
        # Every third member has no usable cap; the rest are USD.
        return {
            sym: {"market_cap": float(10**9 * (i + 1)), "currency": "USD"}
            for i, sym in enumerate(symbols)
            if i % 3 != 0
        }

    _fake_sources["state"]["caps"] = _partial
    out = _run(mode="topk", index="SPX", universe_size=5, k=2, n_drop=0, rebalance_every=10)

    unique = _unique_members("SPX")
    expected_missing = len([i for i in range(len(unique)) if i % 3 == 0])
    assert out["status"] == "ok"
    assert out["index_excluded_without_market_cap"] == expected_missing
    assert f"{expected_missing} without a usable market cap" in out["universe_note"]


def test_index_rotation_states_its_survivorship_bias(_fake_sources):
    out = _run(mode="topk", index="SPX", universe_size=5, k=2, n_drop=0, rebalance_every=10)

    note = out["index_selection_bias_note"]
    assert "survivorship" in note and "look-ahead" in note
    assert "Universe" in note


def test_user_universe_carries_no_index_bias_note(_fake_sources):
    out = _run(mode="topk", universe="AAPL,MSFT,NVDA", k=2, n_drop=0, rebalance_every=10)

    assert out["universe_source"] == "user"
    assert "index_selection_bias_note" not in out


def test_default_marketcap_reads_the_yahoo_batch_shape(monkeypatch):
    """The keyless path (no RUNTIME hook): raw Yahoo quote rows, positive caps only."""
    monkeypatch.setattr(qlab.RUNTIME, "marketcap", None)
    seen: dict = {}

    class _Yf:
        async def fetch_refdata_batch(self, symbols, *, timeout=None, **_kw):
            seen["symbols"] = list(symbols)
            return {
                "AAPL": {"symbol": "AAPL", "marketCap": 3.0e12, "currency": "usd"},
                "ZERO": {"symbol": "ZERO", "marketCap": 0, "currency": "USD"},
                "NONE": {"symbol": "NONE", "marketCap": None, "currency": "USD"},
                "BAD": "not-a-dict",
                "NANCAP": {"symbol": "NANCAP", "marketCap": float("nan"), "currency": "USD"},
            }

    class _Deps:
        yfinance = _Yf()

    out = asyncio.run(qlab._default_marketcap(_Deps(), ["AAPL", "ZERO", "NONE", "BAD", "NANCAP"]))

    assert seen["symbols"] == ["AAPL", "ZERO", "NONE", "BAD", "NANCAP"]
    assert out == {"AAPL": {"market_cap": 3.0e12, "currency": "USD"}}


def test_default_marketcap_without_a_provider_returns_nothing(monkeypatch):
    monkeypatch.setattr(qlab.RUNTIME, "marketcap", None)
    assert asyncio.run(qlab._default_marketcap(None, ["AAPL"])) == {}


def test_default_marketcap_provider_exception_is_a_named_not_configured_state(monkeypatch):
    monkeypatch.setattr(qlab.RUNTIME, "marketcap", None)

    class _Yf:
        async def fetch_refdata_batch(self, symbols, *, timeout=None, **_kw):
            raise ConnectionError("yahoo unreachable")

    class _Deps:
        yfinance = _Yf()

    chosen, meta = asyncio.run(qlab._index_universe("SPX", 5, _Deps()))
    assert chosen is None
    assert "unavailable" in meta["reason"]
