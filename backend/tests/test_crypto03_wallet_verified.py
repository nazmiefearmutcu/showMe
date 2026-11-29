"""Crypto parity wave 4 (crypto03): on-chain token verification flag and WLT verification counts.

Network is never touched: parsers get hand-written payload shapes, and the WLT
handler's provider calls are replaced by fakes.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

import httpx

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.crypto import onchain_wallet as ow
from showme.engine.functions.misc import wlt as wlt_mod
from showme.providers import _http

ADDR = "0x1111111111111111111111111111111111111111"


def _native(balance_wei: str = "2000000000000000000", rate: str = "3000") -> dict[str, Any]:
    return {"coin_balance": balance_wei, "exchange_rate": rate}


def _token(address: str, symbol: str, *, value: str, decimals: str = "18", **extra: Any) -> dict[str, Any]:
    token = {"address": address, "symbol": symbol, "name": symbol, "decimals": decimals,
             "exchange_rate": None, **extra}
    return {"token": token, "value": value}


def test_verified_flag_is_carried_when_the_payload_states_it():
    rows = ow.parse_evm_holdings(_native(), [
        _token("0xaaa", "AAA", value="5000000000000000000", is_verified=True, exchange_rate="2"),
        _token("0xbbb", "BBB", value="1000000000000000000", verified=False),
    ], "ethereum")
    by_symbol = {r["symbol"]: r for r in rows}
    assert by_symbol["AAA"]["verified"] is True
    assert by_symbol["BBB"]["verified"] is False


def test_missing_verification_is_unknown_not_verified_or_unverified():
    # Blockscout token-balances carries reputation but no verification flag: unknown, never guessed.
    rows = ow.parse_evm_holdings(_native(), [
        _token("0xccc", "CCC", value="1000000000000000000", reputation="ok", exchange_rate="1"),
    ], "ethereum")
    assert rows[1]["verified"] is None


def test_native_coin_has_no_verification_claim():
    rows = ow.parse_evm_holdings(_native(), [], "base")
    assert rows[0]["contract"] == "native"
    assert rows[0]["verified"] is None


def test_solana_holdings_have_unknown_verification():
    rows = ow.parse_sol_holdings(1.5, [{
        "account": {"data": {"parsed": {"info": {
            "mint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
            "tokenAmount": {"uiAmount": 3.0, "amount": "3000000", "decimals": 6},
        }}}},
    }])
    assert all(r["verified"] is None for r in rows)


def _fake_client():
    return httpx.AsyncClient(transport=httpx.MockTransport(lambda request: httpx.Response(404)))


def test_wlt_holdings_payload_counts_verification_states(monkeypatch):
    async def fake_native(client, chain, address):
        return _native()

    async def fake_tokens(client, chain, address):
        return [
            _token("0xaaa", "AAA", value="5000000000000000000", is_verified=True, exchange_rate="2"),
            _token("0xbbb", "BBB", value="1000000000000000000", verified=False, exchange_rate="1"),
            _token("0xccc", "CCC", value="1000000000000000000", exchange_rate="1"),
        ]

    async def go():
        client = _fake_client()
        try:
            orig = _http.get_client

            async def fake_get_client():
                return client

            _http.get_client = fake_get_client
            monkeypatch.setattr(ow, "evm_address", fake_native)
            monkeypatch.setattr(ow, "evm_token_balances", fake_tokens)
            try:
                fn = wlt_mod.WLTFunction(SimpleNamespace())
                return await fn._holdings("ethereum", ADDR)
            finally:
                _http.get_client = orig
        finally:
            await client.aclose()

    payload = asyncio.run(go())
    assert payload["verified_count"] == 1
    assert payload["unverified_count"] == 1
    assert payload["verification_unknown_count"] == 1


def test_wlt_is_registered():
    assert FunctionRegistry.get("WLT") is not None
