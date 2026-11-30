"""FILES handler behaviour: writes with source, safe names, rename, recoverable delete, preview, budget."""

from __future__ import annotations

import base64
from pathlib import Path

import pytest

from showme.engine.functions.misc.files import FILESFunction, managed_root, safe_name, write_managed_file


@pytest.fixture
def home(tmp_path, monkeypatch) -> Path:
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    return tmp_path


async def _run(**params):
    return await FILESFunction().execute(**params)


@pytest.mark.asyncio
async def test_empty_store_reports_empty(home: Path) -> None:
    out = (await _run(action="list")).data
    assert out["status"] == "empty"
    assert out["rows"] == []
    assert out["storage"]["used_bytes"] == 0
    assert out["storage"]["budget_bytes"] is None
    assert out["storage"]["used_pct"] is None


@pytest.mark.asyncio
async def test_upload_text_records_source_and_size(home: Path) -> None:
    out = await _run(action="upload", name="notes.txt", content="hello")
    assert out.data["status"] == "saved"
    row = out.data["row"]
    assert row["source"] == "UPLOAD"
    assert row["size_bytes"] == 5
    listed = (await _run(action="list")).data["rows"]
    assert [r["name"] for r in listed] == ["notes.txt"]
    assert listed[0]["source"] == "UPLOAD"


@pytest.mark.asyncio
async def test_upload_base64_stores_exact_bytes(home: Path) -> None:
    payload = b"\x00\x01\x02binary"
    out = await _run(action="upload", name="blob.bin", content=base64.b64encode(payload).decode(), encoding="base64")
    assert out.data["status"] == "saved"
    assert (managed_root() / "blob.bin").read_bytes() == payload


@pytest.mark.asyncio
async def test_invalid_base64_is_input_error_and_nothing_written(home: Path) -> None:
    out = await _run(action="upload", name="bad.bin", content="@@@not base64", encoding="base64")
    assert out.data["status"] == "input_error"
    assert not (managed_root() / "bad.bin").exists()


@pytest.mark.asyncio
async def test_path_separators_and_dot_names_are_refused(home: Path) -> None:
    for bad in ("../escape.txt", "sub/x.txt", "..\\x.txt", ".hidden", "   ", "a:b.txt"):
        out = await _run(action="upload", name=bad, content="x")
        assert out.data["status"] == "input_error", bad
    assert not (home / "state" / "escape.txt").exists()


def test_safe_name_reasons() -> None:
    with pytest.raises(ValueError, match="empty"):
        safe_name("  ")
    with pytest.raises(ValueError, match="dot"):
        safe_name(".env")
    with pytest.raises(ValueError, match="not allowed"):
        safe_name("a/b")
    assert safe_name("  report.md ") == "report.md"


@pytest.mark.asyncio
async def test_save_as_duplicate_gets_suffix_unless_overwrite(home: Path) -> None:
    await _run(action="save_as", name="report.txt", content="one")
    dup = await _run(action="save_as", name="report.txt", content="two")
    assert dup.data["saved_as"] == "report (2).txt"
    assert dup.data["renamed_to_avoid_overwrite"] is True
    assert dup.warnings
    assert dup.data["source"] == "SAVE_AS"
    same = await _run(action="save_as", name="report.txt", content="three", overwrite=True)
    assert same.data["saved_as"] == "report.txt"
    assert (managed_root() / "report.txt").read_text() == "three"


@pytest.mark.asyncio
async def test_rename_moves_the_recorded_source_with_the_file(home: Path) -> None:
    await _run(action="upload", name="old.txt", content="x")
    out = await _run(action="rename", name="old.txt", new_name="new.txt")
    assert out.data["status"] == "renamed"
    rows = (await _run(action="list")).data["rows"]
    assert [(r["name"], r["source"]) for r in rows] == [("new.txt", "UPLOAD")]


@pytest.mark.asyncio
async def test_rename_conflict_and_missing_are_input_errors(home: Path) -> None:
    await _run(action="upload", name="a.txt", content="x")
    await _run(action="upload", name="b.txt", content="y")
    conflict = await _run(action="rename", name="a.txt", new_name="b.txt")
    missing = await _run(action="rename", name="ghost.txt", new_name="c.txt")
    assert conflict.data["status"] == "input_error"
    assert missing.data["status"] == "input_error"


@pytest.mark.asyncio
async def test_delete_is_recoverable_and_restore_brings_back_source(home: Path) -> None:
    await _run(action="upload", name="a.txt", content="alpha")
    await _run(action="upload", name="b.txt", content="beta")
    out = await _run(action="delete", names="a.txt,b.txt")
    assert out.data["count"] == 2
    assert out.data["recoverable"] is True
    assert list(managed_root().iterdir()) == []
    listing = (await _run(action="list")).data
    assert listing["trash"]["count"] == 2
    trash_name = listing["trash"]["items"][0]["trash_name"]
    restored = await _run(action="restore", trash_name=trash_name)
    assert restored.data["status"] == "restored"
    assert restored.data["row"]["source"] == "UPLOAD"
    assert (managed_root() / restored.data["restored_as"]).read_text() == (
        "alpha" if restored.data["restored_as"] == "a.txt" else "beta"
    )


@pytest.mark.asyncio
async def test_delete_reports_missing_names_without_failing_the_rest(home: Path) -> None:
    await _run(action="upload", name="a.txt", content="alpha")
    out = await _run(action="delete", names=["a.txt", "ghost.txt"])
    assert out.data["deleted"] == ["a.txt"]
    assert out.data["failed"] == [{"name": "ghost.txt", "reason": "not found in the managed store"}]
    assert out.data["status"] == "deleted"


@pytest.mark.asyncio
async def test_restore_unknown_trash_item_is_input_error(home: Path) -> None:
    out = await _run(action="restore", trash_name="20000101T000000000000Z__abc123__x.txt")
    assert out.data["status"] == "input_error"


@pytest.mark.asyncio
async def test_restore_rejects_path_like_trash_name(home: Path) -> None:
    out = await _run(action="restore", trash_name="../../etc")
    assert out.data["status"] == "input_error"


@pytest.mark.asyncio
async def test_preview_text_is_returned_with_no_notice(home: Path) -> None:
    await _run(action="upload", name="small.md", content="# Title\n\nbody")
    out = (await _run(action="preview", name="small.md")).data
    assert out["text"] == "# Title\n\nbody"
    assert out["binary"] is False and out["truncated"] is False and out["notice"] is None


@pytest.mark.asyncio
async def test_preview_caps_at_64k_characters_and_says_so(home: Path) -> None:
    await _run(action="upload", name="big.txt", content="a" * 70_000)
    out = (await _run(action="preview", name="big.txt")).data
    assert len(out["text"]) == 65_536
    assert out["truncated"] is True
    assert out["total_bytes"] == 70_000
    assert "65,536" in out["notice"]


@pytest.mark.asyncio
async def test_preview_detects_binary_without_showing_text(home: Path) -> None:
    await _run(action="upload", name="data.bin", content=base64.b64encode(b"ab\x00cd").decode(), encoding="base64")
    out = (await _run(action="preview", name="data.bin")).data
    assert out["binary"] is True
    assert out["text"] is None
    assert "Binary" in out["notice"]


@pytest.mark.asyncio
async def test_preview_empty_file_state(home: Path) -> None:
    await _run(action="upload", name="empty.txt", content="")
    out = (await _run(action="preview", name="empty.txt")).data
    assert out["empty"] is True
    assert out["text"] is None
    assert out["notice"] == "This file is empty."


@pytest.mark.asyncio
async def test_preview_missing_file_is_input_error(home: Path) -> None:
    out = await _run(action="preview", name="ghost.txt")
    assert out.data["status"] == "input_error"


@pytest.mark.asyncio
async def test_budget_is_a_guideline_and_percentage(home: Path) -> None:
    await _run(action="upload", name="a.txt", content="x" * 1024)
    out = (await _run(action="list", budget_mb="1")).data
    assert out["storage"]["budget_bytes"] == 1024 * 1024
    assert out["storage"]["used_pct"] == round(1024 / (1024 * 1024) * 100, 2)
    assert out["storage"]["budget_is_guideline"] is True
    assert out["storage"]["over_budget"] is False


@pytest.mark.asyncio
async def test_invalid_budget_applies_no_budget_and_warns(home: Path) -> None:
    out = await _run(action="list", budget_mb="lots")
    assert out.data["storage"]["budget_bytes"] is None
    assert any("budget_mb" in w for w in out.warnings)


@pytest.mark.asyncio
async def test_list_filters_by_type_query_and_source(home: Path) -> None:
    await _run(action="upload", name="one.csv", content="a,b")
    await _run(action="save_as", name="two.md", content="# t")
    assert [r["name"] for r in (await _run(action="list", type="csv")).data["rows"]] == ["one.csv"]
    assert [r["name"] for r in (await _run(action="list", q="TWO")).data["rows"]] == ["two.md"]
    assert [r["name"] for r in (await _run(action="list", source="SAVE_AS")).data["rows"]] == ["two.md"]


@pytest.mark.asyncio
async def test_files_without_a_record_report_unknown_source(home: Path) -> None:
    (managed_root() / "external.txt").write_text("made outside showMe", encoding="utf-8")
    out = (await _run(action="list")).data
    assert out["rows"][0]["source"] == "UNKNOWN"
    assert out["rows"][0]["source_recorded"] is False
    assert out["unrecorded_files"] == 1


@pytest.mark.asyncio
async def test_unreadable_index_refuses_writes_and_keeps_bytes(home: Path) -> None:
    index = home / "state" / "files_index.json"
    index.parent.mkdir(parents=True, exist_ok=True)
    index.write_text("{broken", encoding="utf-8")
    before = index.read_bytes()
    out = await _run(action="upload", name="x.txt", content="x")
    assert out.data["status"] == "write_error"
    assert index.read_bytes() == before


@pytest.mark.asyncio
async def test_unknown_action_is_input_error(home: Path) -> None:
    out = await _run(action="shred")
    assert out.data["status"] == "input_error"


def test_write_managed_file_rejects_unknown_source(home: Path) -> None:
    with pytest.raises(ValueError, match="unknown write source"):
        write_managed_file("x.txt", b"x", source="BOGUS")


def test_write_managed_file_rejects_oversize(home: Path) -> None:
    with pytest.raises(ValueError, match="larger than"):
        write_managed_file("big.bin", b"\x00" * (20 * 1024 * 1024 + 1), source="UPLOAD")


@pytest.mark.asyncio
async def test_oversize_base64_is_refused_before_decoding(home: Path) -> None:
    """The 20 MB cap applies to the encoded text too, so a huge payload is never decoded."""
    from showme.engine.functions.misc.files import MAX_WRITE_BYTES

    huge = "A" * ((MAX_WRITE_BYTES * 4) // 3 + 1024)
    out = await _run(action="upload", name="big.bin", content=huge, encoding="base64")
    assert out.data["status"] == "input_error"
    assert "MB limit" in out.data["reason"]
    assert not any(managed_root().iterdir())


@pytest.mark.asyncio
async def test_rename_is_rolled_back_when_the_index_cannot_be_written(home: Path, monkeypatch) -> None:
    """If the index write fails after the rename, the file must return to its old name."""
    import showme.engine.functions.misc.files as files_mod

    await _run(action="upload", name="a.txt", content="x")
    real_write = files_mod._write_json

    def failing_write(path, value):  # noqa: ANN001
        if path == files_mod._index_file():
            raise OSError("disk full")
        real_write(path, value)

    monkeypatch.setattr(files_mod, "_write_json", failing_write)
    out = await _run(action="rename", name="a.txt", new_name="b.txt")
    assert out.data["status"] == "write_error"
    assert (managed_root() / "a.txt").is_file()
    assert not (managed_root() / "b.txt").exists()


def test_classify_write_error_maps_each_cause_to_its_own_category() -> None:
    import errno as _errno

    from showme.engine.functions.misc.files import classify_write_error

    assert classify_write_error(PermissionError(_errno.EACCES, "denied")) == "permission_denied"
    assert classify_write_error(FileNotFoundError(_errno.ENOENT, "gone")) == "folder_missing"
    assert classify_write_error(OSError(_errno.ENOSPC, "full")) == "disk_full"
    assert classify_write_error(PermissionError(_errno.EACCES, "locked"), "replace") == "file_locked"
    assert classify_write_error(OSError(_errno.EIO, "io"), "write") == "incomplete_write"
    assert classify_write_error(OSError(_errno.EIO, "io"), "open") == "write_failed"


async def test_index_unreadable_reports_its_own_category(home: Path) -> None:
    index = home / "state" / "files_index.json"
    index.parent.mkdir(parents=True, exist_ok=True)
    index.write_text("{broken", encoding="utf-8")
    out = await _run(action="upload", name="x.txt", content="x")
    assert out.data["status"] == "write_error"
    assert out.data["category"] == "index_unreadable"
    assert "unreadable" in out.data["reason"]


async def test_failed_write_leaves_existing_file_and_reports_incomplete_write(
    home: Path, monkeypatch
) -> None:
    import showme.engine.functions.misc.files as files_mod

    await _run(action="upload", name="keep.txt", content="original")
    real_open = open

    def broken_open(path, mode="r", *args, **kwargs):  # noqa: ANN001
        if "wb" in mode and str(path).endswith(".part"):
            class _Boom:
                def __enter__(self):
                    return self

                def __exit__(self, *exc):
                    return False

                def write(self, data):  # noqa: ANN001
                    raise OSError(5, "Input/output error")

            return _Boom()
        return real_open(path, mode, *args, **kwargs)

    monkeypatch.setattr(files_mod, "open", broken_open, raising=False)
    out = await _run(action="save_as", name="keep.txt", content="new", overwrite=True)
    assert out.data["status"] == "write_error"
    assert out.data["category"] == "incomplete_write"
    assert (managed_root() / "keep.txt").read_text(encoding="utf-8") == "original"


def test_file_write_error_carries_category_text() -> None:
    from showme.engine.functions.misc.files import FileWriteError

    err = FileWriteError("disk_full", "write: No space left")
    assert err.category == "disk_full"
    assert "disk is full" in str(err)
    assert FileWriteError("not-a-category").category == "write_failed"


@pytest.mark.asyncio
async def test_sheet_export_is_stored_with_source_sheet(home: Path) -> None:
    # SHEET's XLSX export writes into the managed store, recorded as SHEET (not SAVE_AS).
    content = base64.b64encode(b"PK\x03\x04workbook").decode("ascii")
    out = await _run(action="sheet_export", name="workbook.xlsx", content=content, encoding="base64")
    assert out.data["status"] == "saved"
    assert out.data["row"]["source"] == "SHEET"
    assert out.data["source"] == "SHEET"
    listed = (await _run(action="list", source="SHEET")).data["rows"]
    assert [r["name"] for r in listed] == ["workbook.xlsx"]
    assert (managed_root() / "workbook.xlsx").read_bytes() == b"PK\x03\x04workbook"


@pytest.mark.asyncio
async def test_sheet_export_duplicate_name_is_suffixed(home: Path) -> None:
    content = base64.b64encode(b"first").decode("ascii")
    await _run(action="sheet_export", name="book.xlsx", content=content, encoding="base64")
    again = await _run(action="sheet_export", name="book.xlsx", content=content, encoding="base64")
    assert again.data["saved_as"] == "book (2).xlsx"
    assert again.data["source"] == "SHEET"


@pytest.mark.asyncio
async def test_resolve_returns_the_on_disk_path_of_a_managed_file(home: Path) -> None:
    await _run(action="upload", name="report.txt", content="hi")
    out = await _run(action="resolve", name="report.txt")
    assert out.data["status"] == "ok"
    assert Path(out.data["path"]) == (managed_root() / "report.txt").resolve()
    assert out.data["size_bytes"] == 2


@pytest.mark.asyncio
async def test_resolve_refuses_path_like_and_missing_names(home: Path) -> None:
    traversal = await _run(action="resolve", name="../secret.txt")
    assert traversal.data["status"] == "input_error"
    missing = await _run(action="resolve", name="ghost.txt")
    assert missing.data["status"] == "input_error"
    assert "may have been moved" in missing.data["reason"]


def test_files_handler_is_registered_for_dispatch() -> None:
    from showme.engine.core.base_function import FunctionRegistry

    assert FunctionRegistry.get("FILES") is not None


@pytest.mark.asyncio
async def test_full_preview_returns_whole_file_beyond_the_64k_cap(home: Path) -> None:
    # BQUANT opens a saved .ipynb with full=True; the default preview stays capped.
    body = "x" * 70_000
    await _run(action="upload", name="nb.ipynb", content=body)
    out = (await _run(action="preview", name="nb.ipynb", full=True)).data
    assert out["truncated"] is False
    assert out["text"] == body
    assert out["notice"] is None


@pytest.mark.asyncio
async def test_full_preview_refuses_files_above_the_write_limit(home: Path, monkeypatch) -> None:
    import showme.engine.functions.misc.files as files_mod

    await _run(action="upload", name="huge.ipynb", content="x" * 2_000)
    monkeypatch.setattr(files_mod, "MAX_WRITE_BYTES", 1_000)
    out = await _run(action="preview", name="huge.ipynb", full=True)
    assert out.data["status"] == "input_error"
    assert "limit" in out.data["reason"]
