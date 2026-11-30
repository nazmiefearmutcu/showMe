"""LLM-mode scheduled queries: key gate, daily cap, cost ledger, grounding and failure runs.

The executor, the model narrator, the cost ledger and the conversation store are
fakes; no network is touched and no key is read from the machine.
"""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

import pytest

import showme.engine.functions.equity.des  # noqa: F401 - registers the read-only code used by the agent
from showme.agents import schedule_llm, studio
from showme.agents.scheduler import StudioScheduler
from showme.assistant.conversations import ConversationStore
from showme.llm import CostEntry


class FakeLedger:
    def __init__(self, spent: float = 0.0) -> None:
        self.spent = spent
        self.entries: list[CostEntry] = []
        self.saves = 0

    def today_spend(self) -> float:
        return self.spent + sum(e.usd for e in self.entries)

    def append(self, entry: CostEntry) -> None:
        self.entries.append(entry)

    def save(self) -> None:
        self.saves += 1


def _provider(name: str = "anthropic") -> Any:
    return SimpleNamespace(name=name, model="claude-haiku-4-5", call=None)


@pytest.fixture()
def store(tmp_path, monkeypatch):
    import showme.agents.studio as mod

    fresh = studio.StudioStore(tmp_path / "agents" / "studio.json")
    monkeypatch.setattr(mod, "_store", fresh)
    return fresh


@pytest.fixture()
def conversations(tmp_path):
    return ConversationStore(tmp_path / "state" / "assistant_conversations.sqlite")


def _counting_executor():
    calls: list[str] = []

    async def executor(code, params):
        calls.append(code)
        return {"data": [{"x": 1}], "metadata": {"data_mode": "live"}}

    return executor, calls


def _llm_schedule(store, query: str = "Check the desk") -> dict[str, Any]:
    agent = store.save_agent({"name": "Desk", "functions": ["DES"]})
    return store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60, "query": query, "mode": "llm"})


def _scheduler(store, executor, conversations, *, providers=None, ledger=None, cap=1.0, narrator=None,
               providers_raises=False):
    def _providers():
        if providers_raises:
            raise AssertionError("the LLM gate must not be consulted for a deterministic schedule")
        return providers if providers is not None else []

    return StudioScheduler(
        store=store,
        executor=executor,
        conversations=conversations,
        providers_factory=_providers,
        ledger_factory=lambda: ledger if ledger is not None else FakeLedger(),
        cap_factory=lambda: cap,
        narrator=narrator,
    )


def test_mode_is_validated_and_defaults_to_deterministic(store):
    agent = store.save_agent({"name": "Desk", "functions": ["DES"]})
    default = store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60, "query": "q"})
    assert default["mode"] == "deterministic"
    llm = store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60, "query": "q", "mode": "llm"})
    assert llm["mode"] == "llm"
    with pytest.raises(studio.StudioError, match="mode must be deterministic or llm"):
        store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60, "query": "q", "mode": "gpt-all"})


def test_no_key_blocks_the_run_before_any_function_runs(store, conversations):
    sched = _llm_schedule(store)
    executor, calls = _counting_executor()
    scheduler = _scheduler(store, executor, conversations, providers=[])

    runs = asyncio.run(scheduler.run_due())

    assert calls == []
    assert len(runs) == 1
    run = runs[0]
    assert run["status"] == "blocked"
    assert run["block_reason"] == "no_llm_key"
    assert "No Anthropic or OpenAI key" in run["summary"]
    listed = store.list_schedules()[0]
    assert listed["run_count"] == 0
    assert listed["last_run_at"] is not None
    assert listed["conversation_id"] is None
    assert store.list_runs(sched["id"])[0]["status"] == "blocked"


def test_unsupported_provider_alone_is_treated_as_no_key(store, conversations):
    _llm_schedule(store)
    executor, calls = _counting_executor()
    scheduler = _scheduler(store, executor, conversations, providers=[_provider("openai_compatible")])

    runs = asyncio.run(scheduler.run_due())

    assert calls == []
    assert runs[0]["block_reason"] == "no_llm_key"


def test_daily_cap_exhausted_blocks_the_run_with_the_amounts(store, conversations):
    _llm_schedule(store)
    executor, calls = _counting_executor()
    scheduler = _scheduler(store, executor, conversations, providers=[_provider()],
                           ledger=FakeLedger(spent=1.25), cap=1.0)

    runs = asyncio.run(scheduler.run_due())

    assert calls == []
    assert runs[0]["status"] == "blocked"
    assert runs[0]["block_reason"] == "cost_cap"
    assert "1.2500 of 1.00 USD" in runs[0]["summary"]


def test_llm_run_is_narrated_grounded_and_charged_to_the_ledger(store, conversations):
    sched = _llm_schedule(store)
    executor, calls = _counting_executor()
    ledger = FakeLedger()
    seen: dict[str, Any] = {}

    async def narrator(system, user, provider):
        seen["system"] = system
        seen["user"] = user
        seen["provider"] = provider.name
        return "Desk data answered from live sources [1].", 1200, 300

    scheduler = _scheduler(store, executor, conversations, providers=[_provider()], ledger=ledger,
                           narrator=narrator)

    runs = asyncio.run(scheduler.run_due())

    assert calls == ["DES"]
    run = runs[0]
    assert run["status"] == "ok"
    assert run["method"] == "llm"
    assert run["model"] == "claude-haiku-4-5"
    assert run["provider"] == "anthropic"
    assert run["cost_usd"] > 0
    assert run["narrative"] == "Desk data answered from live sources [1]."
    assert run["summary"] == "Desk data answered from live sources [1]."
    # The model sees the question and the function evidence, and is told to cite it.
    assert "Question: Check the desk" in seen["user"]
    assert '"code":"DES"' in seen["user"]
    assert "[n]" in seen["system"] or "[1]" in seen["system"]
    # The cost is recorded under the schedule purpose and the ledger is saved.
    assert [e.purpose for e in ledger.entries] == [schedule_llm.PURPOSE]
    assert ledger.saves == 1
    # The saved conversation records the model and the cost for this turn.
    session = conversations.get_session(store.list_schedules()[0]["conversation_id"])
    answer = session["messages"][1]
    assert answer["meta"]["method"] == "llm"
    assert answer["meta"]["model"] == "claude-haiku-4-5"
    assert answer["meta"]["cost_usd"] > 0
    assert answer["content"].startswith("[ok] Desk data answered")
    assert store.list_schedules()[0]["run_count"] == 1
    assert sched["id"] == run["schedule_id"]


def test_ungrounded_model_text_falls_back_to_the_evidence_summary(store, conversations):
    _llm_schedule(store)
    executor, _calls = _counting_executor()

    async def narrator(system, user, provider):
        return "Revenue rose 999 percent overnight.", 10, 10

    scheduler = _scheduler(store, executor, conversations, providers=[_provider()], narrator=narrator)
    run = asyncio.run(scheduler.run_due())[0]

    assert run["status"] == "ok"
    assert run["method"] == "deterministic"
    assert run["narration_reason"] == "ungrounded"
    assert "narrative" not in run
    assert run["cost_usd"] > 0  # the paid call is still charged


def test_a_failed_model_call_is_an_error_run_that_keeps_the_function_trace(store, conversations):
    _llm_schedule(store)
    executor, calls = _counting_executor()

    async def narrator(system, user, provider):
        raise RuntimeError("upstream 503")

    scheduler = _scheduler(store, executor, conversations, providers=[_provider()], narrator=narrator)
    run = asyncio.run(scheduler.run_due())[0]

    assert calls == ["DES"]
    assert run["status"] == "error"
    assert run["method"] == "llm"
    assert run["narration_reason"].startswith("LLM call failed: upstream 503")
    assert run["summary"].startswith("LLM call failed")
    assert "Function results:" in run["summary"]
    assert run["answered"] == 1
    assert store.list_schedules()[0]["run_count"] == 1


def test_deterministic_schedules_never_consult_the_llm_gate(store, conversations):
    agent = store.save_agent({"name": "Desk", "functions": ["DES"]})
    store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60, "query": "Check AAPL"})
    executor, calls = _counting_executor()
    scheduler = _scheduler(store, executor, conversations, providers_raises=True)

    run = asyncio.run(scheduler.run_due())[0]

    assert calls == ["DES"]
    assert run["status"] == "ok"
    assert run["method"] == "deterministic"
    assert run["cost_usd"] == 0.0


def test_a_blocked_attempt_does_not_count_as_a_run(store):
    sched = _llm_schedule(store)
    entry = store.record_run({"schedule_id": sched["id"], "status": "blocked", "summary": "held",
                              "block_reason": "no_llm_key", "started_at": "2026-11-30T09:00:00+00:00"})
    assert entry["status"] == "blocked"
    listed = store.list_schedules()[0]
    assert listed["run_count"] == 0
    assert listed["last_run_at"] == "2026-11-30T09:00:00+00:00"
    assert listed["last_status"] == "blocked"
    assert listed["last_block_reason"] == "no_llm_key"
    store.record_run({"schedule_id": sched["id"], "status": "ok", "summary": "ran",
                      "started_at": "2026-11-30T10:00:00+00:00"})
    assert store.list_schedules()[0]["run_count"] == 1


def test_check_gate_orders_key_then_cap_and_picks_a_supported_provider():
    ledger = FakeLedger(spent=0.2)
    assert schedule_llm.check_gate([], ledger, 1.0).reason == "no_llm_key"
    assert schedule_llm.check_gate([_provider("openai_compatible")], ledger, 1.0).reason == "no_llm_key"
    capped = schedule_llm.check_gate([_provider("anthropic")], FakeLedger(spent=1.5), 1.0)
    assert capped.blocked and capped.reason == "cost_cap"
    open_gate = schedule_llm.check_gate([_provider("openai_compatible"), _provider("openai")], ledger, 1.0)
    assert not open_gate.blocked
    assert open_gate.provider.name == "openai"
    assert open_gate.spent_usd == pytest.approx(0.2)


def test_settings_that_cannot_be_read_hold_the_llm_run_visibly(store, conversations):
    _llm_schedule(store)
    executor, calls = _counting_executor()

    def broken_providers():
        raise OSError("settings file is locked")

    scheduler = StudioScheduler(store=store, executor=executor, conversations=conversations,
                                providers_factory=broken_providers, ledger_factory=FakeLedger,
                                cap_factory=lambda: 1.0)
    run = asyncio.run(scheduler.run_due())[0]

    assert calls == []
    assert run["status"] == "blocked"
    assert run["block_reason"] == "llm_unavailable"
    assert "settings file is locked" in run["summary"]


def test_a_provider_error_event_is_a_failed_model_call_not_an_empty_answer(monkeypatch, store, conversations):
    """The default narrator must raise on a provider ``error`` event: silently dropping it
    would fall back to the evidence summary and report an ok LLM run."""
    from showme.assistant import streaming

    async def failing_stream(**_kwargs):
        yield ("error", "overloaded_error")

    monkeypatch.setattr(streaming, "stream_anthropic_text", failing_stream)
    monkeypatch.setattr(schedule_llm, "_key_for", lambda _name: "test-key")

    with pytest.raises(RuntimeError, match="overloaded_error"):
        asyncio.run(schedule_llm.default_narrator("system", "user", _provider()))

    _llm_schedule(store)
    executor, calls = _counting_executor()
    scheduler = _scheduler(store, executor, conversations, providers=[_provider()])
    run = asyncio.run(scheduler.run_due())[0]

    assert calls == ["DES"]
    assert run["status"] == "error"
    assert run["method"] == "llm"
    assert run["narration_reason"].startswith("LLM call failed: overloaded_error")


def test_a_sentence_without_a_citation_is_dropped_even_with_no_figures():
    # Regression: a figure-free sentence used to pass the number check with no [n] marker.
    payload = '{"evidence":[{"n":1,"code":"DES","rows":1}]}'
    clean, dropped = schedule_llm.cited_grounded_text(
        "The desk looks strong this week. It stayed calm [1].", payload, {1})
    assert clean == "It stayed calm [1]."
    assert dropped == 1


def test_a_citation_that_names_no_evidence_item_drops_the_sentence():
    payload = '{"evidence":[{"n":1,"code":"DES","rows":1}]}'
    clean, dropped = schedule_llm.cited_grounded_text("It stayed calm [7].", payload, {1})
    assert clean == ""
    assert dropped == 1


def test_uncited_model_prose_falls_back_to_the_evidence_summary(store, conversations):
    _llm_schedule(store)
    executor, _calls = _counting_executor()

    async def narrator(system, user, provider):
        return "The desk looks strong this week.", 10, 10

    scheduler = _scheduler(store, executor, conversations, providers=[_provider()], narrator=narrator)
    run = asyncio.run(scheduler.run_due())[0]

    assert run["method"] == "deterministic"
    assert run["narration_reason"] == "ungrounded"
    assert "narrative" not in run
