"""MAP chart drilldowns retain exact provider identity and genuine observations."""

from __future__ import annotations

import asyncio
import time
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from showme.engine.core.base_function import FunctionDeps
from showme.engine.data_sources.crypto.coingecko_adapter import CoinGeckoAdapter
from showme.engine.functions.screen import market_map as mm
from showme.engine.functions.screen.market_map_history import normalize_prices
from showme.engine.functions.screen.wmap import MAPFunction


_T = 1794571200000


class _History:
    def __init__(self, prices):
        self.prices = prices
        self.calls = []

    async def price_history_by_id(self, coin_id, **kwargs):
        self.calls.append((coin_id, kwargs))
        return self.prices


async def test_map_history_dispatch_preserves_exact_id_seconds_and_provenance(monkeypatch):
    provider = _History([[_T + 2000, 1.03], [_T, 1.01], [_T + 1000, 1.02], [_T, 1.015]])

    def forbidden(*args, **kwargs):
        pytest.fail("An exact CoinGecko ID must never enter ticker/equity resolution")

    monkeypatch.setattr(CoinGeckoAdapter, "_to_id", forbidden)
    monkeypatch.setattr(mm, "_collect_quotes", forbidden)
    result = await MAPFunction(FunctionDeps(coingecko=provider)).execute(
        view="history", coin_id="figure-heloc", days=30, live=True)
    data = result.data
    assert data == {
        "status": "ok", "view": "history", "coin_id": "figure-heloc", "currency": "USD",
        "days": 30, "points": [{"time": _T // 1000, "value": 1.015},
                                {"time": _T // 1000 + 1, "value": 1.02},
                                {"time": _T // 1000 + 2, "value": 1.03}],
        "as_of": datetime.fromtimestamp(_T // 1000 + 2, timezone.utc).isoformat(),
        "data_mode": "delayed_reference", "rows": [], "period": "30D",
        "source": "coingecko", "source_url": "https://www.coingecko.com/en/coins/figure-heloc",
        "coverage_start": datetime.fromtimestamp(_T // 1000, timezone.utc).isoformat(),
    }
    assert result.sources == ["coingecko"]
    assert result.metadata["as_of"] == data["as_of"]
    assert result.metadata["data_mode"] == data["data_mode"]
    assert provider.calls[0][0] == "figure-heloc" and provider.calls[0][1]["days"] == 30


async def test_exact_id_endpoint_and_adapter_singleflight_cache_isolation(monkeypatch):
    calls = []

    class Client:
        async def get(self, path, **kwargs):
            calls.append((path, kwargs))
            await asyncio.sleep(0)
            return SimpleNamespace(raise_for_status=lambda: None,
                                   json=lambda: {"prices": [[_T, 1], [_T + 1000, 2]]})

    adapter = CoinGeckoAdapter()

    async def client():
        return Client()

    def forbidden(*args, **kwargs):
        pytest.fail("price_history_by_id must never call _to_id")

    monkeypatch.setattr(adapter, "_client_", client)
    monkeypatch.setattr(adapter, "_to_id", forbidden)
    one, two = await asyncio.gather(adapter.price_history_by_id("figure-heloc"),
                                    adapter.price_history_by_id("figure-heloc"))
    assert one == two and len(calls) == 1
    assert calls[0][0] == "/coins/figure-heloc/market_chart"
    assert calls[0][1]["params"] == {"vs_currency": "usd", "days": 30}
    one[0][1] = -1
    assert (await adapter.price_history_by_id("figure-heloc"))[0][1] == 1
    await adapter.price_history_by_id("figureheloc", days=30)
    await adapter.price_history_by_id("figure-heloc", days=7)
    assert len(calls) == 3
    assert set(adapter._history_cache) == {("figure-heloc", 30), ("figureheloc", 30), ("figure-heloc", 7)}


def test_normalization_rejects_malformed_nonfinite_nonpositive_and_deduplicates():
    prices = [[_T + 2000, 3], [_T, 1], [_T, 2], [_T + 1000, "1.5"],
              [_T, False], [True, 2], [None, 2], [0, 2], [-1, 2], [float("inf"), 2],
              [1e300, 2], [_T, 0], [_T, -2], [_T, float("nan")], [_T, "bad"],
              [_T], None, {"time": _T, "value": 2}]
    assert normalize_prices(prices) == [{"time": _T // 1000, "value": 2},
                                        {"time": _T // 1000 + 1, "value": 1.5},
                                        {"time": _T // 1000 + 2, "value": 3}]
    assert normalize_prices({"prices": prices}) == []


@pytest.mark.parametrize("prices", [None, {}, [], [[_T, 0]], [[_T, 1]],
                                     [[_T, 1], [_T, 2]], [[float("nan"), 1], [_T, -1]]])
async def test_empty_malformed_or_single_observation_history_is_unavailable(prices):
    result = await MAPFunction(FunctionDeps(coingecko=_History(prices))).execute(
        view="history", coin_id="figure-heloc", days="7")
    assert result.data["status"] == "provider_unavailable"
    assert result.data["coin_id"] == "figure-heloc" and result.data["days"] == 7
    assert len(result.data["points"]) < 2 and result.data["reason"]
    assert result.data["data_mode"] == result.metadata["data_mode"] == "provider_unavailable"
    assert result.data["rows"] == [] and result.data["period"] == "7D"


@pytest.mark.parametrize(("coin_id", "days"), [
    (None, 30), ("", 30), ("FIGR_HELOC", 30), ("../figure-heloc", 30),
    ("figure-heloc/ohlc", 30), ("figure-heloc?days=1", 30), ("figure-heloc%2f", 30),
    (" figure-heloc", 30), ("a" * 129, 30), ("figure-heloc", 2),
    ("figure-heloc", "MAX"), ("figure-heloc", True), ("figure-heloc", 30.5),
])
async def test_invalid_id_or_range_returns_input_error_without_provider_call(coin_id, days):
    provider = _History([[_T, 1], [_T + 1000, 2]])
    result = await MAPFunction(FunctionDeps(coingecko=provider)).execute(
        view="history", coin_id=coin_id, days=days)
    assert result.data["status"] == "input_error" and result.data["reason"]
    assert result.data["points"] == [] and result.data["as_of"] is None
    assert provider.calls == []


async def test_adapter_rejects_invalid_id_or_days_before_http():
    adapter = CoinGeckoAdapter()
    for coin_id, days in [("../figure-heloc", 30), ("figure-heloc", "5Y")]:
        with pytest.raises(ValueError):
            await adapter.price_history_by_id(coin_id, days)
    assert adapter._client is None


async def test_history_screen_timeout_bounds_hung_provider_and_drains_cancellation():
    canceled = []

    class Hung:
        async def price_history_by_id(self, coin_id, **kwargs):
            try:
                await asyncio.sleep(30)
            finally:
                canceled.append(coin_id)

    start = asyncio.get_running_loop().time()
    result = await MAPFunction(FunctionDeps(coingecko=Hung())).execute(
        view="history", coin_id="figure-heloc", days=30, screen_timeout=0.1)
    assert result.data["status"] == "provider_unavailable" and result.data["points"] == []
    assert canceled == ["figure-heloc"]
    assert asyncio.get_running_loop().time() - start < 0.5


async def test_adapter_timeout_has_negative_cache_and_bounded_waiters(monkeypatch):
    calls = []
    entered, release = asyncio.Event(), asyncio.Event()

    class Client:
        async def get(self, path, **kwargs):
            calls.append(path)
            entered.set()
            await release.wait()
            return SimpleNamespace(raise_for_status=lambda: None,
                                   json=lambda: {"prices": [[_T, 1], [_T + 1000, 2]]})

    adapter = CoinGeckoAdapter()

    async def client():
        return Client()

    monkeypatch.setattr(adapter, "_client_", client)
    active = asyncio.create_task(adapter.price_history_by_id("figure-heloc", timeout=1))
    await entered.wait()
    try:
        assert await adapter.price_history_by_id("figure-heloc", timeout=0.01) == []
        assert not adapter._history_cache and not active.done()
    finally:
        release.set()
        await active
    assert len(await adapter.price_history_by_id("figure-heloc")) == 2 and len(calls) == 1

    release.clear()
    assert await adapter.price_history_by_id("bitcoin", timeout=0.01) == []
    assert await adapter.price_history_by_id("bitcoin", timeout=0.01) == []
    assert len(calls) == 2
    assert not adapter._history_lock.locked()


async def test_adapter_cache_expires_and_is_bounded(monkeypatch):
    now = [100.0]
    calls = []

    class Client:
        async def get(self, path, **kwargs):
            calls.append(path)
            return SimpleNamespace(raise_for_status=lambda: None,
                                   json=lambda: {"prices": [[_T, 1], [_T + 1000, 2]]})

    adapter = CoinGeckoAdapter()

    async def client():
        return Client()

    monkeypatch.setattr(adapter, "_client_", client)
    monkeypatch.setattr("showme.engine.data_sources.crypto.coingecko_adapter.time.monotonic", lambda: now[0])
    await adapter.price_history_by_id("figure-heloc")
    now[0] += 61
    await adapter.price_history_by_id("figure-heloc")
    assert len(calls) == 2
    for number in range(65):
        await adapter.price_history_by_id(f"coin-{number}")
    assert len(adapter._history_cache) == 64 and ("figure-heloc", 30) not in adapter._history_cache


async def test_offline_history_does_not_fabricate_or_fetch_prices():
    provider = _History([[_T, 1], [_T + 1000, 2]])
    result = await MAPFunction(FunctionDeps(coingecko=provider)).execute(
        view="history", coin_id="figure-heloc", live=False)
    assert result.data["status"] == "provider_unavailable" and result.data["points"] == []
    assert provider.calls == []


async def test_public_instance_is_reused_when_configured_adapter_has_no_history(monkeypatch):
    provider = _History([[_T, 1], [_T + 1000, 2]])
    monkeypatch.setattr(mm, "_PUBLIC_COINGECKO", provider)
    for _ in range(2):
        result = await MAPFunction(FunctionDeps(coingecko=object())).execute(
            view="history", coin_id="figure-heloc")
        assert result.data["status"] == "ok"
    assert len(provider.calls) == 2


def test_history_manifest_exposes_exact_id_range_and_preserves_route_contract():
    from showme.manifest.seeds.map_seed import market_map

    manifest = market_map
    inputs = {spec.name: spec for spec in manifest.inputs}
    assert "history" in inputs["view"].options
    assert inputs["days"].options == ["1", "7", "30", "90", "365", "1825", "max"]
    assert {"coin_id", "screen_timeout"} <= inputs.keys()
    assert manifest.output_contract.must_have == ["rows", "period"]


@pytest.mark.parametrize(("days", "period"), [(1825, "5Y"), ("1825", "5Y"), ("max", "MAX")])
async def test_long_ranges_preserve_requested_range_and_actual_provider_provenance(days, period):
    class Provider(_History):
        async def price_history_details_by_id(self, coin_id, **kwargs):
            self.calls.append((coin_id, kwargs))
            return {"prices": self.prices, "source": "yahoo_chart",
                    "source_url": "https://finance.yahoo.com/quote/BTC-USD/history/",
                    "coverage_note": "Daily USD closes and latest reported quote."}

    first = 1410912000000  # Actual BTC Yahoo history begins 2014-09-17.
    provider = Provider([[first, 457.33], [_T, 67187]])
    result = await MAPFunction(FunctionDeps(coingecko=provider)).execute(
        view="history", coin_id="bitcoin", days=days)
    assert result.data["status"] == "ok" and result.data["period"] == period
    assert result.data["days"] == ("max" if days == "max" else 1825)
    assert result.data["coverage_start"] == "2014-09-17T00:00:00+00:00"
    assert result.data["points"][0] == {"time": first // 1000, "value": 457.33}
    assert result.data["source"] == "yahoo_chart" and result.sources == ["yahoo_chart"]
    assert result.data["coverage_note"]


async def test_public_long_native_history_is_real_multiyear_and_cached_by_exact_id_and_range(monkeypatch):
    adapter = CoinGeckoAdapter()
    adapter.api_key = ""
    calls = []

    async def yahoo(symbol, days, timeout):
        calls.append((symbol, days, timeout))
        return [[1410912000000, 457.33], [_T, 67187]]

    async def forbidden(*args, **kwargs):
        pytest.fail("A working exact native-coin USD history must not be replaced by truncated public data")

    monkeypatch.setattr(adapter, "_yahoo_usd_history", yahoo)
    monkeypatch.setattr(adapter, "price_history_by_id", forbidden)
    one, two = await asyncio.gather(adapter.price_history_details_by_id("bitcoin", "max"),
                                    adapter.price_history_details_by_id("bitcoin", "max"))
    assert one == two and len(calls) == 1
    assert calls[0][0:2] == ("BTC-USD", "max") and calls[0][2] <= 6
    assert one["prices"][0][0] < _T - 365 * 86400000
    assert one["source"] == "yahoo_chart"
    one["prices"][0][1] = -1
    assert (await adapter.price_history_details_by_id("bitcoin", "max"))["prices"][0][1] == 457.33
    await adapter.price_history_details_by_id("bitcoin", 1825)
    assert [call[1] for call in calls] == ["max", 1825]


@pytest.mark.parametrize("days", [1825, "max"])
async def test_failed_long_refresh_retains_last_good_source_and_retries_after_ten_seconds(monkeypatch, days):
    adapter = CoinGeckoAdapter()
    adapter.api_key = ""
    calls = []

    async def yahoo(symbol, days, timeout):
        calls.append((symbol, days))
        if len(calls) == 2:
            raise OSError("transient provider outage")
        return [[1410912000000, 457.33], [_T, 67187 + len(calls)]]

    async def forbidden(*args, **kwargs):
        pytest.fail("A failed multi-year refresh must never replace the displayed range with CG365")

    monkeypatch.setattr(adapter, "_yahoo_usd_history", yahoo)
    monkeypatch.setattr(adapter, "price_history_by_id", forbidden)
    first = await adapter.price_history_details_by_id("bitcoin", days)
    key = ("bitcoin", days)
    adapter._long_history_cache[key] = (time.monotonic() - 61, first)
    result = await MAPFunction(FunctionDeps(coingecko=adapter)).execute(
        view="history", coin_id="bitcoin", days=days)
    assert result.data["status"] == "provider_unavailable" and result.data["points"] == []
    assert result.data["source"] == "yahoo_chart" and result.sources == ["yahoo_chart"]
    assert "Keeping the last received range" in result.data["reason"]
    assert adapter._long_history_cache[key][1]["prices"] == first["prices"]
    negative = await adapter.price_history_details_by_id("bitcoin", days)
    assert negative["prices"] == [] and len(calls) == 2
    adapter._long_history_cache[key][1]["_refresh_failed_at"] -= 11
    recovered = await adapter.price_history_details_by_id("bitcoin", days)
    assert len(calls) == 3 and recovered["source"] == "yahoo_chart"
    assert recovered["prices"][-1][1] > first["prices"][-1][1]
    assert "_refresh_failed_at" not in adapter._long_history_cache[key][1]


async def test_first_long_load_can_fall_back_to_explicitly_limited_coingecko(monkeypatch):
    adapter = CoinGeckoAdapter()
    adapter.api_key = ""

    async def yahoo(*args, **kwargs):
        raise OSError("provider offline on first load")

    async def coingecko(coin_id, days, timeout):
        assert coin_id == "bitcoin" and days == 365
        return [[_T, 67187], [_T + 1000, 67188]]

    monkeypatch.setattr(adapter, "_yahoo_usd_history", yahoo)
    monkeypatch.setattr(adapter, "price_history_by_id", coingecko)
    result = await adapter.price_history_details_by_id("bitcoin", "max")
    assert result["source"] == "coingecko" and len(result["prices"]) == 2
    assert "Limited coverage" in result["coverage_note"]


@pytest.mark.parametrize("days", [1825, "max"])
async def test_unmapped_asset_long_range_retains_exact_id_and_reports_public_limit(monkeypatch, days):
    adapter = CoinGeckoAdapter()
    adapter.api_key = ""
    calls = []

    async def coingecko(coin_id, days, timeout):
        calls.append((coin_id, days))
        return [[_T, 1], [_T + 1000, 1.01]]

    async def forbidden(*args, **kwargs):
        pytest.fail("figure-heloc must never resolve to the FIGR equity or an invented Yahoo symbol")

    monkeypatch.setattr(adapter, "price_history_by_id", coingecko)
    monkeypatch.setattr(adapter, "_yahoo_usd_history", forbidden)
    result = await MAPFunction(FunctionDeps(coingecko=adapter)).execute(
        view="history", coin_id="figure-heloc", days=days)
    assert result.data["status"] == "ok"
    assert result.data["coin_id"] == "figure-heloc" and result.data["days"] == days
    assert calls == [("figure-heloc", 365)]
    assert "Limited coverage" in result.data["coverage_note"]
    assert "365 days" in result.data["coverage_note"]
    assert result.data["source"] == "coingecko"


@pytest.mark.parametrize("returned_symbol", ["BTC-USD", "FIGR"])
async def test_yahoo_daily_max_uses_full_period_and_checks_crypto_usd_identity(monkeypatch, returned_symbol):
    calls = []

    class Client:
        def __init__(self, **kwargs):
            assert "x-cg-pro-api-key" not in kwargs.get("headers", {})

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def get(self, url, **kwargs):
            calls.append((url, kwargs))
            return SimpleNamespace(raise_for_status=lambda: None, json=lambda: {"chart": {"result": [{
                "meta": {"symbol": returned_symbol, "currency": "USD", "instrumentType": "CRYPTOCURRENCY",
                         "regularMarketTime": _T // 1000 + 60, "regularMarketPrice": 67188},
                "timestamp": [1410912000, _T // 1000],
                "indicators": {"quote": [{"close": [457.33, 67187]}]},
            }]}})

    monkeypatch.setattr("showme.engine.data_sources.crypto.coingecko_adapter.httpx.AsyncClient", Client)
    monkeypatch.setattr("showme.engine.data_sources.crypto.coingecko_adapter.time.time", lambda: _T // 1000 + 120)
    rows = await CoinGeckoAdapter()._yahoo_usd_history("BTC-USD", "max", 2)
    assert calls[0][0].endswith("/BTC-USD")
    assert calls[0][1]["params"]["period1"] == 0
    assert calls[0][1]["params"]["interval"] == "1d"
    if returned_symbol == "BTC-USD":
        assert rows == [[1410912000000, 457.33], [_T, 67187], [_T + 60000, 67188]]
    else:
        assert rows == []
