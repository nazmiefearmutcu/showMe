"""SSE framing and provider stream parsing for ASK (no network)."""
from __future__ import annotations

import json

from showme.assistant.streaming import parse_anthropic_line, parse_openai_line, sse_frame, word_chunks


def test_sse_frame_has_event_and_single_line_json_data():
    frame = sse_frame("delta", {"text": "line one\nline two", "n": 2})
    lines = frame.split("\n")
    assert lines[0] == "event: delta"
    assert lines[1].startswith("data: ")
    assert json.loads(lines[1][len("data: "):]) == {"text": "line one\nline two", "n": 2}
    assert frame.endswith("\n\n")


def test_anthropic_text_delta_is_yielded():
    line = 'data: ' + json.dumps({"type": "content_block_delta", "index": 0,
                                   "delta": {"type": "text_delta", "text": "AAPL"}})
    assert parse_anthropic_line(line) == ("delta", "AAPL")


def test_anthropic_usage_events_are_parsed():
    start = 'data: ' + json.dumps({"type": "message_start",
                                   "message": {"usage": {"input_tokens": 321}}})
    end = 'data: ' + json.dumps({"type": "message_delta", "usage": {"output_tokens": 77}})
    assert parse_anthropic_line(start) == ("usage", {"input_tokens": 321, "output_tokens": 0})
    assert parse_anthropic_line(end) == ("usage", {"input_tokens": 0, "output_tokens": 77})


def test_anthropic_error_event_surfaces_message():
    line = 'data: ' + json.dumps({"type": "error", "error": {"message": "overloaded"}})
    assert parse_anthropic_line(line) == ("error", "overloaded")


def test_anthropic_non_text_lines_are_ignored():
    assert parse_anthropic_line("event: ping") is None
    assert parse_anthropic_line("") is None
    assert parse_anthropic_line("data: [DONE]") is None
    assert parse_anthropic_line("data: {not json") is None
    ping = 'data: ' + json.dumps({"type": "ping"})
    assert parse_anthropic_line(ping) is None


def test_openai_delta_and_usage_are_parsed():
    delta = 'data: ' + json.dumps({"choices": [{"delta": {"content": "Hi"}}]})
    usage = 'data: ' + json.dumps({"choices": [], "usage": {"prompt_tokens": 9, "completion_tokens": 4}})
    assert parse_openai_line(delta) == ("delta", "Hi")
    assert parse_openai_line(usage) == ("usage", {"input_tokens": 9, "output_tokens": 4})
    assert parse_openai_line("data: [DONE]") is None


def test_word_chunks_reassemble_the_original_text():
    text = "AAPL closed at 190 [1]. Volume was steady across the session today."
    pieces = list(word_chunks(text, size=3))
    assert len(pieces) > 1
    assert "".join(pieces).strip() == text


# ── Live activity: start events before completion (no network) ───────────────

from collections import deque  # noqa: E402
from types import SimpleNamespace  # noqa: E402

import pytest  # noqa: E402

from showme.agents import orchestrator as orch  # noqa: E402
from showme.assistant import service as svc  # noqa: E402
from showme.assistant.conversations import ConversationStore  # noqa: E402
from showme.assistant.service import AskStreamDeps, stream_answer  # noqa: E402
from showme.assistant.tool_loop import run_tool_loop  # noqa: E402
from showme.llm import CostLedger, Provider  # noqa: E402


def _tool_turn(name, params, tid):
    return {
        "text": "",
        "tool_uses": [{"id": tid, "name": name, "input": params}],
        "assistant_content": [{"type": "tool_use", "id": tid, "name": name, "input": params}],
        "input_tokens": 10,
        "output_tokens": 5,
    }


def _scripted(turns):
    queue = deque(turns)

    async def step(messages, tools):
        return queue.popleft()

    return step


@pytest.mark.asyncio
async def test_tool_loop_reports_start_before_complete_with_matching_seq():
    order: list[tuple[str, int, str]] = []

    async def dispatch(code, params):
        return {"rows": [{"symbol": "AAPL"}]}

    final = {"text": "ok [1].", "tool_uses": [], "assistant_content": [],
             "input_tokens": 1, "output_tokens": 1}
    await run_tool_loop(
        "q",
        step=_scripted([_tool_turn("des", {"symbol": "AAPL"}, "a"),
                        _tool_turn("des", {"symbol": "MSFT"}, "b"), final]),
        dispatch=dispatch,
        tools=[{"name": "des"}],
        name_to_code={"des": "DES"},
        categories={"DES": "equity"},
        on_event=lambda e: order.append((e["kind"], e["seq"], e.get("code") or e["record"].code)),
    )
    assert order == [
        ("start", 1, "DES"), ("complete", 1, "DES"),
        ("start", 2, "DES"), ("complete", 2, "DES"),
    ]


@pytest.mark.asyncio
async def test_tool_loop_start_carries_params_and_a_clock_stamp():
    seen: list[dict] = []

    async def dispatch(code, params):
        return {"rows": []}

    final = {"text": "", "tool_uses": [], "assistant_content": [], "input_tokens": 0, "output_tokens": 0}
    await run_tool_loop(
        "q",
        step=_scripted([_tool_turn("des", {"symbol": "X" * 500}, "a"), final]),
        dispatch=dispatch, tools=[{"name": "des"}], name_to_code={"des": "DES"},
        categories={"DES": "equity"}, on_event=seen.append,
    )
    start = seen[0]
    assert start["kind"] == "start"
    assert start["started_at"].endswith("+00:00")
    assert len(start["params"]["symbol"]) == 200 and start["params"]["symbol"].endswith("…")


@pytest.mark.asyncio
async def test_a_failing_observer_never_breaks_the_tool_loop():
    async def dispatch(code, params):
        return {"rows": [{"symbol": "AAPL"}]}

    def broken(_event):
        raise RuntimeError("observer down")

    final = {"text": "done", "tool_uses": [], "assistant_content": [], "input_tokens": 0, "output_tokens": 0}
    result = await run_tool_loop(
        "q", step=_scripted([_tool_turn("des", {}, "a"), final]), dispatch=dispatch,
        tools=[{"name": "des"}], name_to_code={"des": "DES"}, categories={"DES": "equity"},
        on_event=broken,
    )
    assert result.stop_reason == "final" and len(result.calls) == 1


def _stream_sdeps(tmp_path, ask_fn, **overrides):
    base = dict(
        ask_fn=ask_fn,
        providers=lambda: [],
        store=ConversationStore(tmp_path / "conv.sqlite"),
        ledger_factory=lambda: CostLedger(path=tmp_path / "ledger.json"),
        anthropic_key=lambda: "test-key",
        openai_key=lambda: "test-key",
    )
    base.update(overrides)
    return AskStreamDeps(**base)


def _plain_response():
    plan = SimpleNamespace(to_dict=lambda: {"intent": "scan", "action": "a", "agents": ["search"], "args": {}})
    return SimpleNamespace(plan=plan, search={"kind": "noop", "warnings": []},
                           narrative="(no summarizer requested)",
                           phases=[], warnings=[], cost_usd=0.0)


@pytest.mark.asyncio
async def test_stream_emits_running_frame_then_complete_with_the_same_n(tmp_path, monkeypatch):
    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _plain_response()

    turns = [
        _tool_turn("des", {"symbol": "AAPL"}, "x1"),
        {"text": "AAPL closed at 190.0 [1].", "tool_uses": [], "assistant_content": [],
         "input_tokens": 20, "output_tokens": 5},
    ]

    async def fake_step(**kwargs):
        return turns.pop(0)

    monkeypatch.setattr(svc, "anthropic_step", fake_step)

    async def dispatch(code, params):
        return {"rows": [{"symbol": "AAPL", "close": 190.0}], "fetched_at": "2026-11-29T10:00:00+00:00",
                "sources": ["fixture-feed"]}

    catalog = ([{"name": "des", "description": "DES", "input_schema": {"type": "object"}}],
               {"des": "DES"}, {"DES": "equity"})
    prov = Provider(name="anthropic", model="claude-haiku-4-5", call=None)
    sdeps = _stream_sdeps(tmp_path, ask_fn, providers=lambda: [prov], dispatch=dispatch,
                          catalog=lambda: catalog)
    events = [item async for item in stream_answer("price of AAPL", engine_deps=None,
                                                   sdeps=sdeps, mode="deep")]
    functions = [data for event, data in events if event == "function"]
    assert [f["status"] for f in functions] == ["running", "ok"]
    running, complete = functions
    assert running["n"] == complete["n"] == 1
    assert running["code"] == "DES" and running["origin"] == "tool"
    assert running["params"] == {"symbol": "AAPL"}
    assert running["started_at"]
    assert running["elapsed_ms"] is None and running["data_mode"] is None
    assert complete["elapsed_ms"] is not None and complete["rows"] == 1
    done = next(data for event, data in events if event == "done")
    assert [c["status"] for c in done["trace"]["calls"]] == ["ok"]
    assert done["trace"]["tool_calls"][0]["code"] == "DES"


@pytest.mark.asyncio
async def test_fanout_legs_report_a_start_event_each_in_leg_order(monkeypatch):
    async def fake_search(plan, deps):
        return {"kind": "ok", "code": plan.intent.upper(), "data": {"rows": [{"symbol": "A"}]}}

    monkeypatch.setattr(orch, "run_search", fake_search)
    seen: list[dict] = []
    token = orch.set_event_sink(seen.append)
    try:
        from showme.agents.planner import Plan

        result = await orch._fanout(Plan(intent="scan", action="x", agents=["fanout"], args={}), deps=None)
    finally:
        orch._EVENT_SINK.reset(token)
    starts = [e for e in seen if e["kind"] == "start"]
    assert [(e["seq"], e["code"]) for e in starts] == [(1, "PORTFOLIO"), (2, "SCAN"), (3, "NEWS")]
    assert all(e["origin"] == "planner" and e["started_at"] for e in starts)
    assert result["kind"] == "fanout"


def test_emit_event_is_a_no_op_without_a_sink_and_survives_a_broken_sink():
    orch.emit_event({"kind": "start"})  # no sink installed: nothing happens

    def broken(_event):
        raise RuntimeError("sink down")

    token = orch.set_event_sink(broken)
    try:
        orch.emit_event({"kind": "start"})  # must not raise
    finally:
        orch._EVENT_SINK.reset(token)
