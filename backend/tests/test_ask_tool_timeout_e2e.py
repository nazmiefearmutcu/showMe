"""End to end: a tool-loop model turn that times out inside stream_answer keeps its reserved cost.

The model step never returns, and the loop's time budget is shortened so the timeout happens
at once. No network: the Anthropic step and narration are local fakes.
"""
from __future__ import annotations

import asyncio

import pytest

from showme.assistant import service as svc
from showme.assistant.service import stream_answer
from showme.llm import CostLedger, Provider
from showme.run_budget import RunBudget, bound_budget

from test_ask_service import _ask_response, _collect, _des_search, _done, _sdeps


def _catalog():
    tools = [{"name": "des", "description": "d", "input_schema": {"type": "object", "properties": {}}}]
    return (tools, {"des": "DES"}, {"des": None})


@pytest.mark.asyncio
async def test_timed_out_tool_turn_is_ledgered_and_charged_to_the_run_budget(tmp_path, monkeypatch):
    ledger = CostLedger(path=tmp_path / "ledger.json")
    step_started = asyncio.Event()

    async def hanging_step(**kwargs):
        step_started.set()
        await asyncio.Event().wait()  # the model never answers within the loop's deadline

    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _ask_response(search=_des_search())

    async def failing_narration(**kwargs):
        raise RuntimeError("narration disabled in this test")
        yield  # pragma: no cover - makes this an async generator

    real_loop = svc.run_tool_loop

    def short_loop(*args, **kwargs):
        kwargs["time_budget_s"] = 0.05
        return real_loop(*args, **kwargs)

    monkeypatch.setattr(svc, "anthropic_step", hanging_step)
    monkeypatch.setattr(svc, "run_tool_loop", short_loop)

    prov = Provider(name="anthropic", model="claude-test", call=None)
    sdeps = _sdeps(ask_fn, tmp_path, providers=lambda: [prov], catalog=_catalog,
                   stream_anthropic=failing_narration, ledger_factory=lambda: ledger)
    budget = RunBudget(10.0)
    with bound_budget(budget):
        events = await asyncio.wait_for(
            _collect(stream_answer("q", engine_deps=None, sdeps=sdeps, mode="deep")), timeout=20)
    _done(events)

    tool_entries = [e for e in ledger.entries if e.purpose == "ask_tools"]
    assert len(tool_entries) == 1
    entry = tool_entries[0]
    assert entry.usd > 0.0
    assert (entry.input_tokens, entry.output_tokens) == (0, 0)
    # The reserved estimate of the timed-out turn is what the task's run budget kept.
    assert budget.spent == pytest.approx(entry.usd)
    assert step_started.is_set()


@pytest.mark.asyncio
async def test_a_timed_out_turn_with_no_budget_bound_still_reaches_the_ledger(tmp_path, monkeypatch):
    ledger = CostLedger(path=tmp_path / "ledger.json")

    async def hanging_step(**kwargs):
        await asyncio.Event().wait()

    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _ask_response(search=_des_search())

    async def failing_narration(**kwargs):
        raise RuntimeError("narration disabled in this test")
        yield  # pragma: no cover

    real_loop = svc.run_tool_loop

    def short_loop(*args, **kwargs):
        kwargs["time_budget_s"] = 0.05
        return real_loop(*args, **kwargs)

    monkeypatch.setattr(svc, "anthropic_step", hanging_step)
    monkeypatch.setattr(svc, "run_tool_loop", short_loop)

    prov = Provider(name="anthropic", model="claude-test", call=None)
    sdeps = _sdeps(ask_fn, tmp_path, providers=lambda: [prov], catalog=_catalog,
                   stream_anthropic=failing_narration, ledger_factory=lambda: ledger)
    events = await asyncio.wait_for(
        _collect(stream_answer("q", engine_deps=None, sdeps=sdeps, mode="deep")), timeout=20)
    _done(events)
    assert [e.purpose for e in ledger.entries].count("ask_tools") == 1
