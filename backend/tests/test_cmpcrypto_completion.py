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
