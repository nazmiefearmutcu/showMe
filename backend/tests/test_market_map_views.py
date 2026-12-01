"""Normalized MAP views: truthful weights, provenance, coverage and deadlines."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from showme.engine.core.base_function import FunctionDeps
from showme.engine.core.quote import Quote
from showme.engine.data_sources.crypto.coingecko_adapter import CoinGeckoAdapter
from showme.engine.functions.screen import market_map as mm
from showme.engine.functions.screen.wmap import MAPFunction


@pytest.fixture(autouse=True)
def _isolated_quotes():
    mm._QUOTE_CACHE.clear()
    yield
    mm._QUOTE_CACHE.clear()


def _coin(coin_id="bitcoin", symbol="btc", cap=1000, change=0):
    return {"id": coin_id, "symbol": symbol, "name": coin_id.title(),
            "current_price": 100, "market_cap": cap, "price_change_percentage_24h": change,
            "total_volume": 250, "last_updated": "2026-11-13T12:00:00Z"}


class _Batch:
    def __init__(self, payload):
        self.payload = payload
        self.calls = []

    async def fetch_refdata_batch(self, symbols, **kwargs):
        self.calls.append((symbols, kwargs))
        return self.payload


class _Coins:
    def __init__(self, rows):
        self.rows = rows

    async def markets(self, **kwargs):
        return self.rows


async def test_explicit_dispatch_and_legacy_model_contract(monkeypatch):
    calls = []

    async def dispatch(deps, etfs, **params):
        calls.append(params)
        return SimpleNamespace(data={"view": params["view"]})

    monkeypatch.setattr(mm, "execute_market_map", dispatch)
    fn = MAPFunction(FunctionDeps())
    result = await fn.execute(view="equities", market="DE")
    assert result.data == {"view": "equities"}
    legacy = await fn.execute(live=False)
    assert "view" not in legacy.data
    assert legacy.data["status"] == "model"
    assert len(calls) == 1


async def test_world_has_equal_country_proxies_and_crypto_peer():
    provider = _Batch({"EUSA": {"regularMarketPrice": 100, "regularMarketPreviousClose": 100,
                                 "marketCap": 999999, "currency": "USD", "regularMarketTime": 1794571200}})
    deps = FunctionDeps(yfinance=provider, coingecko=_Coins([_coin(cap=1000, change=0), _coin("ethereum", "eth", 3000, 4)]))
    result = await mm.execute_market_map(deps, {"US": "EUSA"}, view="world", live=True)
    data = result.data
    assert data["view"] == "world" and data["size_metric"] == "equal"
    assert data["change_pct_period"] == "mixed"
    assert {row["id"] for row in data["rows"]} == {"US", "CRYPTO"}
    country, crypto = data["rows"]
    assert country["change_pct"] == 0
    assert country["market_cap"] is None  # ETF AUM must not size a country
    assert country["change_pct_period"] == "1D"
    assert crypto["change_pct"] == pytest.approx(3)
    assert crypto["change_pct_period"] == "24h"
    assert crypto["drilldown"] == "CRYPTO"
    assert crypto["basket_coverage"] == {"listed": 2, "weighted": 2}
    assert "basket" in crypto["proxy"]
    assert crypto["as_of"] == "2026-11-13T12:00:00Z"


async def test_country_equities_preserve_reported_cap_currency_and_partial_roster(monkeypatch):
    monkeypatch.setattr(mm.icx, "_index_members", lambda code: [("SAP.DE", "SAP"), ("SIE.DE", "Siemens")])
    monkeypatch.setattr(mm, "_security_sectors", lambda: {"SAP.DE": "Information Technology"})
    provider = _Batch({"SAP.DE": {"regularMarketPrice": 100, "regularMarketChangePercent": 0,
                                  "marketCap": 200000, "currency": "EUR", "regularMarketVolume": 10,
                                  "regularMarketTime": 1794571200},
                       "SIE.DE": {"regularMarketPrice": 200, "regularMarketChangePercent": -2,
                                  "marketCap": 400000, "currency": "EUR"}})
    result = await mm.execute_market_map(FunctionDeps(yfinance=provider), {}, view="equities", market="DE", period="YTD")
    data = result.data
    assert data["index"] == "DAX"
    assert provider.calls[0][0] == ["SAP.DE", "SIE.DE"]
    assert data["size_metric"] == "market_cap" and data["status"] == "partial"
    assert data["coverage"] == {"listed": 2, "expected": 40, "quoted": 2, "capitalized": 2, "complete": False}
    assert data["rows"][0]["market_cap"] == 200000
    assert data["rows"][0]["market_cap_currency"] == "EUR"
    assert data["rows"][0]["sector"] == "Information Technology"
    assert data["rows"][1]["sector"] == "Other"
    assert data["rows"][0]["change_pct"] == 0
    assert data["rows"][0]["as_of"] is not None
    assert data["period"] == data["rows"][0]["change_pct_period"] == "1D"
    assert any("YTD" in warning for warning in result.warnings)
    assert any("partial" in warning for warning in result.warnings)


@pytest.mark.parametrize(("market", "index"), [("JP", None), ("DE", "SPX"), ("ZZ", None)])
async def test_country_without_matching_roster_never_substitutes_us(market, index):
    provider = _Batch({})
    result = await mm.execute_market_map(FunctionDeps(yfinance=provider), {}, view="equities", market=market, index=index)
    assert result.data["rows"] == []
    assert result.data["status"] == "provider_unavailable"
    assert market in result.data["reason"]
    assert result.data["coverage"]["complete"] is False
    assert provider.calls == []


async def test_invalid_numbers_stay_missing_and_snapshot_fallback_has_no_invented_cap(monkeypatch):
    monkeypatch.setattr(mm.icx, "_index_members", lambda code: [("AAPL", "Apple"), ("MSFT", "Microsoft")])
    monkeypatch.setattr(mm, "_security_sectors", lambda: {})

    async def snapshot(symbol):
        return {"last": 25, "previous_close": 25, "currency": "USD", "source": "public"} if symbol == "AAPL" else {"last": float("inf"), "change_pct": -100}

    monkeypatch.setattr(mm, "fetch_quote_snapshot", snapshot)
    result = await mm.execute_market_map(FunctionDeps(yfinance=_Batch({})), {}, view="equities", market="US")
    apple, missing = result.data["rows"]
    assert apple["last"] == 25 and apple["change_pct"] == 0
    assert apple["market_cap"] is None and apple["as_of"] is None
    assert result.data["size_metric"] == "equal"
    assert missing["last"] is missing["change_pct"] is missing["market_cap"] is None
    assert missing["quote_type"] == "unavailable"
    assert mm._normalize_quote({"last": -1, "marketCap": float("nan")})["market_cap"] is None


async def test_crypto_batch_uses_real_usd_cap_and_preserves_zero_return():
    result = await mm.execute_market_map(FunctionDeps(coingecko=_Coins([_coin()])), {}, view="crypto", period="MTD")
    row = result.data["rows"][0]
    assert row["id"] == "bitcoin" and row["symbol"] == "BTC"
    assert row["market_cap"] == 1000 and row["market_cap_currency"] == "USD"
    assert row["change_pct"] == 0 and row["change_pct_period"] == "24h"
    assert row["dollar_volume"] == 250 and row["volume"] is None
    assert result.data["size_metric"] == "market_cap"
    assert result.data["period"] == "24h"
    assert any("MTD" in warning for warning in result.warnings)


async def test_crypto_failure_falls_back_to_quote_volume_without_caps(monkeypatch):
    from showme.engine.functions.screen import _funcs

    async def fallback(**kwargs):
        return [{"symbol": "BTCUSDT", "name": "Bitcoin", "last": 100, "prev_close": 100,
                 "change_pct": 0, "volume": 20, "dollar_volume": 2000, "source": "binance",
                 "quote_time": "2026-11-13T12:00:00Z", "market_cap": 999999}]

    monkeypatch.setattr(_funcs, "_binance_top_crypto_rows", fallback)
    result = await mm.execute_market_map(FunctionDeps(coingecko=_Coins([])), {}, view="crypto")
    row = result.data["rows"][0]
    assert result.data["size_metric"] == "dollar_volume"
    assert row["market_cap"] is row["market_cap_currency"] is None
    assert row["dollar_volume"] == 2000 and row["dollar_volume_currency"] == "USDT"
    assert row["change_pct"] == 0 and row["as_of"] == "2026-11-13T12:00:00Z"
    peer = mm._crypto_peer([row], "dollar_volume", True)
    assert "Bitcoin" in peer["proxy"] and peer["change_pct"] == 0


async def test_crypto_total_outage_does_not_fabricate_rows(monkeypatch):
    from showme.engine.functions.screen import _funcs

    async def unavailable(**kwargs):
        return []

    monkeypatch.setattr(_funcs, "_binance_top_crypto_rows", unavailable)
    result = await mm.execute_market_map(FunctionDeps(coingecko=_Coins([])), {}, view="crypto")
    assert result.data["status"] == "provider_unavailable"
    assert result.data["rows"] == []
    assert result.data["coverage"]["quoted"] == 0
    assert result.data["reason"]


async def test_bounded_fanout_cancels_and_awaits_every_quote_task(monkeypatch):
    active = 0
    peak = 0
    finished = 0

    async def slow(symbol):
        nonlocal active, peak, finished
        active += 1
        peak = max(peak, active)
        try:
            await asyncio.sleep(30)
        finally:
            active -= 1
            finished += 1

    monkeypatch.setattr(mm, "fetch_quote_snapshot", slow)
    start = asyncio.get_running_loop().time()
    quotes = await mm._collect_quotes([f"TEST{i}" for i in range(30)], None, 0.1, 2)
    assert asyncio.get_running_loop().time() - start < 0.5
    assert not quotes and active == 0 and peak <= 8 and finished > 0


async def test_slow_batch_is_bounded_and_canceled_before_snapshot_fallback(monkeypatch):
    batch_finished = False

    class SlowBatch:
        async def fetch_refdata_batch(self, symbols, **kwargs):
            nonlocal batch_finished
            try:
                await asyncio.sleep(30)
            finally:
                batch_finished = True

    async def snapshot(symbol):
        assert batch_finished
        return {"last": 10, "previous_close": 10}

    monkeypatch.setattr(mm, "fetch_quote_snapshot", snapshot)
    start = asyncio.get_running_loop().time()
    quotes = await mm._collect_quotes(["TEST"], SlowBatch(), 0.1, 5)
    assert asyncio.get_running_loop().time() - start < 0.5
    assert batch_finished and quotes["TEST"]["change_pct"] == 0


async def test_quote_batch_cached_without_repeated_calls():
    provider = _Batch({"AAPL": {"regularMarketPrice": 100, "marketCap": 200, "currency": "USD"}})
    first = await mm._collect_quotes(["AAPL"], provider, 1, 0.5)
    second = await mm._collect_quotes(["AAPL"], provider, 1, 0.5)
    assert first == second
    assert len(provider.calls) == 1


async def test_indices_and_sectors_dispatch_keep_identity_and_period(monkeypatch):
    provider = _Batch({"^GDAXI": {"regularMarketPrice": 20000, "regularMarketChangePercent": 0,
                                    "marketCap": 12345, "currency": "EUR"}})
    indices = await mm.execute_market_map(FunctionDeps(yfinance=provider), {}, view="indices", market="DE")
    assert [row["symbol"] for row in indices.data["rows"]] == ["^GDAXI"]
    assert indices.data["rows"][0]["market_cap"] is None
    sectors = await mm.execute_market_map(FunctionDeps(), {}, view="sectors", market="US", live=False, period="YTD")
    assert len(sectors.data["rows"]) == 11
    assert sectors.data["period"] == "YTD" and sectors.data["status"] == "model"
    assert all(row["last"] is None and row["change_pct"] is None for row in sectors.data["rows"])


async def test_coingecko_one_public_batch_is_cached_and_singleflight(monkeypatch):
    calls = []

    class Client:
        async def get(self, path, **kwargs):
            calls.append((path, kwargs))
            await asyncio.sleep(0)
            return SimpleNamespace(raise_for_status=lambda: None, json=lambda: [_coin()])

    adapter = CoinGeckoAdapter()

    async def client():
        return Client()

    monkeypatch.setattr(adapter, "_client_", client)
    one, two = await asyncio.gather(adapter.markets(), adapter.markets())
    assert one == two and len(calls) == 1
    assert calls[0][0] == "/coins/markets"
    assert calls[0][1]["params"]["vs_currency"] == "usd"
    assert calls[0][1]["params"]["per_page"] == 100
    one[0]["current_price"] = -1
    assert (await adapter.markets())[0]["current_price"] == 100


async def test_crypto_outer_deadline_retains_adapter_timeout_failure_cache(monkeypatch):
    """Exercise the screen's enclosing wait, not only adapter.markets()."""
    from showme.engine.functions.screen import _funcs

    calls = 0
    canceled = 0

    class HungClient:
        async def get(self, path, **kwargs):
            nonlocal calls, canceled
            calls += 1
            try:
                await asyncio.sleep(30)
            finally:
                canceled += 1

    async def unavailable(**kwargs):
        return []

    adapter = CoinGeckoAdapter()

    async def client():
        return HungClient()

    monkeypatch.setattr(adapter, "_client_", client)
    monkeypatch.setattr(_funcs, "_binance_top_crypto_rows", unavailable)
    start = asyncio.get_running_loop().time()
    first = await mm._crypto(FunctionDeps(coingecko=adapter), 0.1, True)
    second = await mm._crypto(FunctionDeps(coingecko=adapter), 0.1, True)
    assert first[0] == second[0] == []
    assert adapter._markets_cache is not None and adapter._markets_cache[1] == []
    assert calls == canceled == 1
    assert asyncio.get_running_loop().time() - start < 0.3


async def test_crypto_canceled_lock_waiter_does_not_poison_active_provider_refresh(monkeypatch):
    from showme.engine.functions.screen import _funcs

    entered = asyncio.Event()
    release = asyncio.Event()
    calls = 0

    class Client:
        async def get(self, path, **kwargs):
            nonlocal calls
            calls += 1
            entered.set()
            await release.wait()
            return SimpleNamespace(raise_for_status=lambda: None, json=lambda: [_coin()])

    async def unavailable(**kwargs):
        return []

    adapter = CoinGeckoAdapter()

    async def client():
        return Client()

    monkeypatch.setattr(adapter, "_client_", client)
    monkeypatch.setattr(_funcs, "_binance_top_crypto_rows", unavailable)
    active = asyncio.create_task(adapter.markets(timeout=1))
    try:
        await entered.wait()
        rows, _, _ = await mm._crypto(FunctionDeps(coingecko=adapter), 0.1, True)
        assert rows == []
        assert adapter._markets_cache is None and not active.done()
    finally:
        release.set()
        await active
    rows, metric, _ = await mm._crypto(FunctionDeps(coingecko=adapter), 0.1, True)
    assert len(rows) == 1 and metric == "market_cap" and calls == 1


@pytest.mark.parametrize("timestamp_source", ["upstream_market_time", "fetch_time", None])
async def test_sector_normalization_retains_only_observation_time_and_original_source(timestamp_source):
    from showme.engine.functions.screen.sect import SECTFunction

    observed = datetime(2026, 11, 13, 12, 15, tzinfo=timezone.utc)

    class Provider:
        async def fetch(self, request):
            return Quote(symbol=request.instrument.symbol, last=100, close_prev=100,
                         timestamp=observed, timestamp_source=timestamp_source, source="stooq_quote")

    deps = FunctionDeps(yfinance=Provider())
    legacy = await SECTFunction(deps).execute(live=True, period="1D")
    normalized = await mm.execute_market_map(deps, {}, view="sectors", live=True, period="1D")
    expected = observed.isoformat() if timestamp_source == "upstream_market_time" else None
    for rows in [legacy.data["rows"], normalized.data["rows"]]:
        assert len(rows) == 11
        assert all(row["as_of"] == expected for row in rows)
        assert all(row["source"] == "stooq_quote" for row in rows)
        assert all(row["change_pct"] == 0 for row in rows)


def test_partial_snapshot_declares_reference_mode_and_aggregate_upstream_time():
    rows = [
        mm._row("OLD", "Older observation", "US", last=10, source="yfinance",
                as_of="2026-11-13T11:30:00Z"),
        mm._row("NEW", "Newest observation", "US", last=20, source="yfinance",
                as_of="2026-11-13T15:00:00+03:00"),
        mm._row("INVALID", "Invalid time", "US", last=30, source="yfinance", as_of="not-a-date"),
        mm._row("NAIVE", "Unclassified timezone", "US", last=40, source="yfinance",
                as_of="2026-11-13T23:00:00"),
        mm._row("MISSING", "Unavailable observation", "US", as_of="2099-01-01T00:00:00Z"),
    ]
    result = mm._payload("equities", "US", "1D", rows, [], live=True, expected=503, complete=False)
    assert result.data["status"] == "partial" and result.metadata["degraded"] is True
    assert result.data["data_mode"] == result.metadata["data_mode"] == "delayed_reference"
    assert result.data["as_of"] == result.metadata["as_of"] == "2026-11-13T12:00:00+00:00"
    assert result.metadata["observation_range"] == {
        "oldest": "2026-11-13T11:30:00+00:00", "newest": "2026-11-13T12:00:00+00:00", "observed_rows": 2,
    }
    assert result.data["coverage"]["quoted"] == 4
    assert result.warnings and result.metadata["provider_errors"]


@pytest.mark.parametrize(("live", "mode"), [(False, "modeled"), (True, "provider_unavailable")])
def test_unquoted_result_mode_has_no_fabricated_top_observation_time(live, mode):
    result = mm._payload("world", "WORLD", "1D", [mm._row("US", "United States", "US")], [], live=live)
    assert result.data["data_mode"] == result.metadata["data_mode"] == mode
    assert result.data["as_of"] is None and result.metadata["observation_range"] is None


@pytest.mark.parametrize("quote_currency", ["GBp", "GBX"])
def test_london_market_cap_uses_major_currency_while_price_and_turnover_keep_pence(quote_currency):
    quote = mm._normalize_quote({"regularMarketPrice": 3719.5, "regularMarketVolume": 100,
                                 "marketCap": 210349391872, "currency": quote_currency})
    assert quote["market_cap"] == 210349391872 and quote["market_cap_currency"] == "GBP"
    assert quote["last"] == 3719.5 and quote["currency"] == quote_currency
    assert quote["dollar_volume"] == 371950 and quote["dollar_volume_currency"] == quote_currency


def test_explicit_market_cap_currency_overrides_quote_unit_inference():
    quote = mm._normalize_quote({"regularMarketPrice": 3719.5, "marketCap": 210349391872,
                                 "currency": "GBp", "marketCapCurrency": "USD"})
    assert quote["market_cap_currency"] == "USD"
    assert quote["currency"] == "GBp"
