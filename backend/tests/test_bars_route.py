"""FastAPI route tests for GET /api/bars (keyless chart-engine OHLCV).

Covers the provider seams (Binance interval mapping, Yahoo interval+range
mapping), honest empty responses (unsupported pairs, provider failures),
limit slicing / ascending order / ms timestamps, and the 5 s TTL cache.
"""
from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient
from showme.server import build_app
from showme.server_routes import bars as bars_mod


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    bars_mod.bars_cache_clear()
    app = build_app(engine_root=None)
    return TestClient(app)


def _bar(t: int, price: float) -> dict[str, Any]:
    return {"t": t, "o": price, "h": price + 1.0, "l": price - 1.0, "c": price + 0.5, "v": 10.0}


# ── (a) crypto Binance mapping ────────────────────────────────────────────


def test_crypto_binance_interval_mapping(client, monkeypatch):
    calls: list[tuple[str, str, int]] = []

    async def fake_fetch(symbol: str, interval: str, limit: int):
        calls.append((symbol, interval, limit))
        return [_bar(1_700_000_000_000, 34_000.0)]

    monkeypatch.setattr(bars_mod, "fetch_binance_bars", fake_fetch)
    r = client.get("/api/bars?symbol=btcusdt&interval=1D&limit=5")
    assert r.status_code == 200
    body = r.json()
    assert calls == [("BTCUSDT", "1d", 5)]
    assert body["source"] == "binance"
    assert body["symbol"] == "BTCUSDT"
    assert body["interval"] == "1d"
    assert body["bars"][0]["t"] == 1_700_000_000_000


def test_crypto_month_interval_maps_to_1mo_not_minutes(client, monkeypatch):
    calls: list[tuple[str, str, int]] = []

    async def fake_fetch(symbol: str, interval: str, limit: int):
        calls.append((symbol, interval, limit))
        return []

    monkeypatch.setattr(bars_mod, "fetch_binance_bars", fake_fetch)
    r = client.get("/api/bars?symbol=ETHUSDT&interval=1M&limit=7")
    assert r.status_code == 200
    assert r.json()["interval"] == "1M"
    assert calls == [("ETHUSDT", "1mo", 7)]


# ── (b) yahoo interval + range mapping ────────────────────────────────────


def test_normalize_interval_aliases_keep_minute_and_month_apart():
    assert bars_mod.normalize_interval("1D") == "1d"
    assert bars_mod.normalize_interval("1W") == "1w"
    assert bars_mod.normalize_interval("1m") == "1m"
    assert bars_mod.normalize_interval("1M") == "1M"
    assert bars_mod.normalize_interval("60m") == "1h"
    assert bars_mod.normalize_interval("wat") == "1m"


def test_yahoo_interval_mapping_and_range(client, monkeypatch):
    calls: list[tuple[str, str, str]] = []

    async def fake_fetch(symbol: str, interval: str, yahoo_range: str):
        calls.append((symbol, interval, yahoo_range))
        return [_bar(1_700_000_000_000, 190.0)]

    monkeypatch.setattr(bars_mod, "fetch_yahoo_bars", fake_fetch)
    r = client.get("/api/bars?symbol=AAPL&interval=1h&limit=300")
    assert r.status_code == 200
    body = r.json()
    assert calls == [("AAPL", "60m", "730d")]
    assert body["source"] == "yahoo"
    assert body["symbol"] == "AAPL"
    assert body["interval"] == "1h"


def test_yahoo_daily_interval_mapping(client, monkeypatch):
    calls: list[tuple[str, str, str]] = []

    async def fake_fetch(symbol: str, interval: str, yahoo_range: str):
        calls.append((symbol, interval, yahoo_range))
        return []

    monkeypatch.setattr(bars_mod, "fetch_yahoo_bars", fake_fetch)
    r = client.get("/api/bars?symbol=MSFT&interval=1D&limit=10")
    assert r.status_code == 200
    assert calls == [("MSFT", "1d", "10y")]


# ── (c) seconds on equity → honest empty ──────────────────────────────────


def test_seconds_interval_on_equity_returns_honest_empty(client, monkeypatch):
    async def boom(*args: Any, **kwargs: Any):
        raise AssertionError("provider must not be called for unsupported pairs")

    monkeypatch.setattr(bars_mod, "fetch_yahoo_bars", boom)
    r = client.get("/api/bars?symbol=MSFT&interval=1s")
    assert r.status_code == 200
    body = r.json()
    assert body["bars"] == []
    assert body["source"] == "yahoo"
    assert body["reason"] == "1s bars are not available for yahoo instruments"


def test_second_only_interval_is_honest_empty_for_both_sources(client, monkeypatch):
    async def boom(*args: Any, **kwargs: Any):
        raise AssertionError("provider must not be called for unsupported pairs")

    monkeypatch.setattr(bars_mod, "fetch_yahoo_bars", boom)
    monkeypatch.setattr(bars_mod, "fetch_binance_bars", boom)
    equity = client.get("/api/bars?symbol=MSFT&interval=5s")
    assert equity.status_code == 200
    assert equity.json()["bars"] == []
    assert equity.json()["reason"] == "5s bars are not available for yahoo instruments"

    crypto = client.get("/api/bars?symbol=BTCUSDT&interval=15s")
    assert crypto.status_code == 200
    assert crypto.json()["bars"] == []
    assert (
        crypto.json()["reason"]
        == "15s bars are not available for binance instruments"
    )


# ── (d) limit slicing + ascending order + t is ms ─────────────────────────


def test_limit_slicing_sorts_ascending_and_keeps_latest(client, monkeypatch):
    base = 1_700_000_000_000
    shuffled = [
        _bar(base + 4 * 60_000, 5.0),
        _bar(base, 1.0),
        _bar(base + 2 * 60_000, 3.0),
        _bar(base + 60_000, 2.0),
        _bar(base + 3 * 60_000, 4.0),
    ]

    async def fake_fetch(symbol: str, interval: str, limit: int):
        return shuffled

    monkeypatch.setattr(bars_mod, "fetch_binance_bars", fake_fetch)
    r = client.get("/api/bars?symbol=BTCUSDT&interval=1m&limit=3")
    assert r.status_code == 200
    bars = r.json()["bars"]
    assert [b["t"] for b in bars] == [
        base + 2 * 60_000,
        base + 3 * 60_000,
        base + 4 * 60_000,
    ]
    assert all(isinstance(b["t"], int) for b in bars)


def test_limit_is_bounded_by_query_validation(client):
    assert client.get("/api/bars?symbol=BTCUSDT&limit=5000").status_code == 422
    assert client.get("/api/bars?symbol=BTCUSDT&limit=0").status_code == 422


# ── (e) 5 s TTL cache ─────────────────────────────────────────────────────


def test_cache_windows_are_source_aware_after_500ms_poll_switch():
    """Every chart now polls at 500 ms (owner: "500ms bütün kapanış
    zamanları için geçerli olsun"). Binance answers from a 250 ms window so
    each poll sees a fresh bar; Yahoo keeps a 1 s window because its public
    endpoint rate-limits harder."""
    assert bars_mod.bars_cache_ttl_for("1s", "binance") == 0.25
    assert bars_mod.bars_cache_ttl_for("1D", "binance") == 0.25
    assert bars_mod.bars_cache_ttl_for("1s", "yahoo") == 1.0
    assert bars_mod.bars_cache_ttl_for("1D", "yahoo") == 1.0


def test_cache_serves_second_call_without_provider_hit(client, monkeypatch):
    calls = {"n": 0}

    async def fake_fetch(symbol: str, interval: str, limit: int):
        calls["n"] += 1
        return [_bar(1_700_000_000_000, 34_000.0)]

    monkeypatch.setattr(bars_mod, "fetch_binance_bars", fake_fetch)
    first = client.get("/api/bars?symbol=BTCUSDT&interval=1m&limit=50")
    second = client.get("/api/bars?symbol=BTCUSDT&interval=1m&limit=50")
    assert first.status_code == second.status_code == 200
    assert first.json()["bars"] == second.json()["bars"]
    assert calls["n"] == 1


# ── (f) provider exception → empty + reason ───────────────────────────────


def test_provider_exception_returns_empty_with_reason(client, monkeypatch):
    async def boom(symbol: str, interval: str, limit: int):
        raise RuntimeError("binance 503")

    monkeypatch.setattr(bars_mod, "fetch_binance_bars", boom)
    r = client.get("/api/bars?symbol=BTCUSDT&interval=1m&limit=20")
    assert r.status_code == 200
    body = r.json()
    assert body["bars"] == []
    assert body["source"] == "binance"
    assert "binance fetch failed" in body["reason"]
    assert "binance 503" in body["reason"]


def test_yahoo_provider_exception_returns_empty_with_reason(client, monkeypatch):
    async def boom(symbol: str, interval: str, yahoo_range: str):
        raise RuntimeError("yahoo down")

    monkeypatch.setattr(bars_mod, "fetch_yahoo_bars", boom)
    r = client.get("/api/bars?symbol=AAPL&interval=1m&limit=20")
    assert r.status_code == 200
    body = r.json()
    assert body["bars"] == []
    assert "yahoo fetch failed" in body["reason"]
    assert "yahoo down" in body["reason"]


# ── history paging (`before`) ─────────────────────────────────────────────


def test_before_pages_binance_history_with_end_time(client, monkeypatch):
    calls: list[tuple[Any, ...]] = []

    async def fake_fetch(symbol: str, interval: str, limit: int, end_time_ms: int | None = None):
        calls.append((symbol, interval, limit, end_time_ms))
        # Binance can still return the kline that opens AT the boundary.
        return [_bar(1_000, 10.0), _bar(2_000, 11.0), _bar(3_000, 12.0)]

    monkeypatch.setattr(bars_mod, "fetch_binance_bars", fake_fetch)
    r = client.get("/api/bars?symbol=BTCUSDT&interval=1m&limit=2&before=3000")
    assert r.status_code == 200
    body = r.json()
    assert calls == [("BTCUSDT", "1m", 2, 2_999)]
    assert [b["t"] for b in body["bars"]] == [1_000, 2_000]
    assert "reason" not in body


def test_before_filters_the_yahoo_range_and_keeps_the_latest_page(client, monkeypatch):
    async def fake_fetch(symbol: str, interval: str, yahoo_range: str):
        return [_bar(t, 100.0 + t) for t in (1_000, 2_000, 3_000, 4_000, 5_000)]

    monkeypatch.setattr(bars_mod, "fetch_yahoo_bars", fake_fetch)
    r = client.get("/api/bars?symbol=AAPL&interval=1d&limit=2&before=4000")
    assert [b["t"] for b in r.json()["bars"]] == [2_000, 3_000]


def test_before_past_the_first_bar_is_an_honest_empty(client, monkeypatch):
    async def fake_fetch(symbol: str, interval: str, yahoo_range: str):
        return [_bar(5_000, 100.0)]

    monkeypatch.setattr(bars_mod, "fetch_yahoo_bars", fake_fetch)
    body = client.get("/api/bars?symbol=AAPL&interval=1d&limit=50&before=5000").json()
    assert body["bars"] == []
    assert body["reason"] == "no earlier 1d bars from yahoo"


def test_paged_and_live_requests_do_not_share_a_cache_entry(client, monkeypatch):
    async def fake_fetch(symbol: str, interval: str, yahoo_range: str):
        return [_bar(1_000, 1.0), _bar(2_000, 2.0), _bar(3_000, 3.0)]

    monkeypatch.setattr(bars_mod, "fetch_yahoo_bars", fake_fetch)
    live = client.get("/api/bars?symbol=AAPL&interval=1d&limit=5").json()
    paged = client.get("/api/bars?symbol=AAPL&interval=1d&limit=5&before=3000").json()
    assert len(live["bars"]) == 3
    assert [b["t"] for b in paged["bars"]] == [1_000, 2_000]


# ── perpetual-only pairs ──────────────────────────────────────────────────


def test_binance_falls_back_to_futures_klines_when_spot_does_not_list_the_pair(monkeypatch):
    import asyncio

    urls: list[str] = []

    class _Resp:
        def __init__(self, status: int, payload: Any) -> None:
            self.status_code = status
            self._payload = payload

        def raise_for_status(self) -> None:
            if self.status_code >= 400:
                raise RuntimeError(f"HTTP {self.status_code}")

        def json(self) -> Any:
            return self._payload

    def fake_get(url: str, **_kwargs: Any) -> _Resp:
        urls.append(url)
        if url == bars_mod.BINANCE_KLINES_URL:
            return _Resp(400, {"code": -1121, "msg": "Invalid symbol."})
        return _Resp(200, [[1_000, "10", "12", "9", "11", "5"]])

    monkeypatch.setattr(bars_mod.requests, "get", fake_get)
    bars = asyncio.run(bars_mod.fetch_binance_bars("NVDAUSDT", "1d", 3))
    assert urls == [bars_mod.BINANCE_KLINES_URL, bars_mod.BINANCE_FUTURES_KLINES_URL]
    assert bars == [{"t": 1_000, "o": 10.0, "h": 12.0, "l": 9.0, "c": 11.0, "v": 5.0}]


def test_binance_symbol_unknown_to_spot_and_futures_still_raises(monkeypatch):
    import asyncio

    class _Resp:
        status_code = 400

        def raise_for_status(self) -> None:
            raise RuntimeError("HTTP 400")

    monkeypatch.setattr(bars_mod.requests, "get", lambda url, **_kw: _Resp())
    with pytest.raises(RuntimeError):
        asyncio.run(bars_mod.fetch_binance_bars("NOPEUSDT", "1d", 3))
