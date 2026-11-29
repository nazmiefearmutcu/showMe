"""Regenerate replaces the stored pair; Clear removes stored turns (store + routes)."""
from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from showme.assistant.conversations import ConversationStore
from showme.server import build_app


def _store(tmp_path: Path) -> ConversationStore:
    return ConversationStore(tmp_path / "state" / "assistant_conversations.sqlite")


def test_delete_last_turn_removes_only_the_newest_pair(tmp_path):
    store = _store(tmp_path)
    s = store.create_session()
    store.append_turn(s["id"], "first q", "first a")
    store.append_turn(s["id"], "second q", "second a")
    after = store.delete_last_turn(s["id"])
    assert [m["content"] for m in after["messages"]] == ["first q", "first a"]


def test_delete_last_turn_on_empty_session_is_a_noop(tmp_path):
    store = _store(tmp_path)
    s = store.create_session()
    assert store.delete_last_turn(s["id"])["messages"] == []


def test_delete_last_turn_unknown_session_returns_none(tmp_path):
    assert _store(tmp_path).delete_last_turn("nope") is None


def test_clear_turns_keeps_session_and_title(tmp_path):
    store = _store(tmp_path)
    s = store.create_session()
    store.append_turn(s["id"], "a question", "an answer")
    cleared = store.clear_turns(s["id"])
    assert cleared["messages"] == []
    assert cleared["title"] == "a question"
    assert store.clear_turns("nope") is None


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


def test_routes_remove_last_turn_and_clear(client):
    created = client.post("/api/ask/sessions", json={"title": "t"}).json()
    sid = created["id"]
    from showme.assistant.conversations import default_store

    default_store().append_turn(sid, "q1", "a1")
    default_store().append_turn(sid, "q2", "a2")

    last = client.delete(f"/api/ask/sessions/{sid}/turns/last")
    assert last.status_code == 200
    assert len(last.json()["messages"]) == 2

    cleared = client.delete(f"/api/ask/sessions/{sid}/turns")
    assert cleared.status_code == 200
    assert cleared.json()["messages"] == []

    assert client.delete("/api/ask/sessions/missing/turns").status_code == 404
    assert client.delete("/api/ask/sessions/missing/turns/last").status_code == 404


def test_gate_route_applies_the_category_policy(client, monkeypatch):
    from types import SimpleNamespace

    import showme.server as server_mod

    entries = [
        SimpleNamespace(code="QUOT", category="equity"),
        SimpleNamespace(code="EMSX", category="trade"),
        SimpleNamespace(code="ORDR", category="trade"),
    ]
    monkeypatch.setattr(server_mod, "_load_function_index", lambda: entries)
    body = client.get("/api/ask/gate", params={"codes": "quot, emsx, nope"}).json()
    decisions = body["decisions"]
    assert decisions["QUOT"]["allowed"] is True
    assert decisions["EMSX"]["allowed"] is False
    assert decisions["NOPE"]["allowed"] is False  # unknown codes are denied, never guessed
    assert body["count"] == 3


def test_gate_route_with_no_codes_returns_empty(client):
    assert client.get("/api/ask/gate").json() == {"decisions": {}, "count": 0}
