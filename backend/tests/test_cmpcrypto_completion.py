"""Crypto completion pass: WLT unclassified rows, SWQ mid-price impact, POLYD comment cache.

Network is mocked with httpx.MockTransport. Payloads are small hand-written shapes
used only to exercise parsers; they are not market data.
"""

from __future__ import annotations

import asyncio
from typing import Any

import httpx

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.alt import polymarket_detail as pd
from showme.engine.data_sources.crypto import onchain_wallet as ow
from showme.engine.functions.misc import suph as _suph  # noqa: F401 - registers SUPH
from showme.engine.functions.misc import swq as swq_mod
from showme.engine.functions.misc import wlt as _wlt  # noqa: F401 - registers WLT
from showme.engine.functions.misc import poly_detail as _poly_detail  # noqa: F401 - registers POLYD

SOL_ADDR = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


def test_completion_functions_are_registered() -> None:
    # Unit tests that instantiate a class do not catch a missing registration.
    for code in ("WLT", "SWQ", "SUPH", "POLYD"):
        assert FunctionRegistry.get(code) is not None, code


def test_unparsed_solana_row_is_unclassified_not_other() -> None:
    row = ow.parse_sol_activity(SOL_ADDR, {"signature": "sigX", "blockTime": None}, None)
    assert row["classified"] is False
    assert row["type"] == "UNCLASSIFIED"
    assert row["legs"] == []


def test_wlt_activity_types_include_unclassified() -> None:
    assert "UNCLASSIFIED" in _wlt.ACTIVITY_TYPES
    assert "OTHER" in _wlt.ACTIVITY_TYPES


def test_mid_price_impact_is_computed_from_usd_prices() -> None:
    # Input priced at 2 USD, output at 1 USD: mid is 2 output per input.
    # Quote returns 1.99 output for 1 input, so the executed rate is 0.5% below mid.
    quote = {"out_amount": 1.99}
    res = swq_mod.mid_price_impact(quote, 1.0, 2.0, 1.0)
    assert res["mid_rate"] == 2.0
    assert res["price_impact_mid_pct"] == 0.5
    assert res["mid_basis"].startswith("computed")


def test_mid_price_impact_is_a_gap_without_both_prices() -> None:
    quote = {"out_amount": 1.99}
    for price_in, price_out in ((None, 1.0), (2.0, None), (0.0, 1.0)):
        res = swq_mod.mid_price_impact(quote, 1.0, price_in, price_out)
        assert res["mid_rate"] is None
        assert res["price_impact_mid_pct"] is None
        assert res["mid_basis"].startswith("unavailable")


def test_mid_price_impact_is_a_gap_without_an_output() -> None:
    res = swq_mod.mid_price_impact({"out_amount": None}, 1.0, 2.0, 1.0)
    assert res["price_impact_mid_pct"] is None


def test_polymarket_comments_are_cached_for_one_window() -> None:
    calls: list[str] = []
    payload = [{"id": 7, "body": "hello\x00 world", "createdAt": "2026-11-01T00:00:00Z",
                "profile": {"pseudonym": "alice"}, "reactionCount": 3}]

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        return httpx.Response(200, json=payload)

    async def go() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        pd.clear_comment_cache()
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            first = await pd.fetch_comments(client, "evt-1")
            second = await pd.fetch_comments(client, "evt-1")
        return first, second

    first, second = _run(go())
    assert len(calls) == 1, "second render inside the TTL must not hit Gamma again"
    assert first == second
    assert first[0]["body"] == "hello world"
    assert first[0]["author"] == "alice"
    assert first[0]["likes"] == 3.0


def test_comment_cache_returns_copies_not_shared_state() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=[{"id": 1, "body": "x", "profile": {"pseudonym": "b"}}])

    async def go() -> None:
        pd.clear_comment_cache()
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            first = await pd.fetch_comments(client, "evt-2")
            first[0]["body"] = "mutated"
            again = await pd.fetch_comments(client, "evt-2")
            assert again[0]["body"] == "x"

    _run(go())


def test_comment_cache_expires_after_the_window(monkeypatch: Any) -> None:
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append("hit")
        return httpx.Response(200, json=[])

    clock = {"t": 1000.0}
    monkeypatch.setattr(pd.time, "monotonic", lambda: clock["t"])

    async def go() -> None:
        pd.clear_comment_cache()
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            await pd.fetch_comments(client, "evt-3")
            clock["t"] += pd.COMMENT_TTL_SECONDS + 1
            await pd.fetch_comments(client, "evt-3")

    _run(go())
    assert len(calls) == 2


USDC = swq_mod.DEFAULT_OUT


def _mock_price_feed(monkeypatch: Any, fn: Any) -> None:
    """Replace the keyless price lookup and the HTTP client; nothing touches the network."""
    from showme.providers import _http

    async def fake_client() -> object:
        return object()

    monkeypatch.setattr(_http, "get_client", fake_client)
    monkeypatch.setattr(ow, "solana_prices", fn)
    swq_mod.clear_mid_cache()


def test_wrapped_sol_leg_uses_the_sol_price_when_the_token_lookup_lacks_it(monkeypatch: Any) -> None:
    async def prices(client: Any, contracts: list[str]) -> tuple[dict[str, float], float | None]:
        return {USDC: 1.0}, 150.0  # CoinGecko token lookup does not list wrapped SOL here

    _mock_price_feed(monkeypatch, prices)
    got = _run(swq_mod._usd_prices(swq_mod.WSOL_MINT, USDC))
    assert got == {swq_mod.WSOL_MINT: 150.0, USDC: 1.0}
    # 1 SOL quoted at 149.25 USDC against a 150 USDC mid: 0.5% price impact.
    fields = _run(swq_mod._mid_fields(swq_mod.WSOL_MINT, USDC, 1.0, {"out_amount": 149.25}))
    assert fields["mid_rate"] == 150.0
    assert fields["price_impact_mid_pct"] == 0.5


def test_slow_price_lookup_is_bounded_and_retried_not_cached(monkeypatch: Any) -> None:
    state = {"slow": True}

    async def prices(client: Any, contracts: list[str]) -> tuple[dict[str, float], float | None]:
        if state["slow"]:
            await asyncio.sleep(3600)
        return {USDC: 1.0}, 150.0

    _mock_price_feed(monkeypatch, prices)
    monkeypatch.setattr(swq_mod, "MID_PRICE_TIMEOUT", 0.05)
    assert _run(swq_mod._usd_prices(swq_mod.WSOL_MINT, USDC)) == {}
    fields = _run(swq_mod._mid_fields(swq_mod.WSOL_MINT, USDC, 1.0, {"out_amount": 149.25}))
    assert fields["price_impact_mid_pct"] is None
    assert fields["mid_basis"].startswith("unavailable")
    # The failed lookup was not cached: once the feed answers, the next call gets prices.
    state["slow"] = False
    monkeypatch.setattr(swq_mod, "MID_PRICE_TIMEOUT", 2.0)
    assert _run(swq_mod._usd_prices(swq_mod.WSOL_MINT, USDC))[USDC] == 1.0


def test_usd_prices_are_cached_for_one_window(monkeypatch: Any) -> None:
    calls: list[int] = []

    async def prices(client: Any, contracts: list[str]) -> tuple[dict[str, float], float | None]:
        calls.append(1)
        return {USDC: 1.0}, 150.0

    _mock_price_feed(monkeypatch, prices)
    _run(swq_mod._usd_prices(swq_mod.WSOL_MINT, USDC))
    _run(swq_mod._usd_prices(swq_mod.WSOL_MINT, USDC))
    assert len(calls) == 1


def test_swap_keeps_the_quote_when_the_mid_lookup_fails(monkeypatch: Any) -> None:
    async def fake_quote(self: Any, from_mint: str, to_mint: str, amount: float, slippage: int) -> dict[str, Any]:
        return {"out_amount": 1.99, "min_received": 1.98, "implied_rate": 1.99,
                "price_impact_pct": 0.1, "price_impact_basis": "reported by the aggregator (percent)", "route": []}

    async def broken(client: Any, contracts: list[str]) -> tuple[dict[str, float], float | None]:
        raise RuntimeError("feed down")

    _mock_price_feed(monkeypatch, broken)
    monkeypatch.setattr(swq_mod.SWQFunction, "_quote", fake_quote)
    res = _run(swq_mod.SWQFunction().execute(from_mint=swq_mod.WSOL_MINT, to_mint=USDC, amount=1.0))
    assert res.data["status"] == "ok"
    quote = res.data["quote"]
    assert quote["price_impact_pct"] == 0.1  # aggregator figure stays as the labelled fallback
    assert quote["price_impact_mid_pct"] is None
    assert res.data["mid_source"] is None
    assert res.sources == ["jupiter_lite_api", "solana_rpc"]


def test_swap_names_coingecko_as_a_source_only_when_the_mid_is_used(monkeypatch: Any) -> None:
    async def fake_quote(self: Any, from_mint: str, to_mint: str, amount: float, slippage: int) -> dict[str, Any]:
        return {"out_amount": 1.99, "min_received": 1.98, "implied_rate": 1.99,
                "price_impact_pct": 0.1, "price_impact_basis": "reported by the aggregator (percent)", "route": []}

    async def prices(client: Any, contracts: list[str]) -> tuple[dict[str, float], float | None]:
        return {USDC: 1.0}, 2.0  # SOL at 2 USD: mid 2 USDC per SOL, executed 1.99 gives 0.5%

    _mock_price_feed(monkeypatch, prices)
    monkeypatch.setattr(swq_mod.SWQFunction, "_quote", fake_quote)
    res = _run(swq_mod.SWQFunction().execute(from_mint=swq_mod.WSOL_MINT, to_mint=USDC, amount=1.0))
    quote = res.data["quote"]
    assert quote["price_impact_mid_pct"] == 0.5
    assert res.data["mid_source"] == "coingecko_simple_price"
    assert "coingecko" in res.sources
