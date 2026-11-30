"""W6 finish pass: EVM holdings Blockscout leaves unpriced are priced from keyless CoinGecko.

All network traffic goes through an httpx.MockTransport; nothing reaches the network.
"""

from __future__ import annotations

import asyncio
from typing import Any

import httpx
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.data_sources.crypto import onchain_wallet as ow
from showme.engine.functions.misc import wlt as wlt_mod
from showme.providers import _http

ADDR = "0x1111111111111111111111111111111111111111"
TOKEN = "0x" + "ab" * 20
TOKEN_LC = TOKEN.lower()


def _native(rate: str | None = "2000") -> dict[str, Any]:
    return {"coin_balance": str(10**18), "exchange_rate": rate}


def _token(address: str, symbol: str, value: str, rate: str | None) -> dict[str, Any]:
    return {
        "token": {"address": address, "symbol": symbol, "name": symbol, "decimals": "18",
                  "exchange_rate": rate, "reputation": "ok"},
        "value": value,
    }


def _run_wallet(monkeypatch: pytest.MonkeyPatch, *, chain: str, native: dict[str, Any],
                tokens: list[dict[str, Any]], handler: Any) -> tuple[Any, list[str]]:
    """Run WLT holdings against faked Blockscout data and a MockTransport for CoinGecko."""
    seen: list[str] = []

    def wrapped(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        return handler(request)

    async def _addr(client: Any, c: str, address: str) -> dict[str, Any]:
        return native

    async def _tokens(client: Any, c: str, address: str) -> list[dict[str, Any]]:
        return tokens

    async def go() -> Any:
        client = httpx.AsyncClient(transport=httpx.MockTransport(wrapped))

        async def _get_client() -> httpx.AsyncClient:
            return client

        monkeypatch.setattr(_http, "get_client", _get_client)
        monkeypatch.setattr(ow, "evm_address", _addr)
        monkeypatch.setattr(ow, "evm_token_balances", _tokens)
        try:
            return await wlt_mod.WLTFunction(FunctionDeps()).execute(
                chain=chain, address=ADDR, section="holdings",
            )
        finally:
            await client.aclose()

    result = asyncio.run(go())
    return result, seen


def _rows_by_symbol(result: Any) -> dict[str, dict[str, Any]]:
    return {r["symbol"]: r for r in result.data["rows"]}


def test_wlt_is_registered_for_evmprice() -> None:
    assert FunctionRegistry.get("WLT") is not None


def test_unpriced_token_is_priced_from_keyless_coingecko(monkeypatch: pytest.MonkeyPatch) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if "simple/token_price/ethereum" in str(request.url):
            return httpx.Response(200, json={TOKEN_LC: {"usd": 0.5}})
        return httpx.Response(404)

    result, seen = _run_wallet(
        monkeypatch, chain="ethereum", native=_native("2000"),
        tokens=[_token(TOKEN, "TKN", str(10 * 10**18), None)], handler=handler,
    )
    tkn = _rows_by_symbol(result)["TKN"]
    assert tkn["priced"] is True
    assert tkn["price_usd"] == pytest.approx(0.5)
    assert tkn["usd_value"] == pytest.approx(5.0)
    assert tkn["price_source"] == "coingecko"
    assert result.data["unpriced_count"] == 0
    assert result.data["total_usd"] == pytest.approx(2005.0)
    assert "coingecko" in result.sources
    assert "blockscout" in result.sources
    assert any("contract_addresses" in u and TOKEN_LC in u for u in seen)


def test_blockscout_price_wins_and_coingecko_is_not_asked(monkeypatch: pytest.MonkeyPatch) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise AssertionError("CoinGecko must not be queried when every holding is priced")

    result, seen = _run_wallet(
        monkeypatch, chain="ethereum", native=_native("2000"),
        tokens=[_token(TOKEN, "TKN", str(3 * 10**18), "4")], handler=handler,
    )
    tkn = _rows_by_symbol(result)["TKN"]
    assert tkn["price_source"] == "blockscout"
    assert tkn["usd_value"] == pytest.approx(12.0)
    assert seen == []
    assert result.sources == ["blockscout"]


def test_base_chain_uses_coingecko_base_platform(monkeypatch: pytest.MonkeyPatch) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "simple/token_price/base" in url:
            return httpx.Response(200, json={TOKEN_LC: {"usd": 2.0}})
        return httpx.Response(404)

    result, seen = _run_wallet(
        monkeypatch, chain="base", native=_native("2000"),
        tokens=[_token(TOKEN, "TKN", str(10**18), None)], handler=handler,
    )
    assert _rows_by_symbol(result)["TKN"]["price_source"] == "coingecko"
    assert any("simple/token_price/base" in u for u in seen)


def test_unpriced_native_coin_uses_coingecko_ethereum_price(monkeypatch: pytest.MonkeyPatch) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "simple/price" in url and "ids=ethereum" in url:
            return httpx.Response(200, json={"ethereum": {"usd": 1800.0}})
        return httpx.Response(404)

    result, _ = _run_wallet(monkeypatch, chain="ethereum", native=_native(None), tokens=[], handler=handler)
    eth = _rows_by_symbol(result)["ETH"]
    assert eth["price_usd"] == pytest.approx(1800.0)
    assert eth["price_source"] == "coingecko"
    assert result.data["total_usd"] == pytest.approx(1800.0)


def test_coingecko_outage_leaves_token_unpriced_not_zero(monkeypatch: pytest.MonkeyPatch) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("offline")

    result, _ = _run_wallet(
        monkeypatch, chain="ethereum", native=_native("2000"),
        tokens=[_token(TOKEN, "TKN", str(10**18), None)], handler=handler,
    )
    assert result.data["status"] == "ok"
    tkn = _rows_by_symbol(result)["TKN"]
    assert tkn["priced"] is False
    assert tkn["usd_value"] is None
    assert tkn["share"] is None
    assert result.data["unpriced_count"] == 1
    assert result.sources == ["blockscout"]


def test_coingecko_unknown_contract_stays_unpriced(monkeypatch: pytest.MonkeyPatch) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={})

    result, _ = _run_wallet(
        monkeypatch, chain="ethereum", native=_native("2000"),
        tokens=[_token(TOKEN, "TKN", str(10**18), None)], handler=handler,
    )
    assert _rows_by_symbol(result)["TKN"]["priced"] is False


def test_fallback_helper_matches_checksum_case_and_skips_bad_contracts() -> None:
    checksum = "0x" + "Ab" * 20

    async def go() -> tuple[dict[str, float], float | None]:
        def handler(request: httpx.Request) -> httpx.Response:
            url = str(request.url)
            if "token_price" in url:
                assert "native" not in url
                return httpx.Response(200, json={checksum.lower(): {"usd": 3.0}})
            return httpx.Response(200, json={"ethereum": {"usd": 2500.0}})

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await ow.evm_prices_coingecko(client, "ethereum", [checksum, "native", "not-an-address", ""])

    prices, native = asyncio.run(go())
    assert prices == {checksum: 3.0}
    assert native == pytest.approx(2500.0)


def test_helper_tolerates_non_dict_payloads() -> None:
    async def go() -> tuple[dict[str, float], float | None]:
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, json=["unexpected"])

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await ow.evm_prices_coingecko(client, "base", [TOKEN])

    assert asyncio.run(go()) == ({}, None)


def test_method_text_names_the_coingecko_fallback() -> None:
    assert "CoinGecko" in wlt_mod._HOLDINGS_METHOD
