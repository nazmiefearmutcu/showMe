"""QLAB ranked signals over an index universe (quant-live-signals-universe, wave 5).

The index members come from the bundled constituent helper, which is replaced here with a
stub so nothing hits the network. An index with no usable market caps is a named
not_configured state, never a zero-filled table.
"""

from __future__ import annotations

import asyncio

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.quant import qlab


@pytest.fixture(autouse=True)
def _reset(monkeypatch: pytest.MonkeyPatch):
    qlab.RUNTIME.ohlcv = None
    yield
    qlab.RUNTIME.ohlcv = None


def _run(**params):
    cls = FunctionRegistry.get("QLAB")
    return asyncio.run(cls().execute(**params)).data


def test_index_universe_feeds_the_ranked_table(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: dict[str, object] = {}

    async def fake_index(raw, universe_size, deps=None):
        seen["raw"] = raw
        seen["size"] = universe_size
        return ["AAA", "BBB"], {"index": raw, "members_total": 500}

    scored: list[str] = []

    def fake_build_row(symbol, df, **kwargs):
        scored.append(symbol)
        return {"symbol": symbol, "score": None, "status": "model_unavailable", "load_state": "no_data"}

    async def no_bars(symbol, days, interval):
        return None

    monkeypatch.setattr(qlab, "_index_universe", fake_index)
    monkeypatch.setattr(qlab, "_default_ohlcv", no_bars)
    monkeypatch.setattr(qlab.signals, "build_row", fake_build_row)
    data = _run(mode="signals", index="SPX", universe_size=5)
    assert seen == {"raw": "SPX", "size": 5}
    assert data["universe_source"] == "index"
    assert data["index"] == "SPX"
    assert sorted(scored) == ["AAA", "BBB"]


def test_index_without_market_caps_is_not_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    async def no_members(raw, universe_size, deps=None):
        return None, {"reason": "Market-cap ranking for SPX is unavailable right now."}

    monkeypatch.setattr(qlab, "_index_universe", no_members)
    data = _run(mode="signals", index="SPX")
    assert data["status"] == "not_configured"
    assert data["universe_source"] == "index"
    assert data.get("rows") is None


def test_user_universe_still_reports_user_source(monkeypatch: pytest.MonkeyPatch) -> None:
    async def no_bars(symbol, days, interval):
        return None

    monkeypatch.setattr(qlab, "_default_ohlcv", no_bars)
    data = _run(mode="signals", universe="AAA,BBB", index="none")
    assert data["universe_source"] == "user"
    assert data["index"] is None
