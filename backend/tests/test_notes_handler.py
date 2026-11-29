"""NOTE handler behaviour: CRUD, symbols, validation, unreadable-store refusal and export."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from showme.engine.functions.misc.files import managed_root
from showme.engine.functions.misc.notes import NOTEFunction, body_mentions


@pytest.fixture
def home(tmp_path, monkeypatch) -> Path:
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    return tmp_path


def _store(home: Path) -> Path:
    return home / "state" / "notes.json"


async def _run(**params):
    return await NOTEFunction().execute(**params)


@pytest.mark.asyncio
async def test_empty_store_lists_no_notes_and_reports_empty(home: Path) -> None:
    out = (await _run(action="list")).data
    assert out["status"] == "empty"
    assert out["rows"] == []
    assert out["totals"] == {"total": 0, "active": 0, "favourites": 0, "archived": 0}


@pytest.mark.asyncio
async def test_save_then_get_round_trip_keeps_fields_and_symbols(home: Path) -> None:
    saved = (await _run(
        action="save",
        title="AAPL thesis",
        body="Watch $AAPL and $msft.",
        category="Equities",
        priority="high",
        sentiment="bullish",
        tags="Earnings, Margin Watch",
        tickers="NVDA, aapl",
    )).data
    assert saved["status"] == "saved" and saved["created"] is True
    note = saved["note"]
    assert note["tags"] == ["earnings", "margin-watch"]
    assert note["tickers"] == ["NVDA", "AAPL"]
    assert note["symbols"] == ["NVDA", "AAPL", "MSFT"]
    assert note["body_mentions"] == ["AAPL", "MSFT"]
    got = (await _run(action="get", id=note["id"])).data
    assert got["note"]["title"] == "AAPL thesis"
    assert got["as_of"] == note["updated_at"]


@pytest.mark.asyncio
async def test_title_is_required_and_nothing_is_stored(home: Path) -> None:
    result = await _run(action="save", title="   ", body="no title")
    assert result.data["status"] == "input_error"
    assert not _store(home).exists()


@pytest.mark.asyncio
async def test_update_keeps_created_and_moves_updated_at(home: Path) -> None:
    first = (await _run(action="save", title="one", body="a")).data["note"]
    second = (await _run(action="save", id=first["id"], body="b")).data
    assert second["created"] is False
    assert second["note"]["body"] == "b"
    assert second["note"]["title"] == "one"
    assert second["note"]["created_at"] == first["created_at"]


@pytest.mark.asyncio
async def test_update_unknown_id_is_input_error(home: Path) -> None:
    out = await _run(action="save", id="deadbeef0000", title="x")
    assert out.data["status"] == "input_error"


@pytest.mark.asyncio
async def test_invalid_priority_and_ticker_are_normalised_with_warnings(home: Path) -> None:
    result = await _run(action="save", title="t", priority="urgent", tickers="BAD TICKER!, IBM", sentiment="meh")
    note = result.data["note"]
    assert note["priority"] == "normal"
    assert note["sentiment"] == ""
    assert note["tickers"] == ["IBM"]
    assert any("priority" in w for w in result.warnings)
    assert any("BAD TICKER" in w for w in result.warnings)


@pytest.mark.asyncio
async def test_flag_favourite_and_archive_and_views(home: Path) -> None:
    a = (await _run(action="save", title="alpha")).data["note"]
    b = (await _run(action="save", title="beta")).data["note"]
    await _run(action="flag", id=a["id"], favourite=True)
    await _run(action="flag", id=b["id"], archived=True)
    totals = (await _run(action="list")).data["totals"]
    assert totals == {"total": 2, "active": 1, "favourites": 1, "archived": 1}
    fav = (await _run(action="list", view="favourites")).data["rows"]
    assert [r["title"] for r in fav] == ["alpha"]
    arch = (await _run(action="list", view="archived")).data["rows"]
    assert [r["title"] for r in arch] == ["beta"]


@pytest.mark.asyncio
async def test_flag_needs_a_value(home: Path) -> None:
    a = (await _run(action="save", title="alpha")).data["note"]
    out = await _run(action="flag", id=a["id"])
    assert out.data["status"] == "input_error"


@pytest.mark.asyncio
async def test_search_matches_title_body_tags_and_symbols(home: Path) -> None:
    await _run(action="save", title="Rates", body="duration view", tags="macro")
    await _run(action="save", title="Energy", tickers="XOM")
    by_body = (await _run(action="list", q="duration")).data["rows"]
    by_tag = (await _run(action="list", q="macro")).data["rows"]
    by_symbol = (await _run(action="list", q="xom")).data["rows"]
    assert [r["title"] for r in by_body] == ["Rates"]
    assert [r["title"] for r in by_tag] == ["Rates"]
    assert [r["title"] for r in by_symbol] == ["Energy"]


@pytest.mark.asyncio
async def test_category_counts_and_filter(home: Path) -> None:
    await _run(action="save", title="a", category="Macro")
    await _run(action="save", title="b", category="Macro")
    await _run(action="save", title="c")
    data = (await _run(action="list")).data
    counts = {c["name"]: c["count"] for c in data["categories"]}
    assert counts == {"General": 1, "Macro": 2}
    macro = (await _run(action="list", category="Macro")).data["rows"]
    assert len(macro) == 2


@pytest.mark.asyncio
async def test_sort_by_title_and_priority(home: Path) -> None:
    await _run(action="save", title="beta", priority="low")
    await _run(action="save", title="alpha", priority="high")
    by_title = (await _run(action="list", sort="title")).data["rows"]
    by_priority = (await _run(action="list", sort="priority")).data["rows"]
    assert [r["title"] for r in by_title] == ["alpha", "beta"]
    assert [r["title"] for r in by_priority][0] == "alpha"


@pytest.mark.asyncio
async def test_delete_removes_the_note(home: Path) -> None:
    a = (await _run(action="save", title="gone")).data["note"]
    assert (await _run(action="delete", id=a["id"])).data["status"] == "deleted"
    assert (await _run(action="get", id=a["id"])).data["status"] == "input_error"


@pytest.mark.asyncio
async def test_unreadable_store_refuses_changes_and_keeps_bytes(home: Path) -> None:
    store = _store(home)
    store.parent.mkdir(parents=True, exist_ok=True)
    store.write_text("{not json", encoding="utf-8")
    before = store.read_bytes()
    save = await _run(action="save", title="new")
    delete = await _run(action="delete", id="x")
    assert save.data["status"] == "input_error"
    assert delete.data["status"] == "input_error"
    assert store.read_bytes() == before


@pytest.mark.asyncio
async def test_unreadable_store_is_flagged_on_list(home: Path) -> None:
    store = _store(home)
    store.parent.mkdir(parents=True, exist_ok=True)
    store.write_text("[1, 2", encoding="utf-8")
    out = await _run(action="list")
    assert out.warnings and "unreadable" in out.warnings[0]


@pytest.mark.asyncio
async def test_export_writes_markdown_into_file_store_with_note_source(home: Path) -> None:
    a = (await _run(action="save", title="Q3 review", body="## Summary\n\n- ok", tickers="AAPL")).data["note"]
    out = (await _run(action="export", id=a["id"])).data
    assert out["status"] == "exported"
    row = out["file"]
    assert row["source"] == "NOTE"
    assert row["name"].endswith(".md")
    text = (managed_root() / row["name"]).read_text(encoding="utf-8")
    assert text.startswith("# Q3 review")
    assert "Tickers: AAPL" in text
    assert "## Summary" in text


@pytest.mark.asyncio
async def test_export_twice_overwrites_the_same_note_file(home: Path) -> None:
    a = (await _run(action="save", title="Same")).data["note"]
    first = (await _run(action="export", id=a["id"])).data["file"]["name"]
    second = (await _run(action="export", id=a["id"])).data["file"]["name"]
    assert first == second


@pytest.mark.asyncio
async def test_unknown_action_is_input_error(home: Path) -> None:
    out = await _run(action="explode")
    assert out.data["status"] == "input_error"


@pytest.mark.asyncio
async def test_rows_carry_updated_at_and_as_of(home: Path) -> None:
    (await _run(action="save", title="t")).data
    data = (await _run(action="list")).data
    assert data["as_of"]
    assert data["rows"][0]["updated_at"]


def test_body_mentions_strips_trailing_punctuation_and_dedupes() -> None:
    assert body_mentions("Buy $AAPL. Sell $aapl, hold $BRK.B.") == ["AAPL", "BRK.B"]


def test_body_mentions_ignores_money_amounts_and_words_with_a_dollar_inside() -> None:
    assert body_mentions("price 100$ and x$y and $ alone") == []
    assert json.dumps(body_mentions("")) == "[]"


@pytest.mark.asyncio
async def test_unreadable_store_reports_unreadable_status_not_empty(home: Path) -> None:
    """An unreadable notes file must not look like an empty notebook ("No notes yet")."""
    store = _store(home)
    store.parent.mkdir(parents=True, exist_ok=True)
    store.write_text("{broken", encoding="utf-8")
    out = await _run(action="list")
    assert out.data["status"] == "unreadable"
    assert out.data["totals"]["total"] == 0
