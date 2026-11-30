"""optimize_with_llm: a rewrite call that raises after it was sent keeps its reserved cost in the ledger.

No network: providers are async fakes and the ledger is an in-memory stub.
"""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from showme.assistant.prompt_optimizer import optimize_with_llm
from showme.llm import CostEntry


class _Ledger:
    def __init__(self) -> None:
        self.entries: list[CostEntry] = []

    def today_spend(self) -> float:
        return sum(e.usd for e in self.entries)

    def append(self, entry: CostEntry) -> None:
        self.entries.append(entry)

    def save(self) -> None:
        return None


@pytest.mark.asyncio
async def test_a_rewrite_call_that_raises_after_sending_is_ledgered_at_its_estimate():
    async def broken(envelope):
        raise RuntimeError("upstream timeout after send")

    async def working(envelope):
        return {"plan_json": "Show AAPL revenue for 2024 as a table.", "input_tokens": 5, "output_tokens": 5}

    ledger = _Ledger()
    providers = [
        SimpleNamespace(name="anthropic", model="claude-test", call=broken),
        SimpleNamespace(name="openai", model="gpt-test", call=working),
    ]
    rewrite, _ = await optimize_with_llm("aapl revenue", providers=providers, ledger=ledger, cap_usd=10.0)

    assert rewrite == "Show AAPL revenue for 2024 as a table."
    failed = [e for e in ledger.entries if e.provider == "anthropic"]
    assert len(failed) == 1
    assert failed[0].usd > 0.0
    assert failed[0].purpose == "prompt_optimizer"


@pytest.mark.asyncio
async def test_a_failed_call_on_a_local_endpoint_is_not_charged():
    async def broken(envelope):
        raise RuntimeError("connection refused")

    async def working(envelope):
        return {"plan_json": "Show AAPL revenue for 2024 as a table.", "input_tokens": 5, "output_tokens": 5}

    ledger = _Ledger()
    providers = [
        SimpleNamespace(name="openai_compatible", model="llama", base_url="http://localhost:11434/v1", call=broken),
        SimpleNamespace(name="openai", model="gpt-test", call=working),
    ]
    await optimize_with_llm("aapl revenue", providers=providers, ledger=ledger, cap_usd=10.0)
    assert [e for e in ledger.entries if e.provider == "openai_compatible"] == []


@pytest.mark.asyncio
async def test_a_billed_reply_that_is_not_a_usable_rewrite_is_still_ledgered():
    async def unusable(envelope):
        return {"plan_json": "", "input_tokens": 40, "output_tokens": 9}

    async def working(envelope):
        return {"plan_json": "Show AAPL revenue for 2024 as a table.", "input_tokens": 5, "output_tokens": 5}

    ledger = _Ledger()
    providers = [
        SimpleNamespace(name="anthropic", model="claude-test", call=unusable),
        SimpleNamespace(name="openai", model="gpt-test", call=working),
    ]
    rewrite, _ = await optimize_with_llm("aapl revenue", providers=providers, ledger=ledger, cap_usd=10.0)
    assert rewrite == "Show AAPL revenue for 2024 as a table."
    billed = [e for e in ledger.entries if e.provider == "anthropic"]
    assert len(billed) == 1
    assert (billed[0].input_tokens, billed[0].output_tokens) == (40, 9)
