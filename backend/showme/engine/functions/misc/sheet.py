"""SHEET — Spreadsheet (local workbook, XLSX import/export, autosave).

The workbook itself lives in the browser (ui/src/sheet). This handler reports the
state of the autosaved workspace file under the app data directory, so the palette
and the pane's footer can say whether work is saved on this machine. It never
fabricates rows: the `rows` list is always empty.
"""

from __future__ import annotations

from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.functions.misc._local_store import mark_local
from showme.sheet.xlsx_io import (
    COL_CAP,
    EXPORT_MAX_SHEETS,
    IMPORT_MAX_BYTES,
    ROW_CAP,
    SheetIOError,
    load_workspace,
)


@FunctionRegistry.register
class SHEETFunction(BaseFunction):
    code = "SHEET"
    name = "Spreadsheet"
    category = "misc"
    description = "Local spreadsheet: report whether the autosaved workspace exists on this machine."

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        # A local store on this machine, never a market feed.
        return mark_local(await self._run(instrument, **params))

    async def _run(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        action = str(params.get("action") or "status")
        if action != "status":
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={"status": "input_error", "reason": f"unknown action {action}", "rows": [], "count": 0},
            )
        try:
            doc = load_workspace()
        except SheetIOError as exc:
            return FunctionResult(
                code=self.code,
                instrument=None,
                warnings=[str(exc)],
                data={"status": "input_error", "reason": str(exc), "rows": [], "count": 0},
            )
        sheets = doc.get("sheets", []) if doc else []
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": "ready",
                "saved": doc is not None,
                "sheet_count": len(sheets) if isinstance(sheets, list) else 0,
                "saved_at": doc.get("saved_at") if doc else None,
                "rows": [],
                "count": 0,
                "limits": {
                    "row_cap": ROW_CAP,
                    "col_cap": COL_CAP,
                    "import_max_bytes": IMPORT_MAX_BYTES,
                    "export_max_sheets": EXPORT_MAX_SHEETS,
                },
            },
        )


__all__ = ["SHEETFunction"]
