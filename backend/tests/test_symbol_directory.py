"""Listed-company directory: name search, name → ticker, unknown-symbol advice.

The directory is fed a small fixed payload here (the SEC layout); no test
touches the network.
"""
from __future__ import annotations

import json
import os
import time
from typing import Any

import pytest
from fastapi.testclient import TestClient
from showme import symbol_directory as sd
from showme.server import build_app
from showme.symbol_directory import SymbolDirectory, core_name

PAYLOAD: dict[str, Any] = {
    "fields": ["cik", "name", "ticker", "exchange"],
    "data": [
        [320193, "Apple Inc.", "AAPL", "Nasdaq"],
        [1045810, "NVIDIA CORP", "NVDA", "Nasdaq"],
        [789019, "MICROSOFT CORP", "MSFT", "Nasdaq"],
        [1018724, "AMAZON COM INC", "AMZN", "Nasdaq"],
        [1652044, "Alphabet Inc.", "GOOGL", "Nasdaq"],
        [1326801, "Meta Platforms, Inc.", "META", "Nasdaq"],
        [1067983, "BERKSHIRE HATHAWAY INC", "BRK-B", "NYSE"],
        [1318605, "Tesla, Inc.", "TSLA", "Nasdaq"],
        [1099219, "METLIFE INC", "MET", "NYSE"],
        [310158, "Merck & Co., Inc.", "MRK", "NYSE"],
        [6951, "APPLIED MATERIALS INC /DE", "AMAT", "Nasdaq"],
        [1751008, "AppLovin Corp", "APP", "Nasdaq"],
        [723125, "MICRON TECHNOLOGY INC", "MU", "Nasdaq"],
    ],
}


@pytest.fixture
def directory(monkeypatch, tmp_path) -> SymbolDirectory:
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    d = SymbolDirectory()
    monkeypatch.setattr(d, "_fetch", lambda: sd._parse_payload(PAYLOAD))
    assert d.ensure_loaded() is True
    return d


def test_core_name_drops_legal_noise():
    assert core_name("Apple Inc.") == "apple"
    assert core_name("AMAZON COM INC") == "amazon"
    assert core_name("Meta Platforms, Inc.") == "meta platforms"
    assert core_name("APPLIED MATERIALS INC /DE") == "applied materials"
    assert core_name("Merck & Co., Inc.") == "merck"


def test_lookup_treats_dot_and_dash_share_classes_alike(directory):
    assert directory.lookup("aapl").name == "Apple Inc."
    assert directory.lookup("BRK.B").ticker == "BRK-B"
    assert directory.lookup("BRK-B").ticker == "BRK-B"
    assert directory.lookup("NOPE") is None
    assert directory.lookup("") is None


@pytest.mark.parametrize(
    "text, ticker",
    [
        ("apple", "AAPL"),
        ("Apple Inc", "AAPL"),
        ("MICROSOFT", "MSFT"),
        ("amazon", "AMZN"),
        ("tesla", "TSLA"),
        ("google", "GOOGL"),
        ("facebook", "META"),
        ("berkshire hathaway", "BRK-B"),
    ],
)
def test_a_company_name_resolves_to_its_ticker(directory, text, ticker):
    assert directory.resolve_name(text).ticker == ticker


@pytest.mark.parametrize("text", ["app", "micro", "appl", "inc", "", "zzzz corp"])
def test_a_partial_or_empty_name_is_not_an_answer(directory, text):
    assert directory.resolve_name(text) is None


def test_search_leads_with_tickers_for_short_text_and_names_for_longer(directory):
    tickers = lambda q, n=8: [e.ticker for e in directory.search(q, n)]  # noqa: E731
    assert tickers("me")[:2] == ["META", "MET"]  # ticker prefix, SEC order
    assert tickers("app")[0] == "APP"  # the exact ticker beats name matches
    assert tickers("app")[1:3] == ["AAPL", "AMAT"]  # Apple, Applied Materials
    assert tickers("micro") == ["MSFT", "MU"]
    assert tickers("materials") == ["AMAT"]  # a later word of the name
    assert tickers("google") == ["GOOGL"]
    assert tickers("zzz") == []
    assert len(directory.search("a", 2)) == 2


def test_cache_is_written_and_reused_without_a_fetch(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))

    class _Resp:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> Any:
            return PAYLOAD

    calls: list[str] = []

    def fake_get(url: str, **kwargs: Any) -> _Resp:
        calls.append(kwargs["headers"]["User-Agent"])
        return _Resp()

    monkeypatch.setattr(sd.requests, "get", fake_get)
    first = SymbolDirectory()
    assert first.ensure_loaded() is True and first.status == "ok"
    assert calls == [sd.DEFAULT_USER_AGENT]  # generic client id, no contact details
    assert (tmp_path / "cache" / sd.CACHE_FILE).exists()

    second = SymbolDirectory()
    assert second.ensure_loaded() is True
    assert len(calls) == 1  # served from the disk cache
    assert second.lookup("AAPL") is not None


def test_stale_cache_is_used_when_the_network_is_down(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    cache = tmp_path / "cache" / sd.CACHE_FILE
    cache.parent.mkdir(parents=True)
    cache.write_text(json.dumps(PAYLOAD), encoding="utf-8")
    old = time.time() - sd.CACHE_TTL_SECONDS - 60
    os.utime(cache, (old, old))

    def boom(*_a: Any, **_k: Any) -> Any:
        raise OSError("offline")

    monkeypatch.setattr(sd.requests, "get", boom)
    d = SymbolDirectory()
    assert d.ensure_loaded() is True
    assert d.status == "stale"
    assert d.lookup("NVDA").name == "NVIDIA CORP"


def test_no_cache_and_no_network_reports_unavailable(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    hits: list[int] = []

    def boom(*_a: Any, **_k: Any) -> Any:
        hits.append(1)
        raise OSError("offline")

    monkeypatch.setattr(sd.requests, "get", boom)
    d = SymbolDirectory()
    assert d.ensure_loaded() is False
    assert d.status == "unavailable"
    assert d.search("apple") == []
    assert d.ensure_loaded() is False
    assert len(hits) == 1  # the failed fetch is not retried on every keystroke


# ── routes ────────────────────────────────────────────────────────────────


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_CRYPTO_ALIAS_NETWORK", "0")
    fresh = SymbolDirectory()
    monkeypatch.setattr(fresh, "_fetch", lambda: sd._parse_payload(PAYLOAD))
    monkeypatch.setattr(sd, "_DIRECTORY", fresh)
    return TestClient(build_app(engine_root=None))


def _resolve(client: TestClient, text: str) -> dict[str, Any]:
    return client.get("/api/symbol/resolve", params={"symbol": text}).json()


def test_resolve_turns_a_company_name_into_its_ticker(client):
    body = _resolve(client, "apple")
    assert body["symbol"] == "AAPL"
    assert body["known"] is True
    assert body["name"] == "Apple Inc."
    assert body["changed"] is True
    assert _resolve(client, "microsoft")["symbol"] == "MSFT"


def test_resolve_confirms_a_listed_ticker_in_any_case(client):
    for text in ("meta", "META"):
        body = _resolve(client, text)
        assert (body["symbol"], body["known"], body["name"]) == (
            "META",
            True,
            "Meta Platforms, Inc.",
        )


def test_resolve_flags_an_unlisted_plain_ticker_and_offers_matches(client):
    body = _resolve(client, "appl")  # a typo for AAPL / Apple
    assert body["symbol"] == "APPL"
    assert body["known"] is False
    assert [s["symbol"] for s in body["suggestions"]][:1] == ["AAPL"]


@pytest.mark.parametrize("text", ["THYAO.IS", "VOD.L", "GC=F", "^GSPC", "EURUSD", "BTCUSDT", "btc", "US10Y"])
def test_resolve_never_calls_symbols_outside_the_directory_unknown(client, text):
    assert _resolve(client, text)["known"] is None


def test_resolve_does_not_guess_when_the_directory_is_unavailable(monkeypatch, client):
    empty = SymbolDirectory()
    monkeypatch.setattr(empty, "ensure_loaded", lambda **_k: False)
    monkeypatch.setattr(sd, "_DIRECTORY", empty)
    body = _resolve(client, "zzzz")
    assert body["known"] is None
    assert body["directory"] == "unavailable"


def test_search_route_mixes_companies_and_known_coins(client):
    body = client.get("/api/symbol/search", params={"q": "apple"}).json()
    assert body["directory"] == "ok"
    assert body["results"][0] == {
        "symbol": "AAPL",
        "name": "Apple Inc.",
        "exchange": "Nasdaq",
        "asset_class": "EQUITY",
    }
    coins = client.get("/api/symbol/search", params={"q": "bitcoin"}).json()["results"]
    assert coins[0]["symbol"] == "BTCUSDT" and coins[0]["asset_class"] == "CRYPTO"
    assert client.get("/api/symbol/search", params={"q": ""}).json()["results"] == []
    assert len(client.get("/api/symbol/search", params={"q": "m", "limit": 3}).json()["results"]) == 3


def test_search_keeps_a_slot_for_a_partial_coin_match(client):
    # "m" fills the page with companies; the coin whose name starts with it
    # must still be offered.
    results = client.get("/api/symbol/search", params={"q": "mon", "limit": 2}).json()["results"]
    assert any(r["asset_class"] == "CRYPTO" and r["name"] == "Monero" for r in results)
    body = client.get("/api/symbol/search", params={"q": "m", "limit": 4}).json()["results"]
    assert len(body) == 4
    assert sum(r["asset_class"] == "CRYPTO" for r in body) == 2
    assert [r["symbol"] for r in body[:2]] == ["MSFT", "META"]
