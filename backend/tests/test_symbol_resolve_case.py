"""Symbol resolution must not depend on the letter case of the input.

Owner report 2026-11-13: typing ``meta`` in a symbol box opened ``METAUSDT``.
A ticker typed in lower case was treated as a coin *name* and probed on
Binance, which lists equity perpetuals (METAUSDT, NVDAUSDT, AAPLUSDT) — so
every lower-case equity ticker came back as a crypto pair while the same
ticker in upper case resolved correctly.
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from showme import crypto_aliases
from showme.crypto_aliases import resolve_crypto_symbol_alias
from showme.server import build_app


@pytest.fixture
def listed_everything(monkeypatch):
    """Binance 'lists' every base and CoinGecko knows no names.

    This is the hostile case: if a ticker reaches network discovery it WILL
    come back as ``<TICKER>USDT``. ``calls`` records what was probed.
    """
    calls: list[str] = []

    def fake_listing(base: str) -> str | None:
        calls.append(base)
        return f"{base}USDT"

    monkeypatch.setattr(crypto_aliases, "_binance_listed_pair_for_base", fake_listing)
    monkeypatch.setattr(crypto_aliases, "_coingecko_symbol_for_key", lambda key: None)
    monkeypatch.setattr(crypto_aliases, "_DYNAMIC_ALIAS_CACHE", {})
    monkeypatch.delenv("SHOWME_CRYPTO_ALIAS_NETWORK", raising=False)
    return calls


@pytest.mark.parametrize(
    "ticker",
    ["meta", "nvda", "aapl", "msft", "tsla", "googl", "amzn", "coin", "hood", "spx", "f", "t"],
)
def test_lowercase_equity_ticker_is_not_turned_into_a_crypto_pair(listed_everything, ticker):
    assert resolve_crypto_symbol_alias(ticker) == ticker.upper()
    assert listed_everything == []  # never probed on an exchange


@pytest.mark.parametrize("variant", ["meta", "META", "Meta", "mEtA", " meta "])
def test_every_case_variant_resolves_to_the_same_symbol(listed_everything, variant):
    assert resolve_crypto_symbol_alias(variant) == "META"


@pytest.mark.parametrize("raw, expected", [("brk.b", "BRK.B"), ("BRK.B", "BRK.B"), ("bf-b", "BF-B")])
def test_share_class_tickers_keep_their_suffix(listed_everything, raw, expected):
    assert resolve_crypto_symbol_alias(raw) == expected
    assert listed_everything == []


@pytest.mark.parametrize(
    "raw, expected",
    [
        ("btc", "BTCUSDT"),
        ("BTC", "BTCUSDT"),
        ("Bitcoin", "BTCUSDT"),
        ("eth", "ETHUSDT"),
        ("sol", "SOLUSDT"),
        ("pepe", "PEPEUSDT"),
        ("dogwifhat", "WIFUSDT"),
    ],
)
def test_known_coins_still_resolve_in_any_case(listed_everything, raw, expected):
    assert resolve_crypto_symbol_alias(raw) == expected


@pytest.mark.parametrize("pair", ["metausdt", "METAUSDT", "nvdausdt", "btcusdt", "ETHUSDC"])
def test_an_explicit_pair_is_honoured(listed_everything, pair):
    assert resolve_crypto_symbol_alias(pair) == pair.upper()


def test_a_coin_name_longer_than_a_ticker_still_uses_discovery(listed_everything):
    # not on the static table, and too long to be a ticker
    assert resolve_crypto_symbol_alias("hyperliquid") == "HYPERLIQUIDUSDT"
    assert listed_everything == ["HYPERLIQUID"]


def test_resolve_route_gives_the_same_answer_for_every_case(listed_everything, monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    client = TestClient(build_app(engine_root=None))
    answers = {
        variant: client.get("/api/symbol/resolve", params={"symbol": variant}).json()
        for variant in ("meta", "META", "Meta")
    }
    assert {a["symbol"] for a in answers.values()} == {"META"}
    assert {a["asset_class"] for a in answers.values()} == {"EQUITY"}
    assert answers["META"]["changed"] is False
