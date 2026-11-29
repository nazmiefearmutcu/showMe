"""optimize_with_llm: a failed ledger write must not trigger another paid provider.

No network: both providers are async fakes and the ledger is a stub whose save raises.
"""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from showme.assistant import prompt_optimizer as po
from showme.assistant.prompt_optimizer import optimize, optimize_with_llm


class _BrokenLedger:
    def __init__(self) -> None:
        self.appended: list[object] = []

    def today_spend(self) -> float:
        return 0.0

    def append(self, entry: object) -> None:
        self.appended.append(entry)

    def save(self) -> None:
        raise OSError("disk full")


@pytest.mark.asyncio
async def test_ledger_save_failure_keeps_first_rewrite_and_skips_next_provider():
    second_calls: list[dict] = []

    async def first_call(envelope):
        return {"plan_json": "Compare AAPL and MSFT over the last 1y in a table.", "input_tokens": 90, "output_tokens": 15}

    async def second_call(envelope):
        second_calls.append(envelope)
        return {"plan_json": "A different rewrite.", "input_tokens": 1, "output_tokens": 1}

    providers = [
        SimpleNamespace(name="anthropic", model="claude-haiku-4-5", call=first_call),
        SimpleNamespace(name="openai", model="gpt-4o-mini", call=second_call),
    ]
    ledger = _BrokenLedger()

    rewrite, usd = await optimize_with_llm(
        "compare aapl msft", providers=providers, ledger=ledger, cap_usd=1.0
    )

    assert rewrite == "Compare AAPL and MSFT over the last 1y in a table."
    assert usd >= 0.0
    assert second_calls == []
    # The spend was still recorded in memory even though the save failed.
    assert len(ledger.appended) == 1


@pytest.mark.asyncio
async def test_optimize_reports_llm_method_when_ledger_save_fails(monkeypatch):
    async def first_call(envelope):
        return {"plan_json": "Compare AAPL and MSFT over the last 1y in a table.", "input_tokens": 90, "output_tokens": 15}

    provider = SimpleNamespace(name="anthropic", model="claude-haiku-4-5", call=first_call)
    from showme import llm

    monkeypatch.setattr(llm, "build_default_providers", lambda: [provider])
    monkeypatch.setattr(llm, "daily_cap_usd", lambda: 1.0)
    monkeypatch.setattr(llm.CostLedger, "load", classmethod(lambda cls, path=None: _BrokenLedger()))

    result = await optimize("compare aapl msft", mode="deep")

    assert result.method == "llm"
    assert result.optimized == "Compare AAPL and MSFT over the last 1y in a table."


@pytest.mark.asyncio
async def test_provider_failure_still_falls_through_to_next_provider():
    async def broken(envelope):
        raise RuntimeError("upstream 500")

    async def working(envelope):
        return {"plan_json": "Show AAPL revenue for 2024 as a table.", "input_tokens": 5, "output_tokens": 5}

    providers = [
        SimpleNamespace(name="anthropic", model="m1", call=broken),
        SimpleNamespace(name="openai", model="m2", call=working),
    ]
    rewrite, _ = await optimize_with_llm(
        "aapl revenue", providers=providers, ledger=_BrokenLedger(), cap_usd=1.0
    )
    assert rewrite == "Show AAPL revenue for 2024 as a table."


def test_record_spend_swallows_save_errors():
    prov = SimpleNamespace(name="anthropic", model="m")
    # Must not raise.
    po._record_spend(_BrokenLedger(), prov, 1, 1, 0.0)


@pytest.mark.asyncio
async def test_malformed_token_count_keeps_the_paid_rewrite():
    """A provider that returns a non-numeric token count must not lose the rewrite it already paid for."""
    second_calls: list[dict] = []

    async def first_call(envelope):
        return {"plan_json": "Compare AAPL and MSFT over the last 1y in a table.", "input_tokens": "many", "output_tokens": None}

    async def second_call(envelope):
        second_calls.append(envelope)
        return {"plan_json": "A different rewrite.", "input_tokens": 1, "output_tokens": 1}

    providers = [
        SimpleNamespace(name="anthropic", model="claude-haiku-4-5", call=first_call),
        SimpleNamespace(name="openai", model="gpt-4o-mini", call=second_call),
    ]
    ledger = _BrokenLedger()

    rewrite, usd = await optimize_with_llm(
        "compare aapl msft", providers=providers, ledger=ledger, cap_usd=1.0
    )

    assert rewrite == "Compare AAPL and MSFT over the last 1y in a table."
    assert second_calls == []
    assert usd == 0.0
    assert len(ledger.appended) == 1
