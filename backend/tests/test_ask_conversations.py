"""ASK conversation store: sessions, turns, search, rename, delete and export (SQLite in tmp dir)."""
from __future__ import annotations

import sqlite3

from showme.assistant.conversations import TITLE_MAX, ConversationStore


def _store(tmp_path):
    return ConversationStore(tmp_path / "state" / "assistant_conversations.sqlite")


def test_create_list_get_and_default_title(tmp_path):
    store = _store(tmp_path)
    session = store.create_session()
    assert session["title"] == "New conversation"
    assert session["message_count"] == 0
    listed = store.list_sessions()
    assert [s["id"] for s in listed] == [session["id"]]
    assert store.get_session(session["id"])["messages"] == []


def test_turns_persist_with_trace_and_title_comes_from_first_question(tmp_path):
    store = _store(tmp_path)
    session = store.create_session()
    trace = {"calls": [{"code": "DES", "status": "ok", "rows": 1}]}
    updated = store.append_turn(session["id"], "What does AAPL do?", "Apple designs devices [1].",
                                trace=trace, meta={"method": "deterministic"})
    assert updated["title"] == "What does AAPL do?"
    assert updated["message_count"] == 2
    assistant = updated["messages"][1]
    assert assistant["role"] == "assistant"
    assert assistant["trace"] == trace
    assert assistant["meta"]["method"] == "deterministic"
    assert updated["messages"][0]["trace"] is None


def test_append_to_unknown_session_returns_none(tmp_path):
    store = _store(tmp_path)
    assert store.append_turn("nope", "q", "a") is None


def test_rename_and_clip_title(tmp_path):
    store = _store(tmp_path)
    session = store.create_session("old")
    renamed = store.rename_session(session["id"], "  " + "x" * (TITLE_MAX + 50))
    assert len(renamed["title"]) == TITLE_MAX
    assert store.rename_session("missing", "t") is None


def test_search_matches_titles_and_message_text_and_escapes_wildcards(tmp_path):
    store = _store(tmp_path)
    a = store.create_session("Macro notes")
    b = store.create_session()
    store.append_turn(b["id"], "Show the yield curve", "Curve inverted at 2s10s [2].")
    c = store.create_session()
    store.append_turn(c["id"], "Plain text question", "Nothing special.")

    by_message = {s["id"] for s in store.list_sessions(q="inverted")}
    assert by_message == {b["id"]}
    by_title = {s["id"] for s in store.list_sessions(q="macro")}
    assert by_title == {a["id"]}
    # A literal percent sign must not behave as a wildcard.
    assert store.list_sessions(q="%") == []


def test_delete_removes_session_and_its_messages(tmp_path):
    store = _store(tmp_path)
    session = store.create_session()
    store.append_turn(session["id"], "q", "a")
    assert store.delete_session(session["id"]) is True
    assert store.delete_session(session["id"]) is False
    assert store.get_session(session["id"]) is None
    conn = sqlite3.connect(store.path)
    try:
        remaining = conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
    finally:
        conn.close()
    assert remaining == 0


def test_export_markdown_includes_trace_table_and_method(tmp_path):
    store = _store(tmp_path)
    session = store.create_session("Export me")
    store.append_turn(
        session["id"], "Price?", "AAPL closed at 190 [1].",
        trace={"calls": [{"code": "DES", "status": "ok", "rows": 1, "elapsed_ms": 12.5,
                          "as_of": "2026-11-29T10:00:00+00:00"}]},
        meta={"method": "llm", "model": "claude-haiku-4-5"},
    )
    text = store.export_markdown(session["id"])
    assert text.startswith("# Export me")
    assert "## You" in text and "## showMe" in text
    assert "| DES | ok | 1 | 12.5 | 2026-11-29T10:00:00+00:00 |" in text
    assert "_Method: llm. Model: claude-haiku-4-5._" in text
    assert store.export_markdown("missing") is None


def test_store_survives_reopen(tmp_path):
    store = _store(tmp_path)
    session = store.create_session("persist")
    store.append_turn(session["id"], "q", "a")
    reopened = ConversationStore(tmp_path / "state" / "assistant_conversations.sqlite")
    assert reopened.get_session(session["id"])["message_count"] == 2
