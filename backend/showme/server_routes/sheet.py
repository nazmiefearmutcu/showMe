"""SHEET routes: autosaved workspace and XLSX import/export."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException
from fastapi.responses import JSONResponse

from . import AppDeps


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    @router.get("/api/sheet/workspace")
    async def sheet_workspace_get() -> dict[str, Any]:
        from showme.sheet.xlsx_io import SheetIOError, load_workspace

        try:
            doc = load_workspace()
        except SheetIOError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        return {"workspace": doc}

    @router.put("/api/sheet/workspace")
    async def sheet_workspace_put(body: dict[str, Any]) -> dict[str, Any]:
        from showme.sheet.xlsx_io import SheetIOError, save_workspace

        doc = body.get("workspace")
        if not isinstance(doc, dict):
            raise HTTPException(status_code=400, detail="workspace object is required")
        try:
            stamp = save_workspace(doc)
        except SheetIOError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"ok": True, **stamp}

    @router.post("/api/sheet/xlsx/import")
    async def sheet_xlsx_import(body: dict[str, Any]) -> Any:
        from showme.sheet.xlsx_io import SheetIOError, decode_base64, read_xlsx

        encoded = body.get("data_base64")
        if not isinstance(encoded, str) or not encoded:
            raise HTTPException(status_code=400, detail="data_base64 is required")
        try:
            return read_xlsx(decode_base64(encoded))
        except SheetIOError as exc:
            return JSONResponse(status_code=422, content={"detail": str(exc)})

    @router.post("/api/sheet/xlsx/export")
    async def sheet_xlsx_export(body: dict[str, Any]) -> Any:
        from showme.sheet.xlsx_io import SheetIOError, write_xlsx
        import base64

        try:
            payload = write_xlsx(body.get("sheets"))
        except SheetIOError as exc:
            return JSONResponse(status_code=422, content={"detail": str(exc)})
        return {
            "filename_hint": "workbook.xlsx",
            "data_base64": base64.b64encode(payload).decode("ascii"),
            "bytes": len(payload),
        }

    app.include_router(router)
