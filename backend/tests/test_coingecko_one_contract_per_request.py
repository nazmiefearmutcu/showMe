"""Keyless CoinGecko token prices: one contract per request, a per-read cap, and honest notes.

Live check (2026-11-30): /simple/token_price with two contract addresses answers HTTP 400
("exceeds the allowed limit of 1 contract address"). Comma-joined requests therefore priced
nothing for any wallet holding more than one token. All traffic here is a MockTransport.
"""

from __future__ import annotations

import asyncio
from typing import Any

import httpx

from showme.engine.data_sources.crypto import onchain_wallet as ow

EVM = [f"0x{i:040x}" for i in range(1, 13)]  # 12 distinct contracts


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


def _priced_handler(seen: list[str], *, rate_limit_after: int | None = None):
    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "simple/price" in url:
            return httpx.Response(200, json={"ethereum": {"usd": 3000.0}, "solana": {"usd": 150.0}})
        contract = request.url.params.get("contract_addresses", "")
        seen.append(contract)
        if "," in contract:
            return httpx.Response(400, json={"error_code": 10012})
        if rate_limit_after is not None and len(seen) > rate_limit_after:
            return httpx.Response(429, json={"status": {"error_code": 429}})
        return httpx.Response(200, json={contract.lower(): {"usd": 1.5}})

    return handler


def test_each_contract_is_its_own_request_and_is_priced() -> None:
    seen: list[str] = []
    notes: list[str] = []

    async def go() -> tuple[dict[str, float], float | None]:
        async with httpx.AsyncClient(transport=httpx.MockTransport(_priced_handler(seen))) as client:
            return await ow.evm_prices_coingecko(client, "ethereum", EVM[:3], notes=notes)

    prices, native = _run(go())
    assert native == 3000.0
    assert seen == EVM[:3]
    assert all("," not in c for c in seen)
    assert prices == {c: 1.5 for c in EVM[:3]}
    assert notes == []


def test_contracts_past_the_per_read_cap_are_named_not_silently_dropped() -> None:
    seen: list[str] = []
    notes: list[str] = []

    async def go() -> dict[str, float]:
        async with httpx.AsyncClient(transport=httpx.MockTransport(_priced_handler(seen))) as client:
            prices, _ = await ow.evm_prices_coingecko(client, "ethereum", EVM, notes=notes)
            return prices

    prices = _run(go())
    cap = ow.COINGECKO_TOKEN_LOOKUPS
    assert len(seen) == cap
    assert len(prices) == cap
    skipped = len(EVM) - cap
    assert len(notes) == 1 and notes[0].startswith(f"{skipped} tokens not looked up")


def test_rate_limit_stops_lookups_and_says_how_many_were_left() -> None:
    seen: list[str] = []
    notes: list[str] = []

    async def go() -> dict[str, float]:
        handler = _priced_handler(seen, rate_limit_after=2)
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            prices, _ = await ow.evm_prices_coingecko(client, "ethereum", EVM[:6], notes=notes)
            return prices

    prices = _run(go())
    assert len(prices) == 2
    assert len(seen) == 3  # two priced, the third answered 429, nothing after it was requested
    assert any("rate limit was reached; 4 tokens" in n for n in notes)


def test_answers_are_reused_within_the_cache_window() -> None:
    seen: list[str] = []

    async def go() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(_priced_handler(seen))) as client:
            await ow.evm_prices_coingecko(client, "ethereum", EVM[:2])
            prices, _ = await ow.evm_prices_coingecko(client, "ethereum", EVM[:2])
            assert prices == {c: 1.5 for c in EVM[:2]}

    _run(go())
    assert seen == EVM[:2]


def test_solana_mints_are_priced_one_per_request() -> None:
    seen: list[str] = []
    mints = ["MintAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1", "MintBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB2"]

    async def go() -> tuple[dict[str, float], float | None]:
        async with httpx.AsyncClient(transport=httpx.MockTransport(_priced_handler(seen))) as client:
            return await ow.solana_prices(client, ["native", *mints])

    prices, sol = _run(go())
    assert sol == 150.0
    assert seen == mints
    assert prices == {m: 1.5 for m in mints}


def test_solana_holdings_read_token_2022_accounts_too() -> None:
    programs: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        import json

        body = json.loads(request.content)
        program = body["params"][1]["programId"]
        programs.append(program)
        mint = "Mint2022" if program == ow.SOLANA["token2022_program"] else "MintLegacy"
        account = {"account": {"data": {"parsed": {"info": {
            "mint": mint, "tokenAmount": {"uiAmount": 2.0, "amount": "2000", "decimals": 3}}}}}}
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": {"value": [account]}})

    async def go() -> list[dict[str, Any]]:
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await ow.sol_token_accounts(client, "So11111111111111111111111111111111111111112")

    accounts = _run(go())
    assert programs == [ow.SOLANA["token_program"], ow.SOLANA["token2022_program"]]
    rows = ow.parse_sol_holdings(None, accounts)
    assert sorted(r["contract"] for r in rows) == ["Mint2022", "MintLegacy"]
