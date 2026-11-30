"""Agent memory lives in the conversation store (memory table + SQLite FTS5 retrieval)."""

from __future__ import annotations

import sqlite3

import pytest

from showme.agents import studio
from showme.assistant.conversations import ConversationStore, memory_terms


@pytest.fixture()
def conv(tmp_path):
    return ConversationStore(tmp_path / "state" / "assistant_conversations.sqlite")


@pytest.fixture()
def store(tmp_path, conv):
    return studio.StudioStore(tmp_path / "agents" / "studio.json", memory_store=conv)


def test_memory_table_and_fts_index_live_in_the_conversation_store(conv):
    with sqlite3.connect(conv.path) as raw:
        names = {row[0] for row in raw.execute("SELECT name FROM sqlite_master")}
    assert {"memory", "memory_fts", "memory_ai", "memory_ad", "memory_au"} <= names
    assert conv.memory_fts_enabled


def test_entries_are_written_to_the_conversation_store(store, conv):
    entry = store.add_memory({"type": "fact", "text": "holds copper miners"})
    rows = conv.memory_rows()
    assert [r["id"] for r in rows] == [entry["id"]]
    assert rows[0]["source"] == "manual"
    assert rows[0]["enabled"] is True


def test_fts_prefix_retrieval_folds_plurals(store):
    store.add_memory({"type": "preference", "text": "collects dividends every quarter"})
    store.add_memory({"type": "note", "text": "unrelated gold note"})
    ranked = store.search_memory("dividend")
    assert ranked[0]["text"] == "collects dividends every quarter"
    assert ranked[0]["score"] == 1
    assert ranked[1]["score"] == 0


def test_update_reindexes_the_text(store):
    entry = store.add_memory({"type": "note", "text": "watch gold price"})
    assert store.search_memory("gold")[0]["score"] == 1
    store.update_memory(entry["id"], {"text": "watch silver price"})
    assert store.search_memory("gold")[0]["score"] == 0
    assert store.search_memory("silver")[0]["score"] == 1


def test_delete_removes_the_row_from_the_index(store, conv):
    entry = store.add_memory({"type": "note", "text": "rare earth exposure"})
    store.delete_memory(entry["id"])
    assert conv.memory_candidate_ids("rare") == set()
    assert store.search_memory("rare") == []


def test_disabled_entries_are_not_injected_even_when_they_match(store):
    on = store.add_memory({"type": "fact", "text": "bond ladder maturity 2030"})
    off = store.add_memory({"type": "fact", "text": "bond ladder notes", "enabled": False})
    picked = [m["id"] for m in store.injected_memory("bond ladder")]
    assert picked[0] == on["id"]
    assert off["id"] not in picked


def test_fallback_ranking_when_fts_is_unavailable(store, conv):
    store.add_memory({"type": "note", "text": "copper outlook"})
    store.add_memory({"type": "note", "text": "gold outlook"})
    conv._memory_fts = False
    assert conv.memory_candidate_ids("copper") is None
    ranked = store.search_memory("copper outlook")
    assert ranked[0]["text"] == "copper outlook"
    assert ranked[0]["score"] == 2


def test_memory_terms_match_the_scoring_words():
    assert memory_terms("Dividends, banks & EU-banks!") == {"dividend", "bank"}
    assert memory_terms("a an to") == set()


def test_clear_empties_table_and_index(store, conv):
    store.add_memory({"type": "note", "text": "one"})
    store.add_memory({"type": "note", "text": "two"})
    assert store.clear_memory() == 2
    assert conv.memory_rows() == []
    assert store.search_memory("one") == []


def test_unrelated_entries_are_not_injected_when_the_query_has_words(store):
    store.add_memory({"type": "fact", "text": "private note about a divorce"})
    store.add_memory({"type": "preference", "text": "prefers EU banks"})
    assert [m["text"] for m in store.injected_memory("bank rates")] == ["prefers EU banks"]
    assert store.injected_memory("tokyo weather") == []


def test_empty_query_still_injects_enabled_entries_in_stored_order(store):
    store.add_memory({"type": "note", "text": "first note"})
    store.add_memory({"type": "note", "text": "second note"})
    assert [m["text"] for m in store.injected_memory("")] == ["first note", "second note"]
