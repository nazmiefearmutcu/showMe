"""Named portfolios, their import/export, and saved CIDX definitions.

Routes:
  GET    /api/portfolio/named                         list named portfolios
  POST   /api/portfolio/named                         create {name, base_ccy?}
  GET    /api/portfolio/named/template                blank JSON or CSV template
  GET    /api/portfolio/named/{id}                    one portfolio with positions and ledger
  PATCH  /api/portfolio/named/{id}                    rename {name}
  DELETE /api/portfolio/named/{id}                    delete the portfolio and its rows
  GET    /api/portfolio/named/{id}/export             JSON document, or CSV of positions or ledger
  POST   /api/portfolio/named/{id}/import/preview     dry run: one result per input row
  POST   /api/portfolio/named/{id}/import             write the rows that passed validation
  GET    /api/portfolio/cidx-definitions              list saved index definitions
  POST   /api/portfolio/cidx-definitions              save a definition
  GET    /api/portfolio/cidx-definitions/{id}         one saved definition
  PUT    /api/portfolio/cidx-definitions/{id}         update a definition
  DELETE /api/portfolio/cidx-definitions/{id}         delete a definition

Every route is local (SQLite in the runtime data dir) and needs no login.
"""

from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, Body, FastAPI, HTTPException, Query, Response

from . import AppDeps


def _bad(exc: Exception) -> HTTPException:
    msg = str(exc) or type(exc).__name__
    if "already exists" in msg:
        return HTTPException(status_code=409, detail=msg)
    return HTTPException(status_code=400, detail=msg)


def register(app: FastAPI, deps: AppDeps) -> None:  # noqa: ARG001 - no shared deps needed
    from showme.engine.services import portfolio_import as imp
    from showme.engine.services import portfolio_store as store

    router = APIRouter()

    # ------------------------------------------------------------ named portfolios

    @router.get("/api/portfolio/named")
    async def list_named() -> dict[str, Any]:
        rows = await asyncio.to_thread(store.list_portfolios)
        return {"portfolios": rows, "source": "local SQLite (userdata.sqlite)"}

    @router.post("/api/portfolio/named")
    async def create_named(body: dict[str, Any] = Body(default_factory=dict)) -> dict[str, Any]:
        try:
            created = await asyncio.to_thread(store.create_portfolio, body.get("name"), str(body.get("base_ccy") or "USD").upper())
        except ValueError as exc:
            raise _bad(exc) from exc
        return {"portfolio": created, "ok": True}

    @router.get("/api/portfolio/named/template")
    async def named_template(
        format: str = Query("json", pattern="^(json|csv)$"),
        kind: str = Query("positions", pattern="^(positions|ledger)$"),
    ) -> Response:
        if format == "csv":
            return Response(
                content=imp.template_csv(kind),
                media_type="text/csv",
                headers={"Content-Disposition": f'attachment; filename="showme-portfolio-template-{kind}.csv"'},
            )
        import json as _json

        return Response(
            content=_json.dumps(imp.template_document(), indent=2),
            media_type="application/json",
            headers={"Content-Disposition": 'attachment; filename="showme-portfolio-template.json"'},
        )

    @router.get("/api/portfolio/named/{portfolio_id}")
    async def get_named(portfolio_id: str) -> dict[str, Any]:
        def _load() -> dict[str, Any] | None:
            meta = store.get_portfolio(portfolio_id)
            if meta is None:
                return None
            return {
                "portfolio": meta,
                "positions": store.load_positions(portfolio_id),
                "ledger": store.load_ledger(portfolio_id),
            }

        payload = await asyncio.to_thread(_load)
        if payload is None:
            raise HTTPException(status_code=404, detail="portfolio not found")
        return payload

    @router.patch("/api/portfolio/named/{portfolio_id}")
    async def rename_named(portfolio_id: str, body: dict[str, Any] = Body(default_factory=dict)) -> dict[str, Any]:
        try:
            renamed = await asyncio.to_thread(store.rename_portfolio, portfolio_id, body.get("name"))
        except ValueError as exc:
            raise _bad(exc) from exc
        if renamed is None:
            raise HTTPException(status_code=404, detail="portfolio not found")
        return {"portfolio": renamed, "ok": True}

    @router.delete("/api/portfolio/named/{portfolio_id}")
    async def delete_named(portfolio_id: str) -> dict[str, Any]:
        deleted = await asyncio.to_thread(store.delete_portfolio, portfolio_id)
        if not deleted:
            raise HTTPException(status_code=404, detail="portfolio not found")
        return {"id": portfolio_id, "deleted": True}

    @router.get("/api/portfolio/named/{portfolio_id}/export")
    async def export_named(
        portfolio_id: str,
        format: str = Query("json", pattern="^(json|csv)$"),
        kind: str = Query("positions", pattern="^(positions|ledger)$"),
    ) -> Response:
        def _build() -> tuple[dict[str, Any] | None, list[dict[str, Any]], list[dict[str, Any]]]:
            meta = store.get_portfolio(portfolio_id)
            if meta is None:
                return None, [], []
            return meta, store.load_positions(portfolio_id), store.load_ledger(portfolio_id)

        meta, positions, ledger = await asyncio.to_thread(_build)
        if meta is None:
            raise HTTPException(status_code=404, detail="portfolio not found")
        slug = "".join(ch if ch.isalnum() else "-" for ch in meta["name"].lower()).strip("-") or "portfolio"
        if format == "csv":
            rows = positions if kind == "positions" else ledger
            return Response(
                content=imp.export_csv(kind, rows),
                media_type="text/csv",
                headers={"Content-Disposition": f'attachment; filename="{slug}-{kind}.csv"'},
            )
        import json as _json

        doc = imp.export_document(meta, positions, ledger)
        return Response(
            content=_json.dumps(doc, indent=2),
            media_type="application/json",
            headers={"Content-Disposition": f'attachment; filename="{slug}.json"'},
        )

    async def _preview_for(portfolio_id: str, body: dict[str, Any]) -> dict[str, Any]:
        def _run() -> dict[str, Any]:
            meta = store.get_portfolio(portfolio_id)
            if meta is None:
                raise HTTPException(status_code=404, detail="portfolio not found")
            text = body.get("text")
            if not isinstance(text, str) or not text.strip():
                raise ValueError("text is required: paste or upload a JSON or CSV document")
            return imp.build_preview(
                fmt=str(body.get("format") or "json"),
                kind=str(body.get("kind") or "positions"),
                text=text,
                mode=str(body.get("mode") or "merge"),
                base_ccy=meta["base_ccy"],
                existing_positions=store.load_positions(portfolio_id),
                existing_ledger=store.load_ledger(portfolio_id),
            )

        try:
            return await asyncio.to_thread(_run)
        except HTTPException:
            raise
        except ValueError as exc:
            raise _bad(exc) from exc

    @router.post("/api/portfolio/named/{portfolio_id}/import/preview")
    async def preview_import(portfolio_id: str, body: dict[str, Any] = Body(default_factory=dict)) -> dict[str, Any]:
        preview = await _preview_for(portfolio_id, body)
        return {"preview": imp.public_preview(preview), "committed": False}

    @router.post("/api/portfolio/named/{portfolio_id}/import")
    async def commit_import(portfolio_id: str, body: dict[str, Any] = Body(default_factory=dict)) -> dict[str, Any]:
        preview = await _preview_for(portfolio_id, body)
        positions, ledger = imp.commit_payload(preview)
        mode = preview["mode"]
        try:
            written = await asyncio.to_thread(store.apply_import, portfolio_id, positions, ledger, mode)
        except ValueError as exc:
            raise _bad(exc) from exc
        return {
            "preview": imp.public_preview(preview),
            "committed": True,
            "written": written,
        }

    # ---------------------------------------------------- saved CIDX definitions

    @router.get("/api/portfolio/cidx-definitions")
    async def list_cidx() -> dict[str, Any]:
        rows = await asyncio.to_thread(store.list_cidx_definitions)
        return {"definitions": rows, "source": "local SQLite (userdata.sqlite)"}

    @router.post("/api/portfolio/cidx-definitions")
    async def create_cidx(body: dict[str, Any] = Body(default_factory=dict)) -> dict[str, Any]:
        try:
            saved = await asyncio.to_thread(store.save_cidx_definition, body)
        except ValueError as exc:
            raise _bad(exc) from exc
        return {"definition": saved, "ok": True}

    @router.get("/api/portfolio/cidx-definitions/{definition_id}")
    async def get_cidx(definition_id: str) -> dict[str, Any]:
        found = await asyncio.to_thread(store.get_cidx_definition, definition_id)
        if found is None:
            raise HTTPException(status_code=404, detail="saved index not found")
        return {"definition": found}

    @router.put("/api/portfolio/cidx-definitions/{definition_id}")
    async def update_cidx(definition_id: str, body: dict[str, Any] = Body(default_factory=dict)) -> dict[str, Any]:
        if await asyncio.to_thread(store.get_cidx_definition, definition_id) is None:
            raise HTTPException(status_code=404, detail="saved index not found")
        try:
            saved = await asyncio.to_thread(store.save_cidx_definition, body, definition_id)
        except ValueError as exc:
            raise _bad(exc) from exc
        return {"definition": saved, "ok": True}

    @router.delete("/api/portfolio/cidx-definitions/{definition_id}")
    async def delete_cidx(definition_id: str) -> dict[str, Any]:
        deleted = await asyncio.to_thread(store.delete_cidx_definition, definition_id)
        if not deleted:
            raise HTTPException(status_code=404, detail="saved index not found")
        return {"id": definition_id, "deleted": True}

    app.include_router(router)
