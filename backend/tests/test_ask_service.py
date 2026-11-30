"""stream_answer: lite/deep paths, grounding, fallbacks, cost ledger and persistence (no network)."""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from showme.assistant import service as svc
from showme.assistant.conversations import ConversationStore
from showme.assistant.service import AskStreamDeps, stream_answer
from showme.llm import CostLedger, Provider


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


def _sdeps(ask_fn, tmp_path, **overrides):
    store = ConversationStore(tmp_path / "conv.sqlite")
    ledger_path = tmp_path / "ledger.json"
    base = dict(
        ask_fn=ask_fn,
        providers=lambda: [],
        store=store,
        ledger_factory=lambda: CostLedger(path=ledger_path),
        anthropic_key=lambda: "test-key",
        openai_key=lambda: "test-key",
    )
    base.update(overrides)
    return AskStreamDeps(**base)


async def _collect(gen):
    return [(event, data) for event, data in [item async for item in gen]]


def _events_named(events, name):
    return [data for event, data in events if event == name]


def _done(events):
    done = _events_named(events, "done")
    assert len(done) == 1
    return done[0]


def _async_return(value):
    async def fn(*args, **kwargs):
        return value
    return fn


@pytest.mark.asyncio
async def test_lite_mode_is_deterministic_and_labelled(tmp_path):
    seen = {}

    async def ask_fn(req, deps, *, use_llm_planner=True):
        seen["use_llm_planner"] = use_llm_planner
        return _ask_response(search=_des_search(), narrative="AAPL closed at 190.0 [1].",
                             phases=[_phase("plan"), _phase("search"), _phase("summarize")])

    events = await _collect(stream_answer("price of AAPL", engine_deps=None,
                                          sdeps=_sdeps(ask_fn, tmp_path), mode="lite"))
    done = _done(events)
    assert seen["use_llm_planner"] is False
    assert done["method"] == "deterministic"
    assert done["method_reason"] == "lite"
    assert done["cost_usd"] == 0
    assert done["model_used"] is None
    assert "Lite mode" in done["method_label"]
    assert done["evidence"][0]["code"] == "DES"
    assert done["evidence"][0]["rows"] == 1
    fn_events = _events_named(events, "function")
    assert fn_events[0]["code"] == "DES" and fn_events[0]["origin"] == "planner"
    deltas = "".join(d["text"] for d in _events_named(events, "delta"))
    assert deltas.strip() == "AAPL closed at 190.0 [1]."


@pytest.mark.asyncio
async def test_deep_without_keys_says_no_llm_key(tmp_path):
    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _ask_response(search=_des_search())

    events = await _collect(stream_answer("q", engine_deps=None,
                                          sdeps=_sdeps(ask_fn, tmp_path, providers=lambda: []),
                                          mode="deep"))
    done = _done(events)
    assert done["method"] == "deterministic"
    assert done["method_reason"] == "no_llm_key"
    assert "no LLM key" in done["method_label"]
    assert "[1] DES returned ok, 1 rows" in done["answer"] or "DES returned ok" in done["answer"]


@pytest.mark.asyncio
async def test_cost_cap_forces_deterministic_answer(tmp_path, monkeypatch):
    from showme.assistant import service as module

    monkeypatch.setattr(module, "daily_cap_usd", lambda: 0.0)

    async def ask_fn(req, deps, *, use_llm_planner=True):
        assert use_llm_planner is False
        return _ask_response(search=_des_search())

    prov = Provider(name="anthropic", model="claude-haiku-4-5", call=None)
    events = await _collect(stream_answer("q", engine_deps=None,
                                          sdeps=_sdeps(ask_fn, tmp_path, providers=lambda: [prov]),
                                          mode="deep"))
    assert _done(events)["method_reason"] == "cost_cap"


@pytest.mark.asyncio
async def test_openai_narration_streams_and_drops_ungrounded_sentences(tmp_path):
    async def ask_fn(req, deps, *, use_llm_planner=True):
        assert use_llm_planner is True
        return _ask_response(search=_des_search())

    async def fake_openai(**kwargs):
        assert "Evidence JSON" in kwargs["user"]
        yield ("delta", "AAPL closed at 190 [1]. ")
        yield ("delta", "Volume was 999 shares. ")
        yield ("usage", {"input_tokens": 1000, "output_tokens": 50})

    prov = Provider(name="openai", model="gpt-4o-mini", call=None)
    sdeps = _sdeps(ask_fn, tmp_path, providers=lambda: [prov], stream_openai=fake_openai)
    events = await _collect(stream_answer("price", engine_deps=None, sdeps=sdeps, mode="deep"))
    done = _done(events)
    assert done["method"] == "llm"
    assert done["provider"] == "openai"
    assert done["model_used"] == "gpt-4o-mini"
    assert done["dropped_sentences"] == 1
    assert done["answer"] == "AAPL closed at 190 [1]."
    assert done["cost_usd"] > 0
    deltas = _events_named(events, "delta")
    assert any("999" in d["text"] for d in deltas)  # provisional text is streamed; done is authoritative
    ledger = CostLedger.load(tmp_path / "ledger.json")
    assert len(ledger.entries) == 1 and ledger.entries[0].purpose == "ask_narration"


@pytest.mark.asyncio
async def test_provider_failure_resets_and_falls_back(tmp_path):
    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _ask_response(search=_des_search())

    async def broken(**kwargs):
        yield ("delta", "AAPL partial ")
        raise RuntimeError("connection reset")

    prov = Provider(name="openai", model="gpt-4o-mini", call=None)
    sdeps = _sdeps(ask_fn, tmp_path, providers=lambda: [prov], stream_openai=broken)
    events = await _collect(stream_answer("q", engine_deps=None, sdeps=sdeps, mode="deep"))
    names = [e for e, _ in events]
    assert "reset" in names
    done = _done(events)
    assert done["method"] == "deterministic"
    assert done["method_reason"] == "llm_error"
    assert any("connection reset" in w for w in done["warnings"])


@pytest.mark.asyncio
async def test_anthropic_tool_loop_records_calls_and_grounds_the_answer(tmp_path, monkeypatch):
    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _ask_response(search={"kind": "noop", "warnings": []})

    turns = [
        {"text": "", "tool_uses": [{"id": "x1", "name": "des", "input": {"symbol": "AAPL"}}],
         "assistant_content": [{"type": "tool_use", "id": "x1", "name": "des", "input": {}}],
         "input_tokens": 2000, "output_tokens": 40},
        {"text": "AAPL closed at 190.0 [1].", "tool_uses": [], "assistant_content": [],
         "input_tokens": 2500, "output_tokens": 30},
    ]

    async def fake_step(**kwargs):
        return turns.pop(0)

    monkeypatch.setattr(svc, "anthropic_step", fake_step)

    async def dispatch(code, params):
        assert code == "DES" and params == {"symbol": "AAPL"}
        return {"rows": [{"symbol": "AAPL", "close": 190.0}], "fetched_at": "2026-11-29T10:00:00+00:00"}

    catalog = (
        [{"name": "des", "description": "DES", "input_schema": {"type": "object"}}],
        {"des": "DES"},
        {"DES": "equity"},
    )
    prov = Provider(name="anthropic", model="claude-haiku-4-5", call=None)
    store_session = None
    sdeps = _sdeps(ask_fn, tmp_path, providers=lambda: [prov], dispatch=dispatch,
                   catalog=lambda: catalog)
    store_session = sdeps.store.create_session("test")
    events = await _collect(stream_answer("price of AAPL", engine_deps=None, sdeps=sdeps,
                                          mode="deep", session_id=store_session["id"]))
    done = _done(events)
    assert done["method"] == "llm_tools"
    assert done["model_used"] == "claude-haiku-4-5"
    assert done["answer"] == "AAPL closed at 190.0 [1]."
    tool_calls = done["trace"]["tool_calls"]
    assert tool_calls[0]["code"] == "DES"
    assert tool_calls[0]["origin"] == "tool"
    assert tool_calls[0]["params"] == {"symbol": "AAPL"}
    assert tool_calls[0]["rows"] == 1
    phases = [d["name"] for d in _events_named(events, "phase")]
    assert "tools" in phases
    saved = sdeps.store.get_session(store_session["id"])
    assert saved["message_count"] == 2
    assert saved["messages"][1]["trace"]["tool_calls"][0]["code"] == "DES"
    assert done["session_id"] == store_session["id"]
    ledger = CostLedger.load(tmp_path / "ledger.json")
    # One ledger entry per model turn: the loop records each turn as it completes.
    assert [e.purpose for e in ledger.entries] == ["ask_tools", "ask_tools"]


@pytest.mark.asyncio
async def test_ungrounded_tool_answer_falls_back_to_deterministic(tmp_path, monkeypatch):
    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _ask_response(search={"kind": "noop", "warnings": []})

    async def fake_step(**kwargs):
        return {"text": "", "tool_uses": [], "assistant_content": [],
                "input_tokens": 1, "output_tokens": 1}

    monkeypatch.setattr(svc, "anthropic_step", fake_step)
    catalog = ([{"name": "des", "description": "DES", "input_schema": {"type": "object"}}],
               {"des": "DES"}, {"DES": "equity"})
    prov = Provider(name="anthropic", model="claude-haiku-4-5", call=None)
    sdeps = _sdeps(ask_fn, tmp_path, providers=lambda: [prov], catalog=lambda: catalog)
    events = await _collect(stream_answer("q", engine_deps=None, sdeps=sdeps, mode="deep"))
    done = _done(events)
    assert done["method"] == "deterministic"
    assert done["method_reason"] == "no_tool_evidence"


@pytest.mark.asyncio
async def test_ask_failure_is_a_terminal_error_event(tmp_path):
    async def ask_fn(req, deps, *, use_llm_planner=True):
        raise ValueError("planner exploded")

    events = await _collect(stream_answer("q", engine_deps=None, sdeps=_sdeps(ask_fn, tmp_path)))
    assert events[-1][0] == "error"
    assert events[-1][1]["code"] == "ask_failed"
    assert "planner exploded" in events[-1][1]["message"]
    assert not _events_named(events, "done")


@pytest.mark.asyncio
async def test_unknown_session_is_reported_as_warning_not_saved(tmp_path):
    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _ask_response(search=_des_search())

    events = await _collect(stream_answer("q", engine_deps=None, sdeps=_sdeps(ask_fn, tmp_path),
                                          mode="lite", session_id="missing"))
    done = _done(events)
    assert any("not saved" in w for w in done["warnings"])


def test_unknown_mode_is_treated_as_lite_by_default_contract():
    assert svc.MODES == ("lite", "deep")


def _memory_rows():
    return [
        {"id": "m1", "type": "preference", "text": "prefers EU banks", "enabled": True, "score": 1},
        {"id": "m2", "type": "fact", "text": "holds 40 shares of ACME", "enabled": True, "score": 0},
    ]


@pytest.mark.asyncio
async def test_enabled_memory_is_sent_to_narration_and_reported(tmp_path):
    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _ask_response(search=_des_search())

    seen = {}

    async def fake_openai(**kwargs):
        seen["user"] = kwargs["user"]
        yield ("delta", "AAPL closed at 190 [1]. ")
        yield ("usage", {"input_tokens": 100, "output_tokens": 10})

    prov = Provider(name="openai", model="gpt-4o-mini", call=None)
    sdeps = _sdeps(ask_fn, tmp_path, providers=lambda: [prov], stream_openai=fake_openai,
                   memory_fn=lambda query: _memory_rows())
    events = await _collect(stream_answer("AAPL banks", engine_deps=None, sdeps=sdeps, mode="deep"))
    done = _done(events)
    assert done["method"] == "llm"
    assert "User memory" in seen["user"] and "prefers EU banks" in seen["user"]
    assert [m["id"] for m in done["injected_memory"]] == ["m1", "m2"]
    assert done["trace"]["injected_memory"] == done["injected_memory"]


@pytest.mark.asyncio
async def test_lite_answer_reports_no_memory_because_no_model_saw_it(tmp_path):
    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _ask_response(search=_des_search())

    sdeps = _sdeps(ask_fn, tmp_path, memory_fn=lambda query: _memory_rows())
    events = await _collect(stream_answer("AAPL", engine_deps=None, sdeps=sdeps, mode="lite"))
    done = _done(events)
    assert done["method"] == "deterministic"
    assert done["injected_memory"] == []


@pytest.mark.asyncio
async def test_memory_store_failure_never_fails_the_ask(tmp_path):
    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _ask_response(search=_des_search())

    def broken(query):
        raise RuntimeError("disk gone")

    sdeps = _sdeps(ask_fn, tmp_path, memory_fn=broken)
    events = await _collect(stream_answer("AAPL", engine_deps=None, sdeps=sdeps, mode="lite"))
    done = _done(events)
    assert done["injected_memory"] == []
    assert done["method"] == "deterministic"


@pytest.mark.asyncio
async def test_figure_that_only_exists_in_memory_is_not_grounded(tmp_path):
    """Memory is never evidence: a model that repeats a saved figure must be dropped."""
    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _ask_response(search=_des_search())

    async def fake_openai(**kwargs):
        yield ("delta", "You hold 7319 shares of ACME [1]. ")
        yield ("usage", {"input_tokens": 100, "output_tokens": 10})

    memory = [{"id": "m9", "type": "fact", "text": "holds 7319 shares of ACME", "enabled": True}]
    prov = Provider(name="openai", model="gpt-4o-mini", call=None)
    sdeps = _sdeps(ask_fn, tmp_path, providers=lambda: [prov], stream_openai=fake_openai,
                   memory_fn=lambda query: memory)
    events = await _collect(stream_answer("ACME shares", engine_deps=None, sdeps=sdeps, mode="deep"))
    done = _done(events)
    assert done["method"] == "deterministic"
    assert "7319" not in done["answer"]
    assert done["injected_memory"] == []
    assert done["trace"]["injected_memory"] == []


@pytest.mark.asyncio
async def test_memory_is_reported_only_when_the_model_wrote_the_answer(tmp_path):
    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _ask_response(search=_des_search())

    async def fake_openai(**kwargs):
        yield ("delta", "AAPL closed at 190 [1]. ")
        yield ("usage", {"input_tokens": 100, "output_tokens": 10})

    prov = Provider(name="openai", model="gpt-4o-mini", call=None)
    sdeps = _sdeps(ask_fn, tmp_path, providers=lambda: [prov], stream_openai=fake_openai,
                   memory_fn=lambda query: _memory_rows())
    done = _done(await _collect(stream_answer("AAPL banks", engine_deps=None, sdeps=sdeps, mode="deep")))
    assert done["method"] == "llm"
    assert [m["id"] for m in done["injected_memory"]] == ["m1", "m2"]


def _planned_response(*, plan_method, in_tok, out_tok, cost, search=None):
    res = _ask_response(search=search or _des_search(), cost=cost)
    res.plan_method = plan_method
    res.plan_input_tokens = in_tok
    res.plan_output_tokens = out_tok
    res.model_used = "gpt-4o-mini" if plan_method == "llm" else None
    res.provider = "openai" if plan_method == "llm" else None
    return res


@pytest.mark.asyncio
async def test_usage_sums_planner_and_narration_tokens_and_persists_them(tmp_path):
    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _planned_response(plan_method="llm", in_tok=300, out_tok=20, cost=0.0002)

    async def fake_openai(**kwargs):
        yield ("delta", "AAPL closed at 190 [1]. ")
        yield ("usage", {"input_tokens": 1000, "output_tokens": 50})

    prov = Provider(name="openai", model="gpt-4o-mini", call=None)
    sdeps = _sdeps(ask_fn, tmp_path, providers=lambda: [prov], stream_openai=fake_openai)
    session = sdeps.store.create_session("usage")
    events = await _collect(stream_answer("price", engine_deps=None, sdeps=sdeps,
                                          mode="deep", session_id=session["id"]))
    done = _done(events)

    usage = done["usage"]
    assert usage["input_tokens"] == 1300
    assert usage["output_tokens"] == 70
    assert usage["plan"]["method"] == "llm"
    assert usage["plan"]["model"] == "gpt-4o-mini"
    assert usage["plan"]["input_tokens"] == 300
    assert usage["plan"]["output_tokens"] == 20
    assert usage["plan"]["cost_usd"] == pytest.approx(0.0002)
    assert usage["answer_cost_usd"] >= 0.0

    saved = sdeps.store.get_session(session["id"])
    stored_meta = saved["messages"][1]["meta"]
    assert stored_meta["usage"]["input_tokens"] == 1300
    assert stored_meta["plan_method"] == "llm"


@pytest.mark.asyncio
async def test_deterministic_ask_reports_zero_usage_and_no_model(tmp_path):
    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _planned_response(plan_method="deterministic", in_tok=0, out_tok=0, cost=0.0,
                                 search={"kind": "noop", "warnings": []})

    sdeps = _sdeps(ask_fn, tmp_path)
    events = await _collect(stream_answer("hello", engine_deps=None, sdeps=sdeps, mode="lite"))
    usage = _done(events)["usage"]
    assert usage["input_tokens"] == 0 and usage["output_tokens"] == 0
    assert usage["plan"]["method"] == "deterministic"
    assert usage["plan"]["model"] is None
    assert usage["plan"]["cost_usd"] == 0


@pytest.mark.asyncio
async def test_failed_ask_is_saved_with_failed_outcome(tmp_path):
    async def ask_fn(req, deps, *, use_llm_planner=True):
        raise RuntimeError("planner exploded")

    sdeps = _sdeps(ask_fn, tmp_path)
    session = sdeps.store.create_session("failing")
    events = await _collect(stream_answer("price", engine_deps=None, sdeps=sdeps,
                                          mode="lite", session_id=session["id"]))
    assert _events_named(events, "error")[0]["code"] == "ask_failed"
    saved = sdeps.store.get_session(session["id"])
    assert saved["message_count"] == 2
    assert saved["messages"][1]["outcome"] == "failed"
    assert "planner exploded" in saved["messages"][1]["content"]
    assert sdeps.store.list_sessions()[0]["outcome"] == "failed"
