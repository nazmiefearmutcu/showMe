"""RV sentiment inputs are cached per provider instance for a short TTL (research-sentiment-composite).

A second RV run within the TTL must not call Awareness or the OHLCV adapter again; a failed
read is never cached. Fakes only, no network.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

import pandas as pd

from showme.engine.core.base_data_source import DataKind
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.equity import rv as rv_mod
from showme.engine.functions.equity.rv import RVFunction

AAPL = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)


class _Awareness:
    def __init__(self) -> None:
        self.calls = 0

    async def get(self, path: str, params: Any = None) -> Any:
        self.calls += 1
        if path.startswith("/sentiment/entity/"):
            headlines = [
                {"id": f"h{i}", "title": f"H{i}", "publisher_name": "Reuters", "url": None,
                 "published_at": "2026-11-28T10:00:00+00:00",
                 "sentiment": {"label": "positive", "score": 0.4, "model": "finbert:x"},
                 "quality_label": "standard"}
                for i in range(6)
            ]
            return SimpleNamespace(
                data={"headlines": headlines, "count": 6, "mean": 0.1, "weighted_mean": 0.2},
                generated_at="2026-11-28T10:00:00+00:00",
            )
        return SimpleNamespace(data={"stocks": []}, generated_at=None)


class _Failing(_Awareness):
    async def get(self, path: str, params: Any = None) -> Any:
        self.calls += 1
        raise ConnectionError("awareness down")


class _Yf:
    def __init__(self) -> None:
        self.ohlcv_calls = 0

    async def fetch(self, request: Any) -> Any:
        if request.kind == DataKind.OHLCV:
            self.ohlcv_calls += 1
            return pd.DataFrame({"close": [100.0] * 20 + [110.0] * 20})
        raw = {"trailingPE": 25.0, "priceToBook": 3.0, "marketCap": 1.0e11, "currentPrice": 100.0,
               "priceToSalesTrailing12Months": 5.0, "enterpriseToEbitda": 10.0,
               "enterpriseValue": 1.1e11, "sharesOutstanding": 1.0e9,
               "recommendationMean": 2.0, "numberOfAnalystOpinions": 30}
        return SimpleNamespace(market_cap=1.0e11, extras={"raw": raw})


def _run(yf: _Yf, client: Any, monkeypatch) -> Any:
    monkeypatch.setattr(rv_mod, "get_awareness_client", lambda: client)
    fn = RVFunction(FunctionDeps(yfinance=yf, finnhub=None))
    return asyncio.run(fn.execute(AAPL, peers=["MSFT", "GOOG", "AMZN"]))


def test_rv_is_registered() -> None:
    assert FunctionRegistry.get("RV") is not None


def test_second_run_within_ttl_reuses_awareness_and_momentum(monkeypatch) -> None:
    rv_mod._AWARENESS_CACHE.clear()
    rv_mod._MOMENTUM_CACHE.clear()
    yf = _Yf()
    client = _Awareness()
    first = _run(yf, client, monkeypatch)
    calls_after_first = client.calls
    ohlcv_after_first = yf.ohlcv_calls
    second = _run(yf, client, monkeypatch)
    assert client.calls == calls_after_first
    assert yf.ohlcv_calls == ohlcv_after_first
    # The cached inputs give the same composite as the fresh read.
    assert second.data["sentiment"]["return_21d_pct"] == first.data["sentiment"]["return_21d_pct"]
    assert second.data["sentiment"]["status"] == first.data["sentiment"]["status"]


def test_a_failed_awareness_read_is_not_cached(monkeypatch) -> None:
    rv_mod._AWARENESS_CACHE.clear()
    rv_mod._MOMENTUM_CACHE.clear()
    yf = _Yf()
    failing = _Failing()
    _run(yf, failing, monkeypatch)
    _run(yf, failing, monkeypatch)
    # Each run retried the failing source, so nothing was stored from the failures.
    assert failing.calls >= 4
    assert rv_mod._AWARENESS_CACHE == {}


def test_a_stale_entry_is_refetched(monkeypatch) -> None:
    rv_mod._AWARENESS_CACHE.clear()
    rv_mod._MOMENTUM_CACHE.clear()
    yf = _Yf()
    client = _Awareness()
    _run(yf, client, monkeypatch)
    key = (client, "AAPL")
    stamp, entity, social = rv_mod._AWARENESS_CACHE[key]
    rv_mod._AWARENESS_CACHE[key] = (stamp - rv_mod.SENTIMENT_CACHE_TTL_S - 1.0, entity, social)
    before = client.calls
    _run(yf, client, monkeypatch)
    assert client.calls > before


def test_a_new_provider_instance_never_sees_another_instances_cache(monkeypatch) -> None:
    rv_mod._AWARENESS_CACHE.clear()
    rv_mod._MOMENTUM_CACHE.clear()
    _run(_Yf(), _Awareness(), monkeypatch)
    other = _Awareness()
    _run(_Yf(), other, monkeypatch)
    assert other.calls > 0


def test_cache_store_is_bounded_and_drops_expired_entries_first() -> None:
    # Review fix: the cache must not grow without limit in a long-running process.
    import time as _time

    store: dict = {}
    now = _time.monotonic()
    stale = now - rv_mod.SENTIMENT_CACHE_TTL_S - 10.0
    for i in range(rv_mod.SENTIMENT_CACHE_MAX_ENTRIES):
        store[("stale", i)] = (stale, None)
    rv_mod._remember(store, ("fresh", 0), (now, 1.0))
    assert len(store) == 1
    assert store[("fresh", 0)][1] == 1.0

    for i in range(rv_mod.SENTIMENT_CACHE_MAX_ENTRIES + 50):
        rv_mod._remember(store, ("fresh", i + 1), (now, float(i)))
    assert len(store) <= rv_mod.SENTIMENT_CACHE_MAX_ENTRIES
