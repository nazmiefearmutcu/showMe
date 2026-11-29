"""XLSX import/export and workspace autosave for the SHEET pane.

Pure functions over bytes and JSON-compatible dicts so the routes stay thin and
the behaviour is testable without a running sidecar. openpyxl is already a
backend dependency; nothing new is installed.

Honesty rules:
- Import reads the cached values of formulas (openpyxl data_only), and says so in
  a notice. Formula text is not carried over.
- Rows and columns beyond the caps are dropped with a `truncated` flag and a
  notice per sheet, never silently.
"""

from __future__ import annotations

import base64
import binascii
import datetime as _dt
import io
import json
import math
import os
from typing import Any

from showme.app_paths import state_path

IMPORT_MAX_BYTES = 10 * 1024 * 1024
ROW_CAP = 10_000
COL_CAP = 200
EXPORT_MAX_SHEETS = 50
EXPORT_MAX_CELLS = 1_000_000
WORKSPACE_MAX_BYTES = 6 * 1024 * 1024
WORKSPACE_VERSION = 1
_XLSX_MAGIC = b"PK\x03\x04"


class SheetIOError(ValueError):
    """A request the user can fix (wrong file type, too large, malformed payload)."""


def _cell_json(value: Any) -> Any:
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        finite = value == value and value not in (float("inf"), float("-inf"))
        return value if finite else None
    if isinstance(value, _dt.datetime):
        at_midnight = value.time() == _dt.time(0, 0)
        return value.date().isoformat() if at_midnight else value.isoformat(sep=" ", timespec="seconds")
    if isinstance(value, (_dt.date, _dt.time)):
        return value.isoformat()
    return str(value)


def read_xlsx(data: bytes, row_cap: int = ROW_CAP, col_cap: int = COL_CAP) -> dict[str, Any]:
    """Parse an XLSX workbook into sheets of JSON cells, capped per sheet."""
    from openpyxl import load_workbook

    if not data:
        raise SheetIOError("The file is empty.")
    if len(data) > IMPORT_MAX_BYTES:
        raise SheetIOError(f"The file is larger than {IMPORT_MAX_BYTES // (1024 * 1024)} MB.")
    if not data.startswith(_XLSX_MAGIC):
        raise SheetIOError("The file is not an XLSX workbook (.xlsx).")
    try:
        wb = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    except Exception as exc:  # openpyxl raises many exception types for corrupt files
        raise SheetIOError(f"The workbook could not be read ({type(exc).__name__}).") from exc

    notices: list[str] = [
        "Formulas are imported as their last calculated values; formula text is not kept."
    ]
    sheets: list[dict[str, Any]] = []
    try:
        for ws in wb.worksheets:
            rows: list[list[Any]] = []
            truncated_rows = False
            truncated_cols = False
            for raw_row in ws.iter_rows(values_only=True):
                if len(rows) >= row_cap:
                    truncated_rows = True
                    break
                row = list(raw_row)
                if len(row) > col_cap:
                    truncated_cols = True
                    row = row[:col_cap]
                rows.append([_cell_json(v) for v in row])
            # Trailing blank rows and columns are not data; trim them so a sheet
            # formatted far down does not look like a million-row table.
            while rows and all(v is None for v in rows[-1]):
                rows.pop()
            width = max((len(r) for r in rows), default=0)
            while width > 0 and all(len(r) < width or r[width - 1] is None for r in rows):
                width -= 1
            rows = [r[:width] for r in rows]
            sheet_notices: list[str] = []
            if truncated_rows:
                sheet_notices.append(
                    f"Only the first {row_cap:,} rows were imported; the rest of the sheet was not loaded."
                )
            if truncated_cols:
                sheet_notices.append(f"Only the first {col_cap} columns were imported.")
            sheets.append(
                {
                    "name": str(ws.title),
                    "rows": rows,
                    "truncated": truncated_rows or truncated_cols,
                    "notices": sheet_notices,
                }
            )
    finally:
        wb.close()
    if not sheets:
        raise SheetIOError("The workbook has no sheets.")
    return {"sheets": sheets, "notices": notices, "row_cap": row_cap, "col_cap": col_cap}


def _safe_sheet_title(raw: str, taken: set[str]) -> str:
    name = str(raw or "")[:31]
    for ch in "[]:*?/\\":
        name = name.replace(ch, "_")
    name = name.strip("'") or "Sheet"
    candidate, n = name, 2
    while candidate.lower() in taken:
        suffix = f" {n}"
        candidate = name[: 31 - len(suffix)] + suffix
        n += 1
    taken.add(candidate.lower())
    return candidate


def write_xlsx(sheets: list[dict[str, Any]]) -> bytes:
    """Build an XLSX workbook. Each sheet is {"name": str, "rows": [[cell, ...], ...]}.

    A cell is a number, bool, null, text, or {"formula": "=..."} (written as a live
    formula so Excel recalculates it).
    """
    from openpyxl import Workbook
    from openpyxl.utils.exceptions import IllegalCharacterError

    if not isinstance(sheets, list) or not sheets:
        raise SheetIOError("Nothing to export: the workbook has no sheets.")
    if len(sheets) > EXPORT_MAX_SHEETS:
        raise SheetIOError(f"At most {EXPORT_MAX_SHEETS} sheets can be exported at once.")
    wb = Workbook()
    wb.remove(wb.active)
    taken: set[str] = set()
    total = 0
    for sheet in sheets:
        if not isinstance(sheet, dict) or not isinstance(sheet.get("rows"), list):
            raise SheetIOError("Each sheet needs a name and a list of rows.")
        ws = wb.create_sheet(title=_safe_sheet_title(sheet.get("name", ""), taken))
        for r_idx, row in enumerate(sheet["rows"], start=1):
            if not isinstance(row, list):
                raise SheetIOError("Each row must be a list of cells.")
            total += len(row)
            if total > EXPORT_MAX_CELLS:
                raise SheetIOError(f"The export is larger than {EXPORT_MAX_CELLS:,} cells.")
            for c_idx, cell in enumerate(row, start=1):
                if cell is None:
                    continue
                if isinstance(cell, bool) or isinstance(cell, (int, float)):
                    if isinstance(cell, float) and not math.isfinite(cell):
                        raise SheetIOError("A cell holds NaN or infinity, which XLSX cannot store.")
                    ws.cell(row=r_idx, column=c_idx, value=cell)
                elif isinstance(cell, str):
                    try:
                        target = ws.cell(row=r_idx, column=c_idx, value=cell)
                    except IllegalCharacterError as exc:
                        raise SheetIOError("A cell holds a character XLSX cannot store.") from exc
                    target.data_type = "s"  # text stays text, even when it starts with '='
                elif isinstance(cell, dict):
                    formula = cell.get("formula")
                    if not isinstance(formula, str) or not formula.startswith("=") or len(formula) > 8192:
                        raise SheetIOError("A formula cell must hold text starting with '=' (8 KB max).")
                    try:
                        ws.cell(row=r_idx, column=c_idx, value=formula)
                    except IllegalCharacterError as exc:
                        raise SheetIOError("A formula holds a character XLSX cannot store.") from exc
                else:
                    raise SheetIOError("Unsupported cell value.")
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def decode_base64(text: str) -> bytes:
    try:
        return base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise SheetIOError("The file data is not valid base64.") from exc


def workspace_path():
    return state_path(os.path.join("sheet", "workspace.json"))


def load_workspace() -> dict[str, Any] | None:
    path = workspace_path()
    if not path.exists():
        return None
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise SheetIOError("The saved workspace could not be read; it was left untouched.") from exc
    if not isinstance(doc, dict) or doc.get("version") != WORKSPACE_VERSION:
        raise SheetIOError("The saved workspace has an unknown format; it was left untouched.")
    return doc


def save_workspace(doc: dict[str, Any]) -> dict[str, Any]:
    """Validate and atomically write the workspace. Returns the saved-at stamp."""
    if not isinstance(doc, dict) or doc.get("version") != WORKSPACE_VERSION:
        raise SheetIOError("Workspace must be an object with version 1.")
    sheets = doc.get("sheets")
    if not isinstance(sheets, list) or not sheets or len(sheets) > EXPORT_MAX_SHEETS:
        raise SheetIOError("Workspace must hold between 1 and 50 sheets.")
    for sheet in sheets:
        if not isinstance(sheet, dict) or not isinstance(sheet.get("name"), str):
            raise SheetIOError("Each sheet needs a name.")
        if not isinstance(sheet.get("cells"), list):
            raise SheetIOError("Each sheet needs a cells list.")
    text = json.dumps(doc, ensure_ascii=False, separators=(",", ":"))
    if len(text.encode("utf-8")) > WORKSPACE_MAX_BYTES:
        raise SheetIOError("The workspace is larger than 6 MB; export it to XLSX instead.")
    saved_at = _dt.datetime.now(tz=_dt.timezone.utc).isoformat()
    stamped = {**doc, "saved_at": saved_at}
    text = json.dumps(stamped, ensure_ascii=False, separators=(",", ":"))
    path = workspace_path()
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)
    return {"saved_at": saved_at, "sheet_count": len(sheets)}


__all__ = [
    "COL_CAP",
    "EXPORT_MAX_CELLS",
    "EXPORT_MAX_SHEETS",
    "IMPORT_MAX_BYTES",
    "ROW_CAP",
    "SheetIOError",
    "WORKSPACE_MAX_BYTES",
    "WORKSPACE_VERSION",
    "decode_base64",
    "load_workspace",
    "read_xlsx",
    "save_workspace",
    "workspace_path",
    "write_xlsx",
]
