"""W6 review fixes for WLT holdings: a zero price is no price, and unknown decimals is a gap, not a drop.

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
OTHER_TOKEN = "0x" + "cd" * 20


def _native(rate: str | None = "2000") -> dict[str, Any]:
    return {"coin_balance": str(10**18), "exchange_rate": rate}


def _token(address: str, symbol: str, value: str, rate: str | None, decimals: str | None = "18") -> dict[str, Any]:
    return {
        "token": {"address": address, "symbol": symbol, "name": symbol, "decimals": decimals,
                  "exchange_rate": rate, "reputation": "ok"},
        "value": value,
    }


def _run_holdings(monkeypatch: pytest.MonkeyPatch, *, native: dict[str, Any],
                  tokens: list[dict[str, Any]], handler: Any) -> Any:
    async def _addr(client: Any, c: str, address: str) -> dict[str, Any]:
        return native

    async def _tokens(client: Any, c: str, address: str) -> list[dict[str, Any]]:
        return tokens

    async def go() -> Any:
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))

        async def _get_client() -> httpx.AsyncClient:
            return client

        monkeypatch.setattr(_http, "get_client", _get_client)
        monkeypatch.setattr(ow, "evm_address", _addr)
        monkeypatch.setattr(ow, "evm_token_balances", _tokens)
        try:
            return await wlt_mod.WLTFunction(FunctionDeps()).execute(
                chain="ethereum", address=ADDR, section="holdings",
            )
        finally:
            await client.aclose()

    return asyncio.run(go())


def _no_coingecko(request: httpx.Request) -> httpx.Response:
    return httpx.Response(200, json={})


def test_wlt_still_registered() -> None:
    assert FunctionRegistry.get("WLT") is not None


def test_zero_blockscout_rate_is_a_gap_not_a_price() -> None:
    rows = ow.parse_evm_holdings(_native("0"), [_token(TOKEN, "ZERO", str(10**18), "0")], "ethereum")
    by = {r["symbol"]: r for r in rows}
    assert by["ZERO"]["priced"] is False
    assert by["ZERO"]["price_usd"] is None
    assert by["ZERO"]["usd_value"] is None
    assert by["ZERO"]["price_source"] is None
    assert by["ETH"]["priced"] is False
    assert by["ETH"]["usd_value"] is None


def test_zero_coingecko_price_is_ignored() -> None:
    async def go() -> tuple[dict[str, float], float | None]:
        def handler(request: httpx.Request) -> httpx.Response:
            if "token_price" in str(request.url):
                return httpx.Response(200, json={TOKEN: {"usd": 0}})
            return httpx.Response(200, json={"ethereum": {"usd": 0.0}})

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await ow.evm_prices_coingecko(client, "ethereum", [TOKEN, "native"])

    assert asyncio.run(go()) == ({}, None)


def test_zero_price_on_wlt_stays_unpriced_and_out_of_the_total(monkeypatch: pytest.MonkeyPatch) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if "token_price" in str(request.url):
            return httpx.Response(200, json={TOKEN: {"usd": 0}})
        return _no_coingecko(request)

    result = _run_holdings(
        monkeypatch, native=_native("2000"),
        tokens=[_token(TOKEN, "ZERO", str(10**18), "0")], handler=handler,
    )
    by = {r["symbol"]: r for r in result.data["rows"]}
    assert by["ZERO"]["priced"] is False
    assert by["ZERO"]["usd_value"] is None
    assert result.data["unpriced_count"] == 1
    assert result.data["total_usd"] == pytest.approx(2000.0)


def test_unknown_decimals_keeps_the_holding_as_a_gap(monkeypatch: pytest.MonkeyPatch) -> None:
    rows = ow.parse_evm_holdings(
        _native(None), [_token(OTHER_TOKEN, "NODEC", "5", None, decimals=None)], "ethereum",
    )
    nodec = [r for r in rows if r["symbol"] == "NODEC"]
    assert len(nodec) == 1
    assert nodec[0]["balance"] is None
    assert nodec[0]["priced"] is False
    assert nodec[0]["usd_value"] is None
    assert nodec[0]["share"] is None


def test_unknown_decimals_counts_as_unpriced_on_wlt(monkeypatch: pytest.MonkeyPatch) -> None:
    result = _run_holdings(
        monkeypatch, native=_native("2000"),
        tokens=[_token(OTHER_TOKEN, "NODEC", "5", None, decimals=None)], handler=_no_coingecko,
    )
    assert result.data["status"] == "ok"
    assert result.data["unpriced_count"] == 1
    assert len(result.data["rows"]) == 2
    nodec = [r for r in result.data["rows"] if r["symbol"] == "NODEC"][0]
    assert nodec["balance"] is None


def test_zero_raw_value_with_unknown_decimals_is_not_a_holding() -> None:
    rows = ow.parse_evm_holdings(_native(None), [_token(OTHER_TOKEN, "NONE", "0", None, decimals=None)], "ethereum")
    assert all(r["symbol"] != "NONE" for r in rows)
