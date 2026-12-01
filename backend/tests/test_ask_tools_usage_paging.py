"""ASK tools usage: SQL aggregation, fingerprint cache, paging and per-code detail. No network."""
from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from showme.assistant.conversations import ConversationStore
from showme.assistant.tool_catalog import usage_payload, usage_for_code
from showme.server import build_app


def _store(tmp_path: Path) -> ConversationStore:
    return ConversationStore(tmp_path / "state" / "assistant_conversations.sqlite")


def _answer(store: ConversationStore, session_id: str, codes: list[str]) -> None:
    trace = {"calls": [{"code": c, "status": "ok", "rows": 1} for c in codes]}
    store.append_turn(session_id, "question", "answer [1].", trace=trace, outcome="answered")


def test_usage_counts_each_call_and_sorts_by_calls(tmp_path: Path) -> None:
    store = _store(tmp_path)
    sid = store.create_session()["id"]
    _answer(store, sid, ["des", "DES", "GP"])
    _answer(store, sid, ["DES"])
    rows, cached = store.usage_rows()
    assert cached is False
    assert [(r["code"], r["calls"]) for r in rows] == [("DES", 3), ("GP", 1)]
    assert rows[0]["last_used_at"] is not None


def test_usage_is_cached_until_saved_answers_change(tmp_path: Path) -> None:
    store = _store(tmp_path)
    sid = store.create_session()["id"]
    _answer(store, sid, ["DES"])
    first, cached_first = store.usage_rows()
    second, cached_second = store.usage_rows()
    assert (cached_first, cached_second) == (False, True)
    assert first == second
    _answer(store, sid, ["GP"])
    third, cached_third = store.usage_rows()
    assert cached_third is False
    assert {r["code"] for r in third} == {"DES", "GP"}


def test_malformed_trace_rows_are_skipped_not_fatal(tmp_path: Path) -> None:
    store = _store(tmp_path)
    sid = store.create_session()["id"]
    _answer(store, sid, ["DES"])
    with sqlite3.connect(store.path) as conn:
        conn.execute(
            "INSERT INTO messages (session_id, role, content, trace_json, meta_json, created_at) "
            "VALUES (?, 'assistant', 'x', 'not json', NULL, '2026-11-01T00:00:00+00:00')",
            (sid,),
        )
    rows, _ = store.usage_rows()
    assert [(r["code"], r["calls"]) for r in rows] == [("DES", 1)]


def test_usage_payload_pages_and_reports_next_offset() -> None:
    rows = [{"code": f"C{i}", "calls": 10 - i, "last_used_at": None} for i in range(5)]
    first = usage_payload(rows, "2026-11-30T00:00:00+00:00", limit=2, offset=0, cached=False)
    assert first["count"] == 5
    assert [r["code"] for r in first["usage"]] == ["C0", "C1"]
    assert first["next_offset"] == 2
    last = usage_payload(rows, "2026-11-30T00:00:00+00:00", limit=2, offset=4, cached=True)
    assert [r["code"] for r in last["usage"]] == ["C4"]
    assert last["next_offset"] is None
    assert last["cached"] is True
    assert last["source"] == "saved ASK conversations only"


def test_usage_for_code_is_zero_when_loaded_and_none_when_not() -> None:
    rows = [{"code": "DES", "calls": 2, "last_used_at": "2026-11-29T00:00:00+00:00"}]
    loaded = usage_for_code("des", rows, "2026-11-30T00:00:00+00:00")
    assert loaded is not None and loaded["calls"] == 2
    absent = usage_for_code("GP", rows, "2026-11-30T00:00:00+00:00")
    assert absent is not None and absent["calls"] == 0 and absent["last_used_at"] is None
    assert usage_for_code("DES", None, "2026-11-30T00:00:00+00:00") is None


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


def test_usage_route_pages_and_detail_carries_usage(client: TestClient, tmp_path: Path) -> None:
    from showme.assistant.conversations import default_store

    store = default_store()
    sid = store.create_session()["id"]
    _answer(store, sid, ["DES", "GP"])
    _answer(store, sid, ["DES"])

    page = client.get("/api/ask/tools/usage", params={"limit": 1, "offset": 0})
    assert page.status_code == 200
    body = page.json()
    assert body["count"] == 2
    assert [r["code"] for r in body["usage"]] == ["DES"]
    assert body["next_offset"] == 1
    assert body["cached"] in (True, False)

    second = client.get("/api/ask/tools/usage", params={"limit": 1, "offset": 1}).json()
    assert [r["code"] for r in second["usage"]] == ["GP"]
    assert second["next_offset"] is None

    detail = client.get("/api/ask/tools/DES").json()
    assert detail["usage"]["calls"] == 2
    assert detail["usage"]["source"] == "saved ASK conversations only"
    assert client.get("/api/ask/tools/usage", params={"limit": 0}).status_code == 422


def test_usage_cache_is_dropped_when_a_turn_is_deleted_then_replaced(tmp_path: Path) -> None:
    """Delete the newest turn, then store another: the count and newest id can match the
    old fingerprint, so the cache must be dropped by the write path itself."""
    store = _store(tmp_path)
    sid = store.create_session()["id"]
    _answer(store, sid, ["DES"])
    _answer(store, sid, ["DES"])
    rows, _ = store.usage_rows()
    assert rows[0]["calls"] == 2
    store.delete_last_turn(sid)
    rows_after_delete, cached = store.usage_rows()
    assert cached is False
    assert rows_after_delete[0]["calls"] == 1
    _answer(store, sid, ["GP"])
    rows_replaced, cached_replaced = store.usage_rows()
    assert cached_replaced is False
    assert {r["code"]: r["calls"] for r in rows_replaced} == {"DES": 1, "GP": 1}


def test_usage_cache_is_dropped_when_a_session_is_deleted(tmp_path: Path) -> None:
    store = _store(tmp_path)
    sid = store.create_session()["id"]
    _answer(store, sid, ["DES"])
    assert store.usage_rows()[0][0]["calls"] == 1
    assert store.delete_session(sid) is True
    rows, cached = store.usage_rows()
    assert cached is False
    assert rows == []
