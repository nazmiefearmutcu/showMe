"""SHEET: XLSX import/export, row caps, workspace autosave, registration (no network)."""
from __future__ import annotations

import base64
import io
import json
from pathlib import Path

import pytest
from openpyxl import Workbook, load_workbook

from showme.engine.core.base_function import FunctionRegistry
from showme.sheet import xlsx_io
from showme.sheet.xlsx_io import (
    SheetIOError,
    decode_base64,
    load_workspace,
    read_xlsx,
    save_workspace,
    write_xlsx,
)


@pytest.fixture(autouse=True)
def _isolated_home(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    return tmp_path


def _xlsx_bytes(rows, title="Data") -> bytes:
    wb = Workbook()
    ws = wb.active
    ws.title = title
    for row in rows:
        ws.append(row)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def test_sheet_function_is_registered():
    from showme.engine.services.function_factory import _ensure_functions_registered

    _ensure_functions_registered()
    assert FunctionRegistry.get("SHEET") is not None
    assert FunctionRegistry.get("sheet") is not None


def test_write_then_read_round_trip_keeps_values():
    payload = write_xlsx(
        [
            {
                "name": "Prices",
                "rows": [
                    ["Ticker", "Price", "Live"],
                    ["AAA", 12.5, True],
                    ["BBB", None, "=not a formula"],
                    [{"formula": "=B2*2"}],
                ],
            }
        ]
    )
    out = read_xlsx(payload)
    sheet = out["sheets"][0]
    assert sheet["name"] == "Prices"
    assert sheet["rows"][0] == ["Ticker", "Price", "Live"]
    assert sheet["rows"][1] == ["AAA", 12.5, True]
    # Text that starts with '=' stays text (data_type "s"), it is not evaluated.
    assert sheet["rows"][2] == ["BBB", None, "=not a formula"]
    assert sheet["truncated"] is False


def test_formula_is_written_as_live_formula():
    payload = write_xlsx([{"name": "S", "rows": [[1], [2], [{"formula": "=SUM(A1:A2)"}]]}])
    wb = load_workbook(io.BytesIO(payload))  # formula text, not cached values
    assert wb["S"]["A3"].value == "=SUM(A1:A2)"


def test_import_notes_that_formulas_come_as_values():
    out = read_xlsx(_xlsx_bytes([["x"]]))
    assert any("last calculated values" in n for n in out["notices"])


def test_row_cap_truncates_with_notice():
    rows = [[i, i * 2] for i in range(25)]
    out = read_xlsx(_xlsx_bytes(rows), row_cap=10)
    sheet = out["sheets"][0]
    assert len(sheet["rows"]) == 10
    assert sheet["truncated"] is True
    assert any("first 10 rows" in n for n in sheet["notices"])
    assert out["row_cap"] == 10


def test_column_cap_truncates_with_notice():
    rows = [[1, 2, 3, 4]]
    out = read_xlsx(_xlsx_bytes(rows), col_cap=2)
    sheet = out["sheets"][0]
    assert sheet["rows"] == [[1, 2]]
    assert sheet["truncated"] is True
    assert any("first 2 columns" in n for n in sheet["notices"])


def test_trailing_blank_rows_and_columns_are_trimmed():
    rows = [["a", None, None], [None, None, None], ["b", None, None]]
    out = read_xlsx(_xlsx_bytes(rows))
    assert out["sheets"][0]["rows"] == [["a"], [None], ["b"]]


def test_multi_sheet_import_keeps_every_sheet():
    wb = Workbook()
    wb.active.title = "One"
    wb.active.append([1])
    wb.create_sheet("Two").append([2])
    buf = io.BytesIO()
    wb.save(buf)
    out = read_xlsx(buf.getvalue())
    assert [s["name"] for s in out["sheets"]] == ["One", "Two"]


def test_dates_become_iso_text():
    import datetime as dt

    out = read_xlsx(_xlsx_bytes([[dt.date(2024, 1, 31)], [dt.datetime(2024, 1, 31, 9, 30)]]))
    assert out["sheets"][0]["rows"] == [["2024-01-31"], ["2024-01-31 09:30:00"]]


def test_non_xlsx_bytes_are_rejected():
    with pytest.raises(SheetIOError, match="not an XLSX"):
        read_xlsx(b"a,b,c\n1,2,3\n")


def test_empty_and_oversized_files_are_rejected():
    with pytest.raises(SheetIOError, match="empty"):
        read_xlsx(b"")
    with pytest.raises(SheetIOError, match="larger than"):
        read_xlsx(b"PK\x03\x04" + b"0" * (xlsx_io.IMPORT_MAX_BYTES + 1))


def test_corrupt_zip_is_reported_not_raised_raw():
    with pytest.raises(SheetIOError, match="could not be read"):
        read_xlsx(b"PK\x03\x04garbage-not-a-zip")


def test_export_rejects_bad_shapes():
    with pytest.raises(SheetIOError):
        write_xlsx([])
    with pytest.raises(SheetIOError, match="starting with '='"):
        write_xlsx([{"name": "S", "rows": [[{"formula": "SUM(A1)"}]]}])
    with pytest.raises(SheetIOError, match="Unsupported"):
        write_xlsx([{"name": "S", "rows": [[object()]]}])
    with pytest.raises(SheetIOError, match="At most"):
        write_xlsx([{"name": f"S{i}", "rows": []} for i in range(xlsx_io.EXPORT_MAX_SHEETS + 1)])


def test_export_sanitises_and_dedupes_sheet_names():
    payload = write_xlsx(
        [
            {"name": "a/b:c", "rows": [[1]]},
            {"name": "A_B_C", "rows": [[2]]},
            {"name": "", "rows": [[3]]},
        ]
    )
    wb = load_workbook(io.BytesIO(payload))
    names = wb.sheetnames
    assert len(set(n.lower() for n in names)) == 3
    assert all(len(n) <= 31 for n in names)
    assert not any(ch in n for n in names for ch in "[]:*?/\\")


def test_base64_decoding_rejects_garbage():
    assert decode_base64(base64.b64encode(b"PK").decode()) == b"PK"
    with pytest.raises(SheetIOError, match="base64"):
        decode_base64("not base64 !!")


def test_workspace_round_trip_and_stamp(tmp_path: Path):
    assert load_workspace() is None
    doc = {"version": 1, "sheets": [{"name": "Sheet1", "cells": [[0, 0, 5]]}]}
    stamp = save_workspace(doc)
    assert stamp["sheet_count"] == 1
    loaded = load_workspace()
    assert loaded is not None
    assert loaded["sheets"] == doc["sheets"]
    assert loaded["saved_at"] == stamp["saved_at"]
    assert (tmp_path / "state" / "sheet" / "workspace.json").exists()


def test_workspace_rejects_bad_documents():
    with pytest.raises(SheetIOError, match="version 1"):
        save_workspace({"version": 2, "sheets": []})
    with pytest.raises(SheetIOError, match="between 1 and 50"):
        save_workspace({"version": 1, "sheets": []})
    with pytest.raises(SheetIOError, match="name"):
        save_workspace({"version": 1, "sheets": [{"cells": []}]})
    with pytest.raises(SheetIOError, match="cells"):
        save_workspace({"version": 1, "sheets": [{"name": "S"}]})


def test_workspace_size_cap():
    big = "x" * (xlsx_io.WORKSPACE_MAX_BYTES + 10)
    doc = {"version": 1, "sheets": [{"name": "S", "cells": [[0, 0, big]]}]}
    with pytest.raises(SheetIOError, match="larger than 6 MB"):
        save_workspace(doc)


def test_corrupt_workspace_is_left_untouched(tmp_path: Path):
    path = xlsx_io.workspace_path()
    path.write_text("{not json", encoding="utf-8")
    with pytest.raises(SheetIOError, match="left untouched"):
        load_workspace()
    assert path.read_text(encoding="utf-8") == "{not json"


def test_handler_status_reports_saved_workspace_and_never_rows():
    import asyncio

    from showme.engine.functions.misc.sheet import SHEETFunction

    fn = SHEETFunction()
    empty = asyncio.run(fn.execute())
    assert empty.data["status"] == "ready"
    assert empty.data["saved"] is False
    assert empty.data["rows"] == []
    assert empty.data["count"] == 0

    save_workspace({"version": 1, "sheets": [{"name": "S", "cells": []}, {"name": "T", "cells": []}]})
    saved = asyncio.run(fn.execute())
    assert saved.data["saved"] is True
    assert saved.data["sheet_count"] == 2
    assert saved.data["rows"] == []


def test_handler_rejects_unknown_action():
    import asyncio

    from showme.engine.functions.misc.sheet import SHEETFunction

    out = asyncio.run(SHEETFunction().execute(action="delete_everything"))
    assert out.data["status"] == "input_error"


def test_json_export_is_serialisable():
    payload = write_xlsx([{"name": "S", "rows": [["a", 1]]}])
    json.dumps({"data_base64": base64.b64encode(payload).decode("ascii")})


def test_xlsx_export_rejects_non_finite_numbers():
    import pytest

    from showme.sheet.xlsx_io import SheetIOError, write_xlsx

    with pytest.raises(SheetIOError):
        write_xlsx([{"name": "S", "rows": [[float("nan")]]}])
    with pytest.raises(SheetIOError):
        write_xlsx([{"name": "S", "rows": [[float("inf")]]}])
