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


def test_outcome_round_trips_through_append_list_and_get(tmp_path):
    store = _store(tmp_path)
    session = store.create_session("outcomes")
    store.append_turn(session["id"], "q1", "a1", outcome="answered")
    store.append_turn(session["id"], "q2", "The answer could not be produced: boom", outcome="failed")

    listed = store.list_sessions()
    assert listed[0]["outcome"] == "failed"  # newest assistant turn decides the run status
    detail = store.get_session(session["id"])
    assert [m["outcome"] for m in detail["messages"]] == [None, "answered", None, "failed"]


def test_unknown_outcome_values_are_stored_as_null(tmp_path):
    store = _store(tmp_path)
    session = store.create_session("bad outcome")
    store.append_turn(session["id"], "q", "a", outcome="maybe")
    assert store.list_sessions()[0]["outcome"] is None
    assert store.get_session(session["id"])["messages"][1]["outcome"] is None


def test_legacy_database_without_outcome_column_is_migrated_in_place(tmp_path):
    path = tmp_path / "legacy.sqlite"
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            role TEXT NOT NULL, content TEXT NOT NULL, trace_json TEXT, meta_json TEXT,
            created_at TEXT NOT NULL);
        INSERT INTO sessions VALUES ('s1', 'old', '2025-01-01T00:00:00+00:00', '2025-01-01T00:00:00+00:00');
        INSERT INTO messages (session_id, role, content, created_at)
            VALUES ('s1', 'user', 'q', '2025-01-01T00:00:00+00:00'),
                   ('s1', 'assistant', 'a', '2025-01-01T00:00:01+00:00');
        """
    )
    conn.commit()
    conn.close()

    store = ConversationStore(path)
    ConversationStore(path)  # a second open must not fail on the existing column
    listed = store.list_sessions()
    assert listed[0]["outcome"] is None  # legacy row: the UI falls back to the parity rule
    assert store.get_session("s1")["messages"][1]["content"] == "a"
    store.append_turn("s1", "q2", "a2", outcome="answered")
    assert store.list_sessions()[0]["outcome"] == "answered"


def test_function_usage_counts_calls_from_saved_traces_only(tmp_path):
    store = _store(tmp_path)
    session = store.create_session("usage")
    store.append_turn(
        session["id"], "q1", "a1",
        trace={"calls": [{"code": "DES"}, {"code": "des"}, {"code": "QUOT"}], "plan": None},
    )
    store.append_turn(session["id"], "q2", "a2", trace={"calls": [{"code": "QUOT"}]})
    store.append_turn(session["id"], "q3", "a3", trace=None)  # no trace: nothing counted
    store.append_turn(session["id"], "q4", "a4", trace={"calls": [{"code": ""}, "bogus"]})

    usage = {row["code"]: row for row in store.function_usage()}
    assert usage["DES"]["calls"] == 2  # case-insensitive, counted per call
    assert usage["QUOT"]["calls"] == 2
    assert set(usage) == {"DES", "QUOT"}
    assert usage["QUOT"]["last_used_at"] is not None
    # Most-called first, then code.
    assert [row["code"] for row in store.function_usage()] == ["DES", "QUOT"]


def test_function_usage_is_empty_for_a_new_store(tmp_path):
    assert _store(tmp_path).function_usage() == []
