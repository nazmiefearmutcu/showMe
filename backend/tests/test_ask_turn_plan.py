"""Editable ASK plan persistence: the plan steps and run history survive reload (store + route)."""
from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from showme.assistant.conversations import ConversationStore, clean_plan_runs, clean_plan_steps
from showme.server import build_app

STEPS = [
    {"id": "call-0-QUOT", "code": "quot", "params": {"symbol": "AAPL"}, "enabled": True,
     "status": "done", "elapsed_ms": 12.5, "rows": 3, "error": None},
    {"id": "call-1-DES", "code": "des", "params": {}, "enabled": False,
     "status": "running", "elapsed_ms": None, "rows": None, "error": None},
]
RUNS = [{
    "ran_at": "2026-11-29T10:00:00+00:00",
    "elapsed_ms": 40.0,
    "steps": [
        {"code": "QUOT", "status": "done", "elapsed_ms": 12.5, "rows": 3},
        {"code": "DES", "status": "skipped", "elapsed_ms": None, "rows": None},
    ],
}]


def _store(tmp_path: Path) -> ConversationStore:
    return ConversationStore(tmp_path / "state" / "assistant_conversations.sqlite")


def test_update_turn_plan_round_trips_on_the_assistant_turn(tmp_path):
    store = _store(tmp_path)
    s = store.create_session("plan")
    store.append_turn(s["id"], "q", "a", meta={"method": "deterministic", "cost_usd": 0.0})
    assistant_id = store.get_session(s["id"])["messages"][-1]["id"]

    saved = store.update_turn_plan(s["id"], assistant_id, STEPS, RUNS)
    assert saved is not None
    assert saved["steps"][0]["code"] == "QUOT"
    # A running step is never stored as running: a reload must not look mid-flight.
    assert saved["steps"][1]["status"] == "idle"
    assert saved["steps"][1]["enabled"] is False

    reloaded = store.get_session(s["id"])["messages"][-1]
    assert reloaded["meta"]["method"] == "deterministic"  # other provenance is kept
    assert reloaded["meta"]["ask_plan"]["runs"][0]["steps"][1]["status"] == "skipped"
    assert reloaded["meta"]["ask_plan"]["steps"][0]["params"] == {"symbol": "AAPL"}


def test_update_turn_plan_refuses_user_turns_and_unknown_ids(tmp_path):
    store = _store(tmp_path)
    s = store.create_session()
    store.append_turn(s["id"], "q", "a")
    user_id = store.get_session(s["id"])["messages"][0]["id"]
    assert store.update_turn_plan(s["id"], user_id, STEPS, RUNS) is None
    assert store.update_turn_plan(s["id"], 9999, STEPS, RUNS) is None
    assert store.update_turn_plan("missing", user_id, STEPS, RUNS) is None


def test_update_turn_plan_rejects_malformed_payloads(tmp_path):
    store = _store(tmp_path)
    s = store.create_session()
    store.append_turn(s["id"], "q", "a")
    assistant_id = store.get_session(s["id"])["messages"][-1]["id"]
    with pytest.raises(ValueError):
        store.update_turn_plan(s["id"], assistant_id, "not a list", [])
    with pytest.raises(ValueError):
        store.update_turn_plan(s["id"], assistant_id, [], {"x": 1})


def test_clean_helpers_bound_and_keep_gaps_null():
    many = [{"code": "q"}] * 80
    assert len(clean_plan_steps(many)) == 50
    assert clean_plan_steps([{"code": "x", "rows": True, "elapsed_ms": float("nan")}])[0]["rows"] is None
    runs = [{"ran_at": "t", "steps": [], "elapsed_ms": None}] * 25
    assert len(clean_plan_runs(runs)) == 20
    assert clean_plan_runs([{"ran_at": "t", "elapsed_ms": None, "steps": [{"code": "a", "rows": None}]}])[0][
        "steps"][0]["rows"] is None


@pytest.fixture
def client(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", "test-token")
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    import showme.bots.lifespan as lifespan

    lifespan._RUNNER = None
    app = build_app(engine_root=None)
    return TestClient(app, headers={"X-ShowMe-Token": "test-token"})


def test_put_plan_route_saves_and_session_reload_returns_it(client):
    from showme.assistant.conversations import default_store

    sid = client.post("/api/ask/sessions", json={"title": "t"}).json()["id"]
    default_store().append_turn(sid, "q1", "a1")
    turn_id = client.get(f"/api/ask/sessions/{sid}").json()["messages"][-1]["id"]

    put = client.put(f"/api/ask/sessions/{sid}/turns/{turn_id}/plan", json={"steps": STEPS, "runs": RUNS})
    assert put.status_code == 200
    assert put.json()["steps"] == 2 and put.json()["runs"] == 1

    detail = client.get(f"/api/ask/sessions/{sid}").json()
    assert detail["messages"][-1]["meta"]["ask_plan"]["steps"][0]["code"] == "QUOT"


def test_put_plan_route_errors(client):
    from showme.assistant.conversations import default_store

    sid = client.post("/api/ask/sessions", json={"title": "t"}).json()["id"]
    default_store().append_turn(sid, "q1", "a1")
    turn_id = client.get(f"/api/ask/sessions/{sid}").json()["messages"][-1]["id"]
    url = f"/api/ask/sessions/{sid}/turns/{turn_id}/plan"
    assert client.put(url, json={"steps": "bad", "runs": []}).status_code == 400
    assert client.put(f"/api/ask/sessions/{sid}/turns/424242/plan", json={"steps": [], "runs": []}).status_code == 404
    assert client.put("/api/ask/sessions/missing/turns/1/plan", json={"steps": [], "runs": []}).status_code == 404
