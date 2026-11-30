"""Compliance preset on the ASK stream: on declines advice before any call, off lets it run and says so (no network)."""
from __future__ import annotations

import pytest

from showme.assistant.service import stream_answer
from showme.assistant.guardrails import COMPLIANCE_MESSAGE

from types import SimpleNamespace

from showme.assistant.conversations import ConversationStore
from showme.assistant.service import AskStreamDeps
from showme.llm import CostLedger


def _phase(name, output=None):
    return SimpleNamespace(name=name, elapsed_ms=3.0, output=output or {})


def _ask_response(search=None, narrative="(no summarizer requested)", phases=None, cost=0.0):
    plan = SimpleNamespace(to_dict=lambda: {"intent": "scan", "action": "a", "agents": ["search"], "args": {}})
    return SimpleNamespace(
        plan=plan,
        search=search or {"kind": "noop", "warnings": []},
        narrative=narrative,
        phases=phases or [_phase("plan", {"method": "deterministic"})],
        warnings=[],
        cost_usd=cost,
    )


def _des_search():
    return {
        "kind": "ok",
        "code": "DES",
        "data": {"rows": [{"symbol": "AAPL", "close": 190.0}], "sources": ["fixture-feed"]},
        "warnings": [],
    }


def _sdeps(ask_fn, tmp_path):
    return AskStreamDeps(
        ask_fn=ask_fn,
        providers=lambda: [],
        store=ConversationStore(tmp_path / "conv.sqlite"),
        ledger_factory=lambda: CostLedger(path=tmp_path / "ledger.json"),
        anthropic_key=lambda: "test-key",
        openai_key=lambda: "test-key",
    )


async def _collect(gen):
    return [(event, data) for event, data in [item async for item in gen]]


def _done(events):
    done = [data for event, data in events if event == "done"]
    assert len(done) == 1
    return done[0]


ADVICE = "should I buy AAPL stock right now?"
FACTUAL = "price of AAPL"


def _ask_fn_recording(calls: list[str]):
    async def ask_fn(req, deps, *, use_llm_planner=True):
        calls.append(req.query)
        return _ask_response(search=_des_search(), narrative="AAPL closed at 190.0 [1].",
                             phases=[_phase("plan"), _phase("search"), _phase("summarize")])
    return ask_fn


def _compliance_stage(events) -> dict:
    trace = _done(events).get("trace") or {}
    stages = [g for g in trace.get("guard", []) if g.get("stage") == "compliance"]
    assert len(stages) == 1
    return stages[0]


@pytest.mark.asyncio
async def test_preset_on_declines_advice_without_calling_the_engine(tmp_path):
    calls: list[str] = []
    events = await _collect(stream_answer(ADVICE, engine_deps=None,
                                          sdeps=_sdeps(_ask_fn_recording(calls), tmp_path),
                                          mode="lite"))
    assert calls == []
    done = _done(events)
    assert done["answer"] == COMPLIANCE_MESSAGE
    assert done["method_reason"] == "compliance_advice"
    stage = _compliance_stage(events)
    assert stage["preset"] == "on"
    assert stage["advice_request"] is True


@pytest.mark.asyncio
async def test_preset_off_lets_the_question_run_and_records_it(tmp_path):
    calls: list[str] = []
    events = await _collect(stream_answer(ADVICE, engine_deps=None,
                                          sdeps=_sdeps(_ask_fn_recording(calls), tmp_path),
                                          mode="lite", compliance=False))
    assert calls == [ADVICE]
    assert _done(events)["method_reason"] != "compliance_advice"
    stage = _compliance_stage(events)
    assert stage["preset"] == "off"
    assert stage["advice_request"] is False


@pytest.mark.asyncio
async def test_factual_question_is_never_declined_with_preset_on(tmp_path):
    calls: list[str] = []
    events = await _collect(stream_answer(FACTUAL, engine_deps=None,
                                          sdeps=_sdeps(_ask_fn_recording(calls), tmp_path),
                                          mode="lite"))
    assert calls == [FACTUAL]
    stage = _compliance_stage(events)
    assert stage["preset"] == "on"
    assert stage["advice_request"] is False
