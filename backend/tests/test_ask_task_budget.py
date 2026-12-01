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


# ---------------------------------------------------------------- calls in flight (reservations)

def test_a_call_whose_estimate_does_not_fit_is_refused_before_it_is_sent():
    from showme.run_budget import BudgetExhausted, reserve_call

    sent: list[str] = []
    with bound_budget(RunBudget(0.25, spent=0.2)):
        with pytest.raises(BudgetExhausted):
            with reserve_call(0.1):
                sent.append("model call")
    assert sent == []


def test_a_call_in_flight_holds_its_estimate_against_the_ceiling():
    from showme.run_budget import BudgetExhausted, reserve_call

    budget = RunBudget(0.25)
    with bound_budget(budget):
        with reserve_call(0.2):
            assert budget.reserved == pytest.approx(0.2)
            assert run_allows_llm() is True  # 0.2 held, 0.05 left
            with pytest.raises(BudgetExhausted):
                with reserve_call(0.1):
                    pass
            # a second call that fits in the remaining headroom is allowed
            with reserve_call(0.04):
                pass
    assert budget.reserved == pytest.approx(0.0)
    assert budget.spent == pytest.approx(0.0)


def test_reservation_is_released_when_the_call_returns_and_the_real_cost_is_ledgered(tmp_path):
    from showme.run_budget import reserve_call

    ledger = CostLedger(path=tmp_path / "ledger.json")
    budget = RunBudget(0.25)
    with bound_budget(budget):
        with reserve_call(0.2):
            pass
        assert budget.reserved == pytest.approx(0.0)
        ledger.append(_entry(0.03))  # the actual cost of the finished call
        with reserve_call(0.2):  # fits again, because nothing is held any more
            pass
    assert budget.spent == pytest.approx(0.03)


def test_reservation_is_released_even_when_the_call_raises():
    from showme.run_budget import reserve_call

    budget = RunBudget(0.25)
    with bound_budget(budget):
        with pytest.raises(RuntimeError):
            with reserve_call(0.2):
                raise RuntimeError("provider timeout")
    assert budget.reserved == pytest.approx(0.0)


def test_reserve_call_outside_a_run_is_free():
    from showme.run_budget import reserve_call

    with reserve_call(999.0):
        pass
    assert current_budget() is None


def test_the_call_estimate_is_conservative_and_grows_with_the_payload():
    from showme.llm import cost_for, estimate_call_usd

    small = estimate_call_usd("anthropic", "claude-haiku-4-5", 1_000)
    large = estimate_call_usd("anthropic", "claude-haiku-4-5", 50_000)
    assert 0 < small < large
    # real input is usually fewer tokens than chars / 2; the estimate must not undercut a 3-chars-per-token call
    assert estimate_call_usd("anthropic", "claude-haiku-4-5", 3_000, 700) >= cost_for(
        "anthropic", "claude-haiku-4-5", 1_000, 700)


@pytest.mark.asyncio
async def test_the_planner_model_call_is_not_sent_when_it_would_pass_the_task_ceiling(tmp_path, monkeypatch):
    import showme.llm as llm_mod
    from showme.llm import CostLedger, LlmPlannerError, Provider, llm_plan_for

    monkeypatch.setattr(llm_mod, "daily_cap_usd", lambda: 100.0)
    calls: list[dict] = []

    async def call(envelope):
        calls.append(envelope)
        return {"plan_json": "{}", "input_tokens": 1, "output_tokens": 1}

    prov = Provider(name="anthropic", model="claude-haiku-4-5", call=call)
    with bound_budget(RunBudget(0.25, spent=0.2499)):
        with pytest.raises(LlmPlannerError):
            await llm_plan_for("price of AAPL", providers=[prov],
                               ledger=CostLedger(path=tmp_path / "ledger.json"))
    assert calls == []


@pytest.mark.asyncio
async def test_the_tool_loop_stops_before_a_turn_that_would_pass_the_ceiling():
    from showme.assistant.tool_loop import run_tool_loop

    sent: list[int] = []
    usage: list[tuple[int, int]] = []

    async def step(messages, tools):
        sent.append(len(messages))
        return {"text": "final", "tool_uses": [], "input_tokens": 10, "output_tokens": 5}

    async def dispatch(code, params):
        raise AssertionError("no tool should run")

    with bound_budget(RunBudget(0.25)):
        refused = await run_tool_loop("q", step=step, dispatch=dispatch, tools=[], name_to_code={},
                                      estimate_step=lambda m, t: 0.3)
    assert refused.stop_reason == "budget"
    assert sent == []

    with bound_budget(RunBudget(0.25)):
        done = await run_tool_loop("q", step=step, dispatch=dispatch, tools=[], name_to_code={},
                                   estimate_step=lambda m, t: 0.01,
                                   on_usage=lambda i, o: usage.append((i, o)))
    assert done.stop_reason == "final"
    assert usage == [(10, 5)]
    assert sent == [1]


# ---------------------------------------------------------------- spend that arrives after the run

def test_spend_added_after_the_run_settled_is_still_kept_on_the_task(tmp_path):
    store = _store(tmp_path)
    task = store.create("deep question", mode="deep")
    runner = TaskRunner(store, pipeline=lambda *a, **k: None, missing_input=lambda q: None)
    budget = runner._budget_for(task["id"])
    budget.add(0.1)  # a worker thread finishing a call while the run is already settled
    runner._settle(task["id"], budget)
    budget.add(0.05)  # late arrival after settlement
    assert store.get(task["id"])["cost_usd"] == pytest.approx(0.15)


def test_budget_on_change_reports_the_cumulative_total():
    seen: list[float] = []
    budget = RunBudget(0.25, spent=0.1, on_change=seen.append)
    budget.add(0.05)
    budget.add(0.02)
    assert seen == [pytest.approx(0.15), pytest.approx(0.17)]


def test_a_failing_spend_writer_never_breaks_a_model_call():
    def broken(total: float) -> None:
        raise OSError("disk full")

    budget = RunBudget(0.25, on_change=broken)
    budget.add(0.05)
    assert budget.spent == pytest.approx(0.05)


@pytest.mark.asyncio
async def test_planner_reservation_is_priced_from_the_configured_output_limit(tmp_path, monkeypatch):
    """A planner whose transport may emit 8192 output tokens must reserve for 8192, not the 1024 default."""
    import showme.llm as llm_mod
    from showme.llm import CostLedger, LlmPlannerError, Provider, llm_plan_for

    monkeypatch.setattr(llm_mod, "daily_cap_usd", lambda: 100.0)
    calls: list[dict] = []

    async def call(envelope):
        calls.append(envelope)
        return {"plan_json": "{}", "input_tokens": 1, "output_tokens": 1}

    # Headroom 0.02 USD: a 1024-token reservation fits (about 0.006), an 8192-token one does not (about 0.042).
    spent = tk.TASK_LLM_CAP_USD - 0.02
    wide = Provider(name="anthropic", model="claude-haiku-4-5", call=call, max_output_tokens=8192)
    with bound_budget(RunBudget(tk.TASK_LLM_CAP_USD, spent=spent)):
        with pytest.raises(LlmPlannerError):
            await llm_plan_for("price of AAPL", providers=[wide],
                               ledger=CostLedger(path=tmp_path / "wide.json"))
    assert calls == []

    narrow = Provider(name="anthropic", model="claude-haiku-4-5", call=call)
    with bound_budget(RunBudget(tk.TASK_LLM_CAP_USD, spent=spent)):
        with pytest.raises(LlmPlannerError):  # the stub returns an unparseable plan; the call itself was sent
            await llm_plan_for("price of AAPL", providers=[narrow],
                               ledger=CostLedger(path=tmp_path / "narrow.json"))
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_cancelled_narration_keeps_the_tokens_it_received(tmp_path):
    from showme.llm import cost_for

    ledger = CostLedger(path=tmp_path / "ledger.json")
    started = asyncio.Event()

    async def fake_openai(**kwargs):
        yield ("usage", {"input_tokens": 100, "output_tokens": 5})
        started.set()
        await asyncio.Event().wait()  # the stream stays open until the run is cancelled
        yield ("delta", "never")

    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _ask_response(search=_des_search())

    prov = Provider(name="openai", model="gpt-test", call=None)
    sdeps = _sdeps(ask_fn, tmp_path, providers=lambda: [prov], stream_openai=fake_openai, ledger_factory=lambda: ledger)
    budget = RunBudget(tk.TASK_LLM_CAP_USD)
    with bound_budget(budget):
        task = asyncio.create_task(_collect(stream_answer("q", engine_deps=None, sdeps=sdeps, mode="deep")))
        await asyncio.wait_for(started.wait(), timeout=5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    expected = cost_for("openai", "gpt-test", 100, 5)
    assert budget.spent == pytest.approx(expected)
    assert ledger.entries[-1].purpose == "ask_narration"


@pytest.mark.asyncio
async def test_cancelled_narration_before_any_usage_keeps_the_reserved_estimate(tmp_path):
    ledger = CostLedger(path=tmp_path / "ledger.json")
    started = asyncio.Event()

    async def fake_openai(**kwargs):
        started.set()
        await asyncio.Event().wait()
        yield ("delta", "never")

    async def ask_fn(req, deps, *, use_llm_planner=True):
        return _ask_response(search=_des_search())

    prov = Provider(name="openai", model="gpt-test", call=None)
    sdeps = _sdeps(ask_fn, tmp_path, providers=lambda: [prov], stream_openai=fake_openai, ledger_factory=lambda: ledger)
    budget = RunBudget(tk.TASK_LLM_CAP_USD)
    with bound_budget(budget):
        task = asyncio.create_task(_collect(stream_answer("q", engine_deps=None, sdeps=sdeps, mode="deep")))
        await asyncio.wait_for(started.wait(), timeout=5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert budget.spent > 0.0
    assert ledger.entries[-1].purpose == "ask_narration"
