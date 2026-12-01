"""Background ASK tasks: state machine, runner controls, budget and routes (no network, fake pipeline)."""
from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from showme.assistant import tasks as tk
from showme.assistant.tasks import (
    ACTIVE_STATES,
    STATES,
    TERMINAL_STATES,
    TRANSITIONS,
    InvalidTransition,
    TaskNotFound,
    TaskRunner,
    TaskStore,
    allowed_actions,
    can_transition,
    llm_mode_for,
    missing_input_question,
    summarize_envelope,
)


def _store(tmp_path: Path) -> TaskStore:
    return TaskStore(tmp_path / "tasks.sqlite")


def _fn_event(code: str = "DES", rows: int = 1) -> tuple[str, dict]:
    return ("function", {"n": 1, "code": code, "origin": "planner", "status": "ok", "rows": rows,
                         "elapsed_ms": 4.0, "as_of": "2026-11-29T10:00:00+00:00", "params": {"x": 1}})


def _done_event(answer: str = "AAPL closed at 190.0 [1].", cost: float = 0.0) -> tuple[str, dict]:
    return ("done", {
        "answer": answer, "method": "deterministic", "method_label": "Deterministic answer",
        "method_reason": "lite", "provider": None, "model_used": None, "cost_usd": cost,
        "warnings": [], "trace": {"calls": [{"code": "DES"}], "guard": []}, "generated_at": "t",
        "elapsed_ms": 9.0, "evidence": [],
    })


def _pipeline_of(*events, record: list | None = None):
    def pipeline(query, mode, session_id, context):
        if record is not None:
            record.append({"query": query, "mode": mode, "session_id": session_id})

        async def gen():
            for event in events:
                yield event

        return gen()

    return pipeline


async def _wait_for_state(runner: TaskRunner, task_id: str, state: str, timeout: float = 2.0) -> dict:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while True:
        rec = runner.store.get(task_id)
        assert rec is not None
        if rec["state"] == state:
            return rec
        if loop.time() > deadline:
            raise AssertionError(f"task stayed {rec['state']}, wanted {state}")
        await asyncio.sleep(0.01)


# ---------------------------------------------------------------- state machine

def test_transition_table_covers_every_state_and_only_terminal_states_are_final():
    assert set(TRANSITIONS) == set(STATES)
    for state in TERMINAL_STATES:
        assert TRANSITIONS[state] == frozenset()
    assert ACTIVE_STATES | TERMINAL_STATES == set(STATES)


@pytest.mark.parametrize("src", STATES)
@pytest.mark.parametrize("dst", STATES)
def test_can_transition_matches_the_table(src, dst):
    assert can_transition(src, dst) is (dst in TRANSITIONS[src])


def test_store_rejects_an_impossible_move_and_keeps_the_state(tmp_path):
    store = _store(tmp_path)
    task = store.create("what is AAPL", mode="lite")
    done = store.transition(task["id"], "running")
    assert done["state"] == "running"
    store.transition(task["id"], "done", result={"answer": "x"})
    with pytest.raises(InvalidTransition):
        store.transition(task["id"], "running")
    assert store.get(task["id"])["state"] == "done"


def test_store_unknown_task_is_not_found(tmp_path):
    store = _store(tmp_path)
    with pytest.raises(TaskNotFound):
        store.transition("missing", "running")
    assert store.get("missing") is None


def test_create_validates_query_and_mode(tmp_path):
    store = _store(tmp_path)
    with pytest.raises(tk.TaskError):
        store.create("   ")
    with pytest.raises(tk.TaskError):
        store.create("q", mode="turbo")
    task = store.create("  price of AAPL  ", mode="deep")
    assert task["query"] == "price of AAPL"
    assert task["state"] == "queued" and task["mode"] == "deep"


def test_allowed_actions_follow_the_state(tmp_path):
    assert allowed_actions("running") == ["pause", "cancel"]
    assert allowed_actions("paused") == ["resume", "cancel"]
    assert allowed_actions("needs_input") == ["reply", "cancel"]
    assert allowed_actions("done") == ["delete"]


def test_delete_refuses_an_active_task(tmp_path):
    store = _store(tmp_path)
    task = store.create("q")
    with pytest.raises(InvalidTransition):
        store.delete(task["id"])
    store.transition(task["id"], "cancelled")
    assert store.delete(task["id"]) is True
    assert store.get(task["id"]) is None


def test_list_orders_recent_first_and_filters_by_state(tmp_path):
    store = _store(tmp_path)
    first = store.create("one")
    second = store.create("two")
    store.transition(first["id"], "cancelled")
    rows = store.list()
    assert [r["id"] for r in rows][0] == first["id"]
    assert {r["id"] for r in store.list(state="queued")} == {second["id"]}


def test_progress_is_kept_in_order_and_capped(tmp_path, monkeypatch):
    monkeypatch.setattr(tk, "PROGRESS_MAX", 3)
    store = _store(tmp_path)
    task = store.create("q")
    for i in range(5):
        store.append_progress(task["id"], {"kind": "function", "n": i})
    found = store.get(task["id"])
    assert [item["n"] for item in found["progress"]] == [2, 3, 4]
    assert found["progress_count"] == 3


def test_restart_marks_queued_and_running_failed_but_keeps_waiting_tasks(tmp_path):
    store = _store(tmp_path)
    queued = store.create("a")
    running = store.create("b")
    store.transition(running["id"], "running")
    waiting = store.create("c")
    store.transition(waiting["id"], "running")
    store.transition(waiting["id"], "needs_input", question="which symbol?")
    assert store.reconcile_interrupted() == 2
    assert store.get(queued["id"])["state"] == "failed"
    assert store.get(running["id"])["error"] == tk.INTERRUPTED_ERROR
    assert store.get(waiting["id"])["state"] == "needs_input"


# ---------------------------------------------------------------- budget and inputs

def test_missing_symbol_asks_a_question_only_for_lookup_or_compare():
    lookup = SimpleNamespace(intent="lookup", args={})
    assert missing_input_question(lookup) == tk.MISSING_SYMBOL_QUESTION
    assert missing_input_question(SimpleNamespace(intent="compare", args={"symbols": []})) is not None
    assert missing_input_question(SimpleNamespace(intent="lookup", args={"symbols": ["AAPL"]})) is None
    assert missing_input_question(SimpleNamespace(intent="scan", args={})) is None


def test_lite_requests_never_spend(tmp_path):
    assert llm_mode_for("lite", 0.0) == ("lite", None)


def test_deep_falls_back_to_lite_at_the_task_cap():
    mode, note = llm_mode_for("deep", 0.3, task_cap=0.25)
    assert mode == "lite" and "task LLM cap" in note


def test_deep_falls_back_to_lite_at_the_daily_cap(monkeypatch):
    import showme.llm as llm

    monkeypatch.setattr(llm.CostLedger, "load", classmethod(lambda cls, path=None: SimpleNamespace(today_spend=lambda: 5.0)))
    monkeypatch.setattr(llm, "daily_cap_usd", lambda: 1.0)
    mode, note = llm_mode_for("deep", 0.0)
    assert mode == "lite" and "daily LLM cap" in note


def test_deep_runs_when_both_caps_allow(monkeypatch):
    import showme.llm as llm

    monkeypatch.setattr(llm.CostLedger, "load", classmethod(lambda cls, path=None: SimpleNamespace(today_spend=lambda: 0.1)))
    monkeypatch.setattr(llm, "daily_cap_usd", lambda: 1.0)
    assert llm_mode_for("deep", 0.0) == ("deep", None)


def test_summarize_envelope_keeps_answer_cost_and_trace():
    summary = summarize_envelope(_done_event("ok", cost=0.0123456)[1])
    assert summary["answer"] == "ok"
    assert summary["cost_usd"] == 0.012346
    assert summary["trace"]["calls"][0]["code"] == "DES"


# ---------------------------------------------------------------- runner

@pytest.mark.asyncio
async def test_task_runs_to_done_with_function_progress(tmp_path):
    store = _store(tmp_path)
    seen: list = []
    runner = TaskRunner(store, pipeline=_pipeline_of(_fn_event(), _done_event(), record=seen),
                        missing_input=lambda q: None)
    task = runner.submit("price of AAPL")
    await runner.start(task["id"], None)
    await runner.wait_idle(task["id"])
    found = store.get(task["id"])
    assert found["state"] == "done"
    assert found["result"]["answer"].startswith("AAPL closed")
    kinds = [p["kind"] for p in found["progress"]]
    assert "function" in kinds and "start" in kinds
    function = next(p for p in found["progress"] if p["kind"] == "function")
    assert function["code"] == "DES" and "params" not in function
    assert seen == [{"query": "price of AAPL", "mode": "lite", "session_id": None}]


@pytest.mark.asyncio
async def test_pause_holds_the_run_until_resume(tmp_path):
    store = _store(tmp_path)
    hold = asyncio.Event()
    delivered: list[str] = []

    def pipeline(query, mode, session_id, context):
        async def gen():
            yield _fn_event("DES")
            await hold.wait()
            delivered.append("second")
            yield _fn_event("PORT")
            yield _done_event()

        return gen()

    runner = TaskRunner(store, pipeline=pipeline, missing_input=lambda q: None)
    task = runner.submit("q")
    await runner.start(task["id"], None)
    await _wait_for_state(runner, task["id"], "running")
    runner.pause(task["id"])
    hold.set()
    await asyncio.sleep(0.05)
    assert store.get(task["id"])["state"] == "paused"
    assert delivered == ["second"]  # the generator produced, but the gate held the next event
    paused_codes = [p.get("code") for p in store.get(task["id"])["progress"] if p["kind"] == "function"]
    assert paused_codes == ["DES"]
    await runner.resume(task["id"], None)
    await runner.wait_idle(task["id"])
    final = store.get(task["id"])
    assert final["state"] == "done"
    assert [p.get("code") for p in final["progress"] if p["kind"] == "function"] == ["DES", "PORT"]


@pytest.mark.asyncio
async def test_resume_requires_a_paused_task(tmp_path):
    store = _store(tmp_path)
    runner = TaskRunner(store, pipeline=_pipeline_of(_done_event()), missing_input=lambda q: None)
    task = runner.submit("q")
    with pytest.raises(InvalidTransition):
        await runner.resume(task["id"], None)


@pytest.mark.asyncio
async def test_cancel_stops_a_blocked_run(tmp_path):
    store = _store(tmp_path)
    never = asyncio.Event()

    def pipeline(query, mode, session_id, context):
        async def gen():
            yield _fn_event()
            await never.wait()
            yield _done_event()

        return gen()

    runner = TaskRunner(store, pipeline=pipeline, missing_input=lambda q: None)
    task = runner.submit("q")
    await runner.start(task["id"], None)
    await _wait_for_state(runner, task["id"], "running")
    runner.cancel(task["id"])
    await runner.wait_idle(task["id"])
    assert store.get(task["id"])["state"] == "cancelled"
    assert store.get(task["id"])["result"] is None


@pytest.mark.asyncio
async def test_missing_symbol_sets_needs_input_and_reply_completes_the_task(tmp_path):
    store = _store(tmp_path)
    seen: list = []
    runner = TaskRunner(store, pipeline=_pipeline_of(_done_event(), record=seen),
                        missing_input=lambda q: tk.MISSING_SYMBOL_QUESTION if "AAPL" not in q else None)
    task = runner.submit("what is the price of the stock")
    await runner.start(task["id"], None)
    await runner.wait_idle(task["id"])
    waiting = store.get(task["id"])
    assert waiting["state"] == "needs_input"
    assert waiting["question"] == tk.MISSING_SYMBOL_QUESTION
    assert seen == []  # no pipeline call before the question is answered
    assert allowed_actions("needs_input") == ["reply", "cancel"]

    await runner.reply(task["id"], "  AAPL  ", None)
    await runner.wait_idle(task["id"])
    final = store.get(task["id"])
    assert final["state"] == "done"
    assert final["reply"] == "AAPL"
    assert final["question"] is None
    assert seen[0]["query"].endswith("User reply: AAPL")


@pytest.mark.asyncio
async def test_reply_is_refused_unless_input_is_needed(tmp_path):
    store = _store(tmp_path)
    runner = TaskRunner(store, pipeline=_pipeline_of(), missing_input=lambda q: None)
    task = runner.submit("q")
    with pytest.raises(InvalidTransition):
        await runner.reply(task["id"], "AAPL", None)


@pytest.mark.asyncio
async def test_pipeline_error_event_fails_the_task(tmp_path):
    store = _store(tmp_path)
    runner = TaskRunner(store, pipeline=_pipeline_of(("error", {"code": "ask_failed", "message": "boom"})),
                        missing_input=lambda q: None)
    task = runner.submit("q")
    await runner.start(task["id"], None)
    await runner.wait_idle(task["id"])
    failed = store.get(task["id"])
    assert failed["state"] == "failed" and failed["error"] == "boom"


@pytest.mark.asyncio
async def test_crashing_pipeline_fails_without_killing_the_runner(tmp_path):
    store = _store(tmp_path)

    def pipeline(query, mode, session_id, context):
        async def gen():
            raise RuntimeError("provider exploded")
            yield  # pragma: no cover

        return gen()

    runner = TaskRunner(store, pipeline=pipeline, missing_input=lambda q: None)
    task = runner.submit("q")
    await runner.start(task["id"], None)
    await runner.wait_idle(task["id"])
    assert store.get(task["id"])["error"] == "provider exploded"


@pytest.mark.asyncio
async def test_deep_request_runs_lite_when_the_budget_is_spent(tmp_path):
    store = _store(tmp_path)
    seen: list = []
    runner = TaskRunner(store, pipeline=_pipeline_of(_done_event(), record=seen),
                        missing_input=lambda q: None,
                        mode_for=lambda requested, spent: ("lite", "daily LLM cap reached"))
    task = runner.submit("q", mode="deep")
    await runner.start(task["id"], None)
    await runner.wait_idle(task["id"])
    assert seen[0]["mode"] == "lite"
    assert any(p.get("kind") == "budget" for p in store.get(task["id"])["progress"])


@pytest.mark.asyncio
async def test_task_cost_accumulates_into_the_record(tmp_path):
    store = _store(tmp_path)
    runner = TaskRunner(store, pipeline=_pipeline_of(_done_event(cost=0.02)), missing_input=lambda q: None)
    task = runner.submit("q", mode="deep")
    await runner.start(task["id"], None)
    await runner.wait_idle(task["id"])
    assert store.get(task["id"])["cost_usd"] == pytest.approx(0.02)


# ---------------------------------------------------------------- routes

@pytest.fixture
def task_client(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", "test-token")
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    import showme.bots.lifespan as lifespan
    from showme.server import build_app
    from showme.server_routes import ask as ask_routes

    lifespan._RUNNER = None
    store = TaskStore(tmp_path / "routes.sqlite")
    runner = TaskRunner(store, pipeline=_pipeline_of(_done_event()), missing_input=lambda q: None)
    monkeypatch.setattr(tk, "get_runner", lambda: runner)
    monkeypatch.setattr(ask_routes, "_engine_deps", lambda deps, safe: object())
    app = build_app(engine_root=None)
    client = TestClient(app, headers={"X-ShowMe-Token": "test-token"})
    client.store = store  # type: ignore[attr-defined]
    return client


def test_task_routes_reject_bad_input(task_client):
    assert task_client.post("/api/ask/tasks", json={"query": ""}).status_code == 400
    assert task_client.post("/api/ask/tasks", json={"query": "q", "mode": "turbo"}).status_code == 400
    assert task_client.get("/api/ask/tasks/nope").status_code == 404
    assert task_client.post("/api/ask/tasks/nope/pause").status_code == 404
    assert task_client.get("/api/ask/tasks?state=weird").status_code == 400


def test_create_then_list_and_detail(task_client):
    created = task_client.post("/api/ask/tasks", json={"query": "price of AAPL"})
    assert created.status_code == 201
    body = created.json()
    assert body["query"] == "price of AAPL" and body["state"] in ("queued", "running", "done")
    listing = task_client.get("/api/ask/tasks").json()
    assert listing["count"] >= 1
    detail = task_client.get(f"/api/ask/tasks/{body['id']}")
    assert detail.status_code == 200 and detail.json()["id"] == body["id"]


def test_controls_return_409_for_invalid_states(task_client):
    store = task_client.store  # type: ignore[attr-defined]
    done = store.create("q")
    store.transition(done["id"], "running")
    store.transition(done["id"], "done", result={"answer": "x"})
    assert task_client.post(f"/api/ask/tasks/{done['id']}/pause").status_code == 409
    assert task_client.post(f"/api/ask/tasks/{done['id']}/cancel").status_code == 409
    assert task_client.post(f"/api/ask/tasks/{done['id']}/reply", json={"reply": "x"}).status_code == 409
    assert task_client.post(f"/api/ask/tasks/{done['id']}/resume").status_code == 409
    assert task_client.delete(f"/api/ask/tasks/{done['id']}").status_code == 200


def test_reply_needs_a_string(task_client):
    store = task_client.store  # type: ignore[attr-defined]
    waiting = store.create("q")
    store.transition(waiting["id"], "running")
    store.transition(waiting["id"], "needs_input", question="which?")
    assert task_client.post(f"/api/ask/tasks/{waiting['id']}/reply", json={"reply": 3}).status_code == 400


def test_session_must_exist_when_given(task_client):
    res = task_client.post("/api/ask/tasks", json={"query": "q", "session_id": "missing"})
    assert res.status_code == 404


# ---------------------------------------------------------------- review fixes

@pytest.mark.asyncio
async def test_a_reply_that_still_names_no_symbol_asks_again(tmp_path):
    store = _store(tmp_path)
    runner = TaskRunner(
        store,
        pipeline=_pipeline_of(_done_event()),
        missing_input=lambda q: None if "AAPL" in q else tk.MISSING_SYMBOL_QUESTION,
    )
    task = runner.submit("lookup the company")
    await runner.start(task["id"], None)
    await runner.wait_idle(task["id"])
    assert store.get(task["id"])["state"] == "needs_input"

    await runner.reply(task["id"], "the one from last week")
    await runner.wait_idle(task["id"])
    again = store.get(task["id"])
    assert again["state"] == "needs_input"
    assert again["question"] == tk.MISSING_SYMBOL_QUESTION

    await runner.reply(task["id"], "AAPL")
    await runner.wait_idle(task["id"])
    assert store.get(task["id"])["state"] == "done"


@pytest.mark.asyncio
async def test_pause_after_the_last_event_holds_before_the_task_finishes(tmp_path):
    store = _store(tmp_path)
    hold = asyncio.Event()

    def pipeline(query, mode, session_id, context):
        async def gen():
            yield _done_event()
            await hold.wait()

        return gen()

    runner = TaskRunner(store, pipeline=pipeline, missing_input=lambda q: None)
    task = runner.submit("q")
    await runner.start(task["id"], None)
    await asyncio.sleep(0.05)
    runner.pause(task["id"])
    hold.set()
    await asyncio.sleep(0.05)
    held = store.get(task["id"])
    assert held["state"] == "paused"
    assert held["result"] is None

    await runner.resume(task["id"], None)
    await runner.wait_idle(task["id"])
    assert store.get(task["id"])["state"] == "done"


@pytest.mark.asyncio
async def test_cancel_during_the_final_step_keeps_the_task_cancelled(tmp_path):
    store = _store(tmp_path)
    box: dict = {}

    def pipeline(query, mode, session_id, context):
        async def gen():
            yield _done_event()
            box["runner"].cancel(box["id"])

        return gen()

    runner = TaskRunner(store, pipeline=pipeline, missing_input=lambda q: None)
    box["runner"] = runner
    task = runner.submit("q")
    box["id"] = task["id"]
    await runner.start(task["id"], None)
    await runner.wait_idle(task["id"])
    final = store.get(task["id"])
    assert final["state"] == "cancelled"
    assert final["result"] is None
