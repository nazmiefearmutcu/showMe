"""Asset-class scoped type-ahead: /api/symbol/search?asset_class=...

The free directory lists companies (EQUITY) and the static coin table
(CRYPTO). FX, ETF and index searches must answer honestly with an empty
"not_listed" scope rather than returning guessed matches.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from showme import symbol_directory as sd
from showme.server import build_app
from showme.symbol_directory import SymbolDirectory
from test_symbol_directory import PAYLOAD


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_CRYPTO_ALIAS_NETWORK", "0")
    fresh = SymbolDirectory()
    monkeypatch.setattr(fresh, "_fetch", lambda: sd._parse_payload(PAYLOAD))
    monkeypatch.setattr(sd, "_DIRECTORY", fresh)
    return TestClient(build_app(engine_root=None))


def _search(client: TestClient, **params):
    return client.get("/api/symbol/search", params=params).json()


def test_equity_filter_returns_only_companies(client):
    body = _search(client, q="apple", asset_class="EQUITY")
    assert body["scope"] == "listed"
    assert body["results"] and all(r["asset_class"] == "EQUITY" for r in body["results"])


def test_crypto_filter_returns_only_coins(client):
    body = _search(client, q="bit", asset_class="CRYPTO")
    assert body["results"] and all(r["asset_class"] == "CRYPTO" for r in body["results"])


def test_crypto_filter_is_case_insensitive(client):
    assert _search(client, q="bitcoin", asset_class="crypto")["results"][0]["symbol"] == "BTCUSDT"


@pytest.mark.parametrize("asset_class", ["FX", "ETF", "INDEX"])
def test_unlisted_asset_classes_answer_not_listed(client, asset_class):
    body = _search(client, q="eur", asset_class=asset_class)
    assert body["results"] == []
    assert body["scope"] == "not_listed"
    assert body["asset_class"] == asset_class


def test_unfiltered_search_keeps_mixed_scope(client):
    body = _search(client, q="apple")
    assert body["scope"] == "listed"
    assert body["asset_class"] is None
