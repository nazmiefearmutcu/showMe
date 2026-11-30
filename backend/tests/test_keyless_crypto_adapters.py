"""Keyless Coinbase and Kraken ticker adapters and the CSV/URL feed adapter (network mocked).

Each test pins one honesty rule: a missing field is None, a provider error is a status
or an exception (never a guessed price), and a connector is listed with its free probe.
"""

from __future__ import annotations

import asyncio

import httpx
import pytest

from showme.engine.core.base_data_source import DataKind, DataRequest, DataSourceError
from showme.engine.data_sources import connector_catalog as cc
from showme.engine.data_sources import connector_state as cs
from showme.engine.data_sources.crypto import coinbase_adapter as cb
from showme.engine.data_sources.crypto import kraken_adapter as kr
from showme.engine.data_sources.feeds import csv_feed_adapter as feed


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    cs.reset()
    yield
    cs.reset()


def _run(coro):
    return asyncio.run(coro)


def _client(handler):
    return httpx.AsyncClient(transport=httpx.MockTransport(handler), base_url="https://example.test")


# ------------------------------------------------------------------ coinbase


def test_coinbase_ticker_maps_fields_and_keeps_missing_ones_null():
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/products/BTC-USD/ticker"
        return httpx.Response(200, json={"price": "64000.5", "bid": "64000.0", "time": "2026-11-30T10:00:00.000000Z", "volume": "1234.5"})

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler), base_url=cb.BASE_URL)
    out = _run(cb.CoinbaseAdapter().ticker("btc-usd", client=client))
    assert out["source"] == "coinbase"
    assert out["product_id"] == "BTC-USD"
    assert out["price"] == 64000.5
    assert out["bid"] == 64000.0
    assert out["ask"] is None
    assert out["volume_24h"] == 1234.5
    assert out["last_trade_at"].startswith("2026-11-30T10:00:00")
    assert out["data_mode"] == "live"


def test_coinbase_rejects_a_malformed_product_id_before_any_request():
    called: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:  # pragma: no cover - must not run
        called.append(str(request.url))
        return httpx.Response(200, json={})

    with pytest.raises(DataSourceError):
        _run(cb.CoinbaseAdapter().ticker("../etc", client=_client(handler)))
    assert called == []


def test_coinbase_provider_error_raises_instead_of_returning_a_price():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(404, json={"message": "NotFound"})

    with pytest.raises(DataSourceError, match="404"):
        _run(cb.CoinbaseAdapter().ticker("BTC-USD", client=_client(handler)))


def test_coinbase_non_json_body_is_an_error():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text="<html>maintenance</html>")

    with pytest.raises(DataSourceError, match="not JSON"):
        _run(cb.CoinbaseAdapter().ticker("BTC-USD", client=_client(handler)))


def test_coinbase_fetch_passes_the_first_symbol_and_declares_quote_kind(monkeypatch):
    adapter = cb.CoinbaseAdapter()
    assert DataKind.QUOTE in adapter.supported_kinds
    assert adapter.requires_api_key is False
    asked: list[str] = []

    async def fake_ticker(self, product_id, *, client=None):
        asked.append(product_id)
        return {"product_id": product_id, "price": 2.5}

    monkeypatch.setattr(cb.CoinbaseAdapter, "ticker", fake_ticker)
    out = _run(adapter.fetch(DataRequest(kind=DataKind.QUOTE, symbols=["ETH-USD"])))
    assert asked == ["ETH-USD"]
    assert out["price"] == 2.5


# ------------------------------------------------------------------ kraken


KRAKEN_OK = {
    "error": [],
    "result": {
        "XXBTZUSD": {
            "a": ["64010.0", "1", "1.000"],
            "b": ["64000.0", "2", "2.000"],
            "c": ["64005.0", "0.01"],
            "v": ["100.5", "2500.25"],
        }
    },
}


def test_kraken_ticker_reads_the_single_pair_and_maps_price_arrays():
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        return httpx.Response(200, json=KRAKEN_OK)

    out = _run(kr.KrakenAdapter().ticker("xbtusd", client=_client(handler)))
    assert "pair=XBTUSD" in seen[0]
    assert out["pair"] == "XBTUSD"
    assert out["provider_pair"] == "XXBTZUSD"
    assert out["price"] == 64005.0
    assert out["bid"] == 64000.0
    assert out["ask"] == 64010.0
    assert out["volume_24h"] == 2500.25
    assert out["data_mode"] == "live"


def test_kraken_error_list_is_a_failure_not_data():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"error": ["EQuery:Unknown asset pair"], "result": {}})

    with pytest.raises(DataSourceError, match="Unknown asset pair"):
        _run(kr.KrakenAdapter().ticker("XBTXXX", client=_client(handler)))


def test_kraken_missing_price_array_is_a_gap_not_zero():
    payload = {"error": [], "result": {"XXBTZUSD": {"a": [], "b": ["1.0"], "c": None, "v": ["5"]}}}

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=payload)

    out = _run(kr.KrakenAdapter().ticker("XBTUSD", client=_client(handler)))
    assert out["price"] is None
    assert out["ask"] is None
    assert out["bid"] == 1.0
    assert out["volume_24h"] is None


def test_kraken_rejects_a_pair_with_separators():
    with pytest.raises(DataSourceError):
        _run(kr.KrakenAdapter().ticker("XBT/USD", client=_client(lambda r: httpx.Response(200, json={}))))


# ------------------------------------------------------------------ catalogue


def test_coinbase_and_kraken_are_listed_as_keyless_with_a_free_ping():
    rows = {r["name"]: r for r in cc._connector_rows()[0]}
    for name in ("coinbase", "kraken"):
        assert name in rows
        assert rows[name]["key_required"] is False
        assert rows[name]["probe"] is True
        assert cc.PROBES[name]["ping"].startswith("https://")
        assert rows[name]["category"] == "crypto"


def test_csv_feed_is_listed_under_feeds_without_a_probe():
    rows = {r["name"]: r for r in cc._connector_rows()[0]}
    assert rows["csv_feed"]["source_group"] == "feeds" and rows["csv_feed"]["category"] == "news"
    assert rows["csv_feed"]["key_required"] is False
    assert rows["csv_feed"]["probe"] is False


def test_feed_parser_leaves_empty_rows_as_none_and_flags_empty_documents():
    out = feed.parse_feed_text("", source="x", kind="file", data_mode="reference")
    assert out["status"] == "input_error"
    empty = feed.parse_feed_text("[]", source="x", kind="file", data_mode="reference")
    assert empty["status"] == "empty"
    assert empty["rows"] == []
    ok = feed.parse_feed_text('[{"a": 1}, {"a": null}]', source="x", kind="url", data_mode="live")
    assert ok["status"] == "ok" and ok["row_count"] == 2 and ok["rows"][1]["a"] is None
