"""Multi-step tool loop: limits, gate, recording and error paths (no network)."""
from __future__ import annotations

import asyncio
from collections import deque

import pytest

from showme.assistant.tool_loop import run_tool_loop


def _scripted_step(turns):
    queue = deque(turns)

    async def step(messages, tools):
        return queue.popleft()

    return step


def _tool_turn(name, params=None, tid="t1", in_tok=100, out_tok=20):
    return {
        "text": "",
        "tool_uses": [{"id": tid, "name": name, "input": params or {}}],
        "assistant_content": [{"type": "tool_use", "id": tid, "name": name, "input": params or {}}],
        "input_tokens": in_tok,
        "output_tokens": out_tok,
    }


def _final(text="done [1]."):
    return {"text": text, "tool_uses": [], "assistant_content": [], "input_tokens": 50, "output_tokens": 10}


class _Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now


@pytest.mark.asyncio
async def test_tool_call_is_recorded_then_final_answer_returned():
    calls = []

    async def dispatch(code, params):
        calls.append((code, params))
        return {"rows": [{"symbol": "AAPL"}, {"symbol": "MSFT"}], "fetched_at": "2026-11-29T10:00:00+00:00",
                "sources": ["fixture"]}

    result = await run_tool_loop(
        "price of AAPL",
        step=_scripted_step([_tool_turn("des", {"symbol": "AAPL"}), _final()]),
        dispatch=dispatch,
        tools=[{"name": "des"}],
        name_to_code={"des": "DES"},
        categories={"DES": "equity"},
    )
    assert calls == [("DES", {"symbol": "AAPL"})]
    assert result.stop_reason == "final"
    assert result.text == "done [1]."
    assert result.steps == 2
    assert len(result.calls) == 1
    record = result.calls[0].to_dict()
    assert record["code"] == "DES"
    assert record["params"] == {"symbol": "AAPL"}
    assert record["status"] == "ok"
    assert record["rows"] == 2
    assert record["as_of"] == "2026-11-29T10:00:00+00:00"
    assert record["sources"] == ["fixture"]
    assert record["elapsed_ms"] is not None
    assert result.input_tokens == 150 and result.output_tokens == 30


@pytest.mark.asyncio
async def test_gate_blocks_destructive_function_without_dispatch():
    calls = []

    async def dispatch(code, params):
        calls.append(code)
        return {"rows": []}

    result = await run_tool_loop(
        "buy 10 AAPL",
        step=_scripted_step([_tool_turn("exec", {"qty": 10}), _final()]),
        dispatch=dispatch,
        tools=[{"name": "exec"}],
        name_to_code={"exec": "EXEC"},
        categories={"EXEC": "trade"},
    )
    assert calls == []
    assert result.calls[0].status == "blocked"
    assert result.calls[0].rows is None
    assert "not callable" in result.calls[0].warnings[0] or "deny list" in result.calls[0].warnings[0]


@pytest.mark.asyncio
async def test_unknown_tool_name_is_rejected_and_not_recorded_as_a_call():
    async def dispatch(code, params):  # pragma: no cover - must not run
        raise AssertionError("dispatch must not be called")

    result = await run_tool_loop(
        "x",
        step=_scripted_step([_tool_turn("rm_everything"), _final()]),
        dispatch=dispatch,
        tools=[],
        name_to_code={},
        categories={},
    )
    assert result.stop_reason == "final"
    assert result.calls == []


@pytest.mark.asyncio
async def test_max_steps_stops_the_loop():
    async def dispatch(code, params):
        return {"rows": [{"a": 1}]}

    looping = [_tool_turn("des", tid=f"t{i}") for i in range(10)]
    result = await run_tool_loop(
        "loop",
        step=_scripted_step(looping),
        dispatch=dispatch,
        tools=[{"name": "des"}],
        name_to_code={"des": "DES"},
        categories={"DES": "equity"},
        max_steps=3,
    )
    assert result.stop_reason == "max_steps"
    assert result.steps == 3
    assert result.text is None
    assert len(result.calls) == 3


@pytest.mark.asyncio
async def test_time_budget_stops_the_loop_with_a_fake_clock():
    clock = _Clock()

    async def step(messages, tools):
        clock.now += 40.0
        return _tool_turn("des", tid=f"t{clock.now}")

    async def dispatch(code, params):
        return {"rows": [{"a": 1}]}

    result = await run_tool_loop(
        "slow",
        step=step,
        dispatch=dispatch,
        tools=[{"name": "des"}],
        name_to_code={"des": "DES"},
        categories={"DES": "equity"},
        max_steps=10,
        time_budget_s=50.0,
        clock=clock,
    )
    assert result.stop_reason == "time_budget"
    assert result.steps < 10


@pytest.mark.asyncio
async def test_dispatch_error_is_a_recorded_gap_and_the_loop_continues():
    async def dispatch(code, params):
        raise RuntimeError("provider down")

    result = await run_tool_loop(
        "q",
        step=_scripted_step([_tool_turn("des"), _final("No data was available.")]),
        dispatch=dispatch,
        tools=[{"name": "des"}],
        name_to_code={"des": "DES"},
        categories={"DES": "equity"},
    )
    assert result.stop_reason == "final"
    assert result.calls[0].status == "error"
    assert result.calls[0].rows is None
    assert "provider down" in result.calls[0].warnings[0]


@pytest.mark.asyncio
async def test_slow_dispatch_is_recorded_as_timeout():
    async def dispatch(code, params):
        await asyncio.sleep(1.0)
        return {"rows": []}

    result = await run_tool_loop(
        "q",
        step=_scripted_step([_tool_turn("des"), _final()]),
        dispatch=dispatch,
        tools=[{"name": "des"}],
        name_to_code={"des": "DES"},
        categories={"DES": "equity"},
        per_call_timeout_s=0.01,
    )
    assert result.calls[0].status == "timeout"


@pytest.mark.asyncio
async def test_empty_rows_and_degraded_status_are_labelled():
    async def dispatch(code, params):
        if code == "DES":
            return {"rows": []}
        return {"status": "provider_unavailable", "rows": [{"a": 1}]}

    result = await run_tool_loop(
        "q",
        step=_scripted_step([
            {"text": "", "tool_uses": [
                {"id": "a", "name": "des", "input": {}},
                {"id": "b", "name": "eco", "input": {}},
            ], "assistant_content": [], "input_tokens": 0, "output_tokens": 0},
            _final(),
        ]),
        dispatch=dispatch,
        tools=[],
        name_to_code={"des": "DES", "eco": "ECO"},
        categories={"DES": "equity", "ECO": "macro"},
    )
    statuses = {c.code: c.status for c in result.calls}
    assert statuses == {"DES": "empty", "ECO": "degraded"}


@pytest.mark.asyncio
async def test_model_error_ends_the_loop_with_step_error():
    async def step(messages, tools):
        raise RuntimeError("HTTP 500")

    async def dispatch(code, params):  # pragma: no cover
        return {}

    result = await run_tool_loop("q", step=step, dispatch=dispatch, tools=[],
                                 name_to_code={}, categories={})
    assert result.stop_reason == "step_error"
    assert "HTTP 500" in (result.error or "")
