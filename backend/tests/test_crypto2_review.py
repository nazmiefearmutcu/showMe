"""Crypto parity package 2, review fixes: failed transactions, zero and duplicate holdings,
robust price feeds, and honest source and mode labels. Network is always faked.
"""

from __future__ import annotations

import asyncio
from typing import Any

import httpx
import pytest

from showme.engine.data_sources.crypto import onchain_wallet as ow
from showme.engine.functions.misc import poly as poly_mod
from showme.engine.functions.misc import swq as swq_mod
from showme.engine.functions.misc import wlt as wlt_mod
from showme.providers import _http

ADDR = "0x1111111111111111111111111111111111111111"
OTHER = "0x2222222222222222222222222222222222222222"
MINT_A = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
MINT_B = "So11111111111111111111111111111111111111112"


def _tx(h: str, *, frm: str, to: str, value: str, status: str = "ok") -> dict[str, Any]:
    return {"hash": h, "from": {"hash": frm}, "to": {"hash": to}, "value": value,
            "status": status, "timestamp": "2026-01-02T03:04:05Z"}


def test_failed_native_transfer_is_not_classified_as_send() -> None:
    txs = [_tx("0xfail", frm=ADDR, to=OTHER, value="1000000000000000000", status="error")]
    rows = ow.parse_evm_activity(ADDR, txs, [], "ethereum")
    assert len(rows) == 1
    assert rows[0]["status"] == "failed"
    assert rows[0]["legs"] == []
    assert rows[0]["type"] == "OTHER"


def test_failed_token_transfer_leg_is_ignored() -> None:
    txs = [_tx("0xab", frm=ADDR, to=OTHER, value="0", status="error")]
    transfers = [{
        "transaction_hash": "0xab", "from": {"hash": ADDR}, "to": {"hash": OTHER},
        "total": {"value": "5000000", "decimals": "6"}, "token": {"symbol": "USDC", "address": "0xusdc"},
        "timestamp": "2026-01-02T03:04:05Z",
    }]
    rows = ow.parse_evm_activity(ADDR, txs, transfers, "ethereum")
    assert rows[0]["legs"] == []
    assert rows[0]["type"] == "OTHER"


def test_successful_swap_still_classified() -> None:
    txs = [_tx("0xok", frm=ADDR, to=OTHER, value="1000000000000000000")]
    transfers = [{
        "transaction_hash": "0xok", "from": {"hash": OTHER}, "to": {"hash": ADDR},
        "total": {"value": "2500000", "decimals": "6"}, "token": {"symbol": "USDC", "address": "0xusdc"},
        "timestamp": "2026-01-02T03:04:05Z",
    }]
    rows = ow.parse_evm_activity(ADDR, txs, transfers, "ethereum")
    assert rows[0]["type"] == "SWAP"


def test_evm_zero_balances_are_not_holdings() -> None:
    native = {"coin_balance": "0", "exchange_rate": "3000"}
    tokens = [
        {"value": "0", "token": {"symbol": "DUST", "decimals": "18", "address": "0xd", "exchange_rate": "1"}},
        {"value": "2000000", "token": {"symbol": "USDC", "decimals": "6", "address": "0xu", "exchange_rate": "1"}},
    ]
    rows = ow.parse_evm_holdings(native, tokens, "ethereum")
    assert [r["symbol"] for r in rows] == ["USDC"]
    assert rows[0]["usd_value"] == pytest.approx(2.0)


def test_solana_token_accounts_for_one_mint_are_summed() -> None:
    def acc(amount: str, decimals: int) -> dict[str, Any]:
        return {"account": {"data": {"parsed": {"info": {
            "mint": MINT_A,
            "tokenAmount": {"amount": amount, "decimals": decimals, "uiAmount": int(amount) / 10 ** decimals},
        }}}}}

    rows = ow.parse_sol_holdings(0.0, [acc("1500000", 6), acc("500000", 6)])
    assert len(rows) == 1
    assert rows[0]["contract"] == MINT_A
    assert rows[0]["balance"] == pytest.approx(2.0)


def test_solana_zero_sol_balance_is_not_a_holding() -> None:
    assert ow.parse_sol_holdings(0.0, []) == []


class _Transport:
    def __init__(self, handler: Any) -> None:
        self.handler = handler

    def __call__(self, request: httpx.Request) -> httpx.Response:
        return self.handler(request)


def _client(handler: Any) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def test_solana_prices_survive_non_json_and_match_echoed_case() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if "simple/price" in request.url.path:
            return httpx.Response(200, text="<html>maintenance</html>")
        # CoinGecko echoes the mint in lowercase: it must still price the requested holding.
        return httpx.Response(200, json={MINT_A.lower(): {"usd": 1.0}})

    async def run() -> tuple[dict[str, float], float | None]:
        async with _client(handler) as client:
            return await ow.solana_prices(client, [MINT_A, "native"])

    prices, sol = asyncio.run(run())
    assert sol is None
    assert prices == {MINT_A: 1.0}


def test_solana_prices_failure_is_a_gap_not_an_exception() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=["unexpected", "list"])

    async def run() -> tuple[dict[str, float], float | None]:
        async with _client(handler) as client:
            return await ow.solana_prices(client, [MINT_A])

    assert asyncio.run(run()) == ({}, None)


def test_wallet_empty_answer_is_live_with_its_source() -> None:
    out = wlt_mod._result(section="holdings", chain="ethereum", address=ADDR, as_of="2026-01-01T00:00:00+00:00",
                          status="empty", source=["blockscout"], rows=[], reason="none")
    assert out.data["data_mode"] == "delayed_reference"
    assert out.sources == ["blockscout"]


def test_swap_no_route_is_live_with_its_source() -> None:
    out = swq_mod._result(status="empty", as_of="2026-01-01T00:00:00+00:00", reason="no route")
    assert out.data["data_mode"] == "delayed_reference"
    assert out.sources == ["jupiter_lite_api", "solana_rpc"]


def test_kalshi_outage_lists_no_source(monkeypatch: pytest.MonkeyPatch) -> None:
    async def _down() -> None:
        raise RuntimeError("network down")

    monkeypatch.setattr(_http, "get_client", _down)
    out = asyncio.run(poly_mod._execute_kalshi(query=None, status="open", limit=5, timeout=5, min_liq=0.0))
    assert out.data["status"] == "provider_unavailable"
    assert out.sources == []
    assert out.data["rows"] == []
