"""Background ASK task budget: per-run meter, mid-run LLM gate and spend kept on cancel/fail (no network)."""
from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from showme.assistant import tasks as tk
from showme.assistant.service import TASK_CAP_MID_RUN_WARNING, stream_answer
from showme.assistant.tasks import TaskRunner, TaskStore
from showme.llm import CostEntry, CostLedger, Provider
from showme.run_budget import RunBudget, bound_budget, current_budget, note_spend, run_allows_llm

from test_ask_service import _ask_response, _collect, _des_search, _done, _sdeps


def _entry(usd: float) -> CostEntry:
    return CostEntry(ts="2026-11-30T10:00:00+00:00", provider="openai", model="gpt-test",
                     input_tokens=10, output_tokens=5, usd=usd, purpose="test")


def _store(tmp_path: Path) -> TaskStore:
    return TaskStore(tmp_path / "tasks.sqlite")


def _done_envelope() -> tuple[str, dict]:
    return ("done", {"answer": "ok", "method": "deterministic", "method_label": "x",
                     "method_reason": "lite", "provider": None, "model_used": None,
                     "cost_usd": 0.0, "warnings": [], "trace": {}, "generated_at": "t",
                     "elapsed_ms": 1.0, "evidence": []})


# ---------------------------------------------------------------- the meter

def test_budget_counts_spend_and_closes_at_the_ceiling():
    budget = RunBudget(0.25)
    assert budget.allows_llm() and budget.spent == 0.0
    budget.add(0.1)
    assert budget.allows_llm()
    budget.add(0.2)
    assert budget.spent == pytest.approx(0.3)
    assert not budget.allows_llm()


def test_budget_starts_from_spend_already_recorded_and_ignores_bad_amounts():
    budget = RunBudget(0.25, spent=0.24)
    assert budget.allows_llm()
    budget.add(-1.0)
    budget.add(0.0)
    assert budget.spent == pytest.approx(0.24)
    budget.add(0.01)
    assert not budget.allows_llm()


def test_spend_outside_a_bound_run_is_not_counted_anywhere():
    assert current_budget() is None
    note_spend(5.0)
    assert run_allows_llm() is True


def test_ledger_append_counts_against_the_bound_run_only(tmp_path):
    ledger = CostLedger(path=tmp_path / "ledger.json")
    budget = RunBudget(0.25)
    ledger.append(_entry(0.4))  # not bound: must not reach the budget
    assert budget.spent == 0.0
    with bound_budget(budget):
        ledger.append(_entry(0.1))
        assert budget.spent == pytest.approx(0.1)
        assert run_allows_llm() is True
        ledger.append(_entry(0.2))
        assert run_allows_llm() is False
    assert current_budget() is None
    assert budget.spent == pytest.approx(0.3)


# ---------------------------------------------------------------- runner settlement

@pytest.mark.asyncio
async def test_cancelled_run_keeps_the_spend_it_already_made(tmp_path):
    store = _store(tmp_path)
    never = asyncio.Event()
    ledger = CostLedger(path=tmp_path / "ledger.json")

    def pipeline(query, mode, session_id, context):
        async def gen():
            ledger.append(_entry(0.12))
            yield ("function", {"n": 1, "code": "DES", "origin": "tool", "status": "ok", "rows": 1,
                                "elapsed_ms": 1.0, "as_of": None, "params": {}})
            await never.wait()
            yield _done_envelope()

        return gen()

    runner = TaskRunner(store, pipeline=pipeline, missing_input=lambda q: None)
    task = runner.submit("deep question", mode="deep")
    await runner.start(task["id"], None)
    for _ in range(200):
        if store.get(task["id"])["progress_count"] > 0:
            break
        await asyncio.sleep(0.01)
    runner.cancel(task["id"])
    await runner.wait_idle(task["id"])
    rec = store.get(task["id"])
    assert rec["state"] == "cancelled"
    assert rec["cost_usd"] == pytest.approx(0.12)


@pytest.mark.asyncio
async def test_failed_run_keeps_the_spend_it_already_made(tmp_path):
    store = _store(tmp_path)
    ledger = CostLedger(path=tmp_path / "ledger.json")

    def pipeline(query, mode, session_id, context):
        async def gen():
            ledger.append(_entry(0.07))
            yield ("error", {"code": "ask_failed", "message": "model timed out"})

        return gen()

    runner = TaskRunner(store, pipeline=pipeline, missing_input=lambda q: None)
    task = runner.submit("deep question", mode="deep")
    await runner.start(task["id"], None)
    await runner.wait_idle(task["id"])
    rec = store.get(task["id"])
    assert rec["state"] == "failed"
    assert rec["cost_usd"] == pytest.approx(0.07)


@pytest.mark.asyncio
async def test_the_task_ceiling_is_visible_to_the_pipeline_mid_run(tmp_path):
    store = _store(tmp_path)
    ledger = CostLedger(path=tmp_path / "ledger.json")
    seen: list[bool] = []

    def pipeline(query, mode, session_id, context):
        async def gen():
            seen.append(run_allows_llm())
            ledger.append(_entry(0.3))
            seen.append(run_allows_llm())
            yield _done_envelope()

        return gen()

    runner = TaskRunner(store, pipeline=pipeline, missing_input=lambda q: None,
                        mode_for=lambda requested, spent: (requested, None))
    task = runner.submit("deep question", mode="deep")
    await runner.start(task["id"], None)
    await runner.wait_idle(task["id"])
    assert seen == [True, False]
    rec = store.get(task["id"])
    assert rec["state"] == "done"
    assert rec["cost_usd"] == pytest.approx(0.3)


@pytest.mark.asyncio
async def test_a_reply_run_starts_its_ceiling_from_the_spend_on_record(tmp_path):
    store = _store(tmp_path)
    task = store.create("q", mode="deep")
    store.transition(task["id"], "running")
    store.transition(task["id"], "needs_input", question="which symbol?")
    store.raise_cost(task["id"], 0.24)
    observed: list[bool] = []

    def pipeline(query, mode, session_id, context):
        async def gen():
            observed.append(run_allows_llm())
            yield _done_envelope()

        return gen()

    runner = TaskRunner(store, pipeline=pipeline, missing_input=lambda q: None,
                        mode_for=lambda requested, spent: (requested, None))
    await runner.reply(task["id"], "AAPL", None)
    await runner.wait_idle(task["id"])
    assert observed == [True]
    assert store.get(task["id"])["cost_usd"] == pytest.approx(0.24)


def test_store_raise_cost_never_lowers_the_total(tmp_path):
    store = _store(tmp_path)
    task = store.create("q", mode="deep")
    store.raise_cost(task["id"], 0.2)
    store.raise_cost(task["id"], 0.05)
    assert store.get(task["id"])["cost_usd"] == pytest.approx(0.2)


def test_task_cap_constant_matches_the_documented_quarter_dollar():
    assert tk.TASK_LLM_CAP_USD == pytest.approx(0.25)


# ---------------------------------------------------------------- the pipeline gate

@pytest.mark.asyncio
async def test_narration_is_skipped_once_the_task_ceiling_is_spent_mid_run(tmp_path):
    ledger = CostLedger(path=tmp_path / "ledger.json")
    narration_calls: list[dict] = []

    async def ask_fn(req, deps, *, use_llm_planner=True):
        assert use_llm_planner is True
        ledger.append(_entry(0.3))  # the planner spends past the task ceiling
        return _ask_response(search=_des_search())

    async def fake_openai(**kwargs):
        narration_calls.append(kwargs)
        yield ("delta", "should not run")

    prov = Provider(name="openai", model="gpt-test", call=None)
    sdeps = _sdeps(ask_fn, tmp_path, providers=lambda: [prov], stream_openai=fake_openai)
    with bound_budget(RunBudget(tk.TASK_LLM_CAP_USD)):
        events = await _collect(stream_answer("q", engine_deps=None, sdeps=sdeps, mode="deep"))
    done = _done(events)
    assert narration_calls == []
    assert done["method"] == "deterministic"
    assert done["method_reason"] == "cost_cap"
    assert TASK_CAP_MID_RUN_WARNING in done["warnings"]


@pytest.mark.asyncio
async def test_a_deep_ask_outside_a_task_is_not_limited_by_a_task_ceiling(tmp_path):
    ledger = CostLedger(path=tmp_path / "ledger.json")

    async def ask_fn(req, deps, *, use_llm_planner=True):
        ledger.append(_entry(5.0))
        return _ask_response(search=_des_search())

    prov = Provider(name="openai", model="gpt-test", call=None)
    events = await _collect(stream_answer("q", engine_deps=None,
                                          sdeps=_sdeps(ask_fn, tmp_path, providers=lambda: [prov]),
                                          mode="deep"))
    done = _done(events)
    assert TASK_CAP_MID_RUN_WARNING not in done["warnings"]


@pytest.mark.asyncio
async def test_a_spent_task_ceiling_blocks_the_planner_before_it_starts(tmp_path):
    flags: list[bool] = []

    async def ask_fn(req, deps, *, use_llm_planner=True):
        flags.append(use_llm_planner)
        return _ask_response(search=_des_search())

    prov = Provider(name="openai", model="gpt-test", call=None)
    with bound_budget(RunBudget(0.25, spent=0.25)):
        events = await _collect(stream_answer("q", engine_deps=None,
                                              sdeps=_sdeps(ask_fn, tmp_path, providers=lambda: [prov]),
                                              mode="deep"))
    assert flags == [False]
    assert _done(events)["method_reason"] == "cost_cap"
