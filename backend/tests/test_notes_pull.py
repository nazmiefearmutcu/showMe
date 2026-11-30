"""NOTE pull: meeting notes from the local Granola database, and from Notion only when a token is set.

Granola is exercised through its real read-only SQLite reader on a temporary database.
Notion is always replaced by a stub, so no network call happens in these tests.
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.alt import granola_adapter as granola_mod
from showme.engine.functions.misc import notes as notes_mod
from showme.engine.functions.misc.notes import NOTEFunction


@pytest.fixture
def home(tmp_path, monkeypatch) -> Path:
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.delenv("NOTION_API_TOKEN", raising=False)
    return tmp_path


async def _run(**params):
    return await NOTEFunction().execute(**params)


def _granola_db(path: Path, rows: list[tuple[str, str, str, str]], table: str = "meeting_notes") -> Path:
    con = sqlite3.connect(path)
    con.execute(f"CREATE TABLE {table} (id TEXT, title TEXT, notes_markdown TEXT, created_at TEXT, updated_at TEXT)")
    con.executemany(
        f"INSERT INTO {table} (id, title, notes_markdown, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        [(rid, title, body, "2026-11-20T09:00:00+00:00", updated) for rid, title, body, updated in rows],
    )
    con.commit()
    con.close()
    return path


class _NoTokenNotion:
    api_key = None

    async def search(self, *_args, **_kwargs):  # pragma: no cover - must never run without a token
        raise AssertionError("Notion was called without a token")


@pytest.mark.asyncio
async def test_note_function_is_registered_so_pull_is_routable() -> None:
    assert FunctionRegistry.get("NOTE") is not None


@pytest.mark.asyncio
async def test_pull_imports_granola_meetings_with_their_source_and_is_idempotent(home: Path, monkeypatch) -> None:
    db = _granola_db(
        home / "notes.sqlite",
        [
            ("m1", "Acme call", "Revenue beat, guidance raised", "2026-11-21T10:00:00+00:00"),
            ("m2", "", "", "2026-11-21T11:00:00+00:00"),
        ],
    )
    monkeypatch.setenv("GRANOLA_DB_PATH", str(db))
    monkeypatch.setattr(notes_mod, "NotionAdapter", _NoTokenNotion)

    first = (await _run(action="pull", source="granola")).data
    assert first["status"] == "ok"
    assert first["imported"] == 2
    assert first["updated"] == 0
    assert first["sources"]["granola"]["status"] == "ok"
    assert first["sources"]["granola"]["table"] == "meeting_notes"
    assert "notion" not in first["sources"]

    rows = {row["source_ref"]: row for row in (await _run(action="list", view="all")).data["rows"]}
    assert rows["m1"]["title"] == "Acme call"
    assert rows["m1"]["source"] == "granola"
    assert rows["m1"]["category"] == "Meetings"
    assert rows["m2"]["title"] == "Untitled meeting"

    again = (await _run(action="pull", source="granola")).data
    assert again["imported"] == 0
    assert again["updated"] == 0
    assert again["found"] == 2


@pytest.mark.asyncio
async def test_pull_updates_a_changed_meeting_and_keeps_the_users_tags_and_sentiment(home: Path, monkeypatch) -> None:
    db = _granola_db(home / "notes.sqlite", [("m1", "Acme call", "first draft", "2026-11-21T10:00:00+00:00")])
    monkeypatch.setenv("GRANOLA_DB_PATH", str(db))
    monkeypatch.setattr(notes_mod, "NotionAdapter", _NoTokenNotion)
    await _run(action="pull", source="granola")
    note_id = (await _run(action="list", view="all")).data["rows"][0]["id"]
    await _run(action="save", id=note_id, title="Acme call", body="first draft", tags="client", sentiment="bullish")

    con = sqlite3.connect(db)
    con.execute("UPDATE meeting_notes SET notes_markdown = ?, updated_at = ? WHERE id = 'm1'", ["final notes", "2026-11-22T10:00:00+00:00"])
    con.commit()
    con.close()

    out = (await _run(action="pull", source="granola")).data
    assert out["updated"] == 1
    assert out["imported"] == 0
    note = (await _run(action="get", id=note_id)).data["note"]
    assert note["body"] == "final notes"
    assert note["tags"] == ["client"]
    assert note["sentiment"] == "bullish"


@pytest.mark.asyncio
async def test_pull_reports_not_configured_when_no_granola_database_exists(home: Path, monkeypatch) -> None:
    monkeypatch.setenv("GRANOLA_DB_PATH", str(home / "missing-notes.sqlite"))
    monkeypatch.setattr(notes_mod, "NotionAdapter", _NoTokenNotion)
    out = (await _run(action="pull")).data
    assert out["status"] == "not_configured"
    assert out["imported"] == 0
    assert "GRANOLA_DB_PATH" in out["reason"]
    assert out["sources"]["notion"]["status"] == "not_configured"
    assert (await _run(action="list", view="all")).data["rows"] == []


@pytest.mark.asyncio
async def test_pull_says_when_the_database_is_unreadable_or_has_no_meeting_table(home: Path, monkeypatch) -> None:
    garbage = home / "garbage.sqlite"
    garbage.write_bytes(b"this is not a sqlite database at all" * 40)
    monkeypatch.setenv("GRANOLA_DB_PATH", str(garbage))
    monkeypatch.setattr(notes_mod, "NotionAdapter", _NoTokenNotion)
    unreadable = (await _run(action="pull", source="granola")).data
    assert unreadable["status"] == "unreadable"
    assert unreadable["imported"] == 0

    other = _granola_db(home / "other.sqlite", [("x", "t", "b", "2026-11-21T10:00:00+00:00")], table="settings")
    monkeypatch.setenv("GRANOLA_DB_PATH", str(other))
    no_table = (await _run(action="pull", source="granola")).data
    assert no_table["status"] == "no_meeting_table"
    assert no_table["imported"] == 0


@pytest.mark.asyncio
async def test_pull_refuses_an_unknown_source_and_a_bad_limit(home: Path) -> None:
    bad_source = (await _run(action="pull", source="dropbox")).data
    assert bad_source["status"] == "input_error"
    bad_limit = (await _run(action="pull", limit="many")).data
    assert bad_limit["status"] == "input_error"


@pytest.mark.asyncio
async def test_notion_is_imported_only_with_a_token_and_only_meeting_pages(home: Path, monkeypatch) -> None:
    monkeypatch.setenv("GRANOLA_DB_PATH", str(home / "missing.sqlite"))
    calls: list[str] = []

    class _TokenNotion:
        api_key = "test-token"

        async def search(self, query: str, *, page_size: int = 25):
            calls.append(query)
            return [
                {
                    "object": "page",
                    "id": "p-meet",
                    "created_time": "2026-11-18T08:00:00+00:00",
                    "last_edited_time": "2026-11-19T08:00:00+00:00",
                    "properties": {"Name": {"type": "title", "title": [{"plain_text": "Weekly meeting notes"}]}},
                },
                {"object": "page", "id": "p-other", "properties": {"Name": {"type": "title", "title": [{"plain_text": "Grocery list"}]}}},
                {"object": "database", "id": "d1"},
            ]

        async def page_blocks(self, page_id: str, *, page_size: int = 100):
            return [
                {"type": "heading_2", "heading_2": {"rich_text": [{"plain_text": "Decisions"}]}},
                {"type": "bulleted_list_item", "bulleted_list_item": {"rich_text": [{"plain_text": "Hold the position"}]}},
                {"type": "image", "image": {}},
            ]

    monkeypatch.setattr(notes_mod, "NotionAdapter", _TokenNotion)
    out = (await _run(action="pull", source="notion")).data
    assert out["status"] == "ok"
    assert out["imported"] == 1
    assert calls == [""]
    note = next(n for n in (await _run(action="list", view="all")).data["rows"] if n["source"] == "notion")
    assert note["title"] == "Weekly meeting notes"
    assert note["body"] == "Decisions\nHold the position"

    monkeypatch.setattr(notes_mod, "NotionAdapter", _NoTokenNotion)
    skipped = (await _run(action="pull", source="notion")).data
    assert skipped["status"] == "not_configured"


@pytest.mark.asyncio
async def test_a_failing_source_is_named_even_when_another_source_imported(home: Path, monkeypatch) -> None:
    db = _granola_db(home / "notes.sqlite", [("m9", "Standup", "Ship Friday", "2026-11-22T10:00:00+00:00")])
    monkeypatch.setenv("GRANOLA_DB_PATH", str(db))

    class _BrokenNotion:
        api_key = "test-token"

        async def search(self, *_args, **_kwargs):
            raise ConnectionError("offline")

    monkeypatch.setattr(notes_mod, "NotionAdapter", _BrokenNotion)
    out = (await _run(action="pull", source="all")).data
    assert out["status"] == "ok"
    assert out["imported"] == 1
    assert out["sources"]["notion"]["status"] == "unreachable"
    assert "Notion" in out["reason"] and "ConnectionError" in out["reason"]


@pytest.mark.asyncio
async def test_a_failing_notion_call_is_reported_not_as_an_empty_result(home: Path, monkeypatch) -> None:
    monkeypatch.setenv("GRANOLA_DB_PATH", str(home / "missing.sqlite"))

    class _BrokenNotion:
        api_key = "test-token"

        async def search(self, *_args, **_kwargs):
            raise ConnectionError("offline")

    monkeypatch.setattr(notes_mod, "NotionAdapter", _BrokenNotion)
    out = (await _run(action="pull", source="notion")).data
    assert out["status"] == "unreachable"
    assert "ConnectionError" in out["reason"]
    assert out["imported"] == 0


def test_granola_rows_map_json_documents_to_plain_text_and_keep_missing_values_empty() -> None:
    doc = (
        '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Pricing review"}]},'
        '{"type":"paragraph","content":[{"type":"text","text":"Hold"}]}]}'
    )
    note = granola_mod.to_meeting_note({"id": "r9", "title": None, "notes_markdown": doc, "created_at": None})
    assert note["source_ref"] == "r9"
    assert note["title"] == ""
    assert note["body"] == "Pricing review\nHold"
    assert note["created_at"] is None
    nameless = granola_mod.to_meeting_note({"title": "Call", "created_at": "2026-11-01"})
    assert len(nameless["source_ref"]) == 16
    assert nameless == granola_mod.to_meeting_note({"title": "Call", "created_at": "2026-11-01"})
