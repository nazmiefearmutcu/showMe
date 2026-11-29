"""showMe as an MCP server: export status, categories, client config and HTTP.

Routes (all under /api, so the sidecar token applies whenever it is set):

  GET  /api/mcp/export                enabled categories, tool list, endpoints
  PUT  /api/mcp/export                enable or disable export categories
  GET  /api/mcp/export/config         one-click client config (?client=claude_desktop|cursor|http)
  POST /api/mcp/export/http           MCP JSON-RPC over HTTP, one message per request

The stdio transport is ``python -m showme.mcp.server`` (see ``showme.mcp.server``);
the config route generates the snippet that starts it.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field

from showme.mcp.export import (
    EXCLUDED_CODES,
    EXPORT_CATEGORIES,
    NEVER_EXPORTED_CATEGORIES,
    category_counts,
    enabled_entries,
    ensure_manifests,
    export_state_path,
    load_enabled_categories,
    save_enabled_categories,
    tool_name_for,
)
from showme.mcp.jsonrpc import error_reply
from showme.mcp.server import PARSE_ERROR, ShowMeMcpServer, backend_root

from . import AppDeps

CLIENT_FILE_HINTS: dict[str, str] = {
    "claude_desktop": "claude_desktop_config.json (Claude Desktop: Settings > Developer > Edit Config)",
    "cursor": "~/.cursor/mcp.json (all projects) or .cursor/mcp.json (one project)",
    "http": "Clients that accept a remote MCP URL with headers (Cursor: the url and headers entry)",
}
LOOPBACK_ORIGIN_PREFIXES = ("http://127.0.0.1:", "http://localhost:", "http://[::1]:")


class ExportPatch(BaseModel):
    model_config = ConfigDict(extra="ignore")

    enabled_categories: list[str] = Field(..., max_length=32)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _stdio_supported() -> bool:
    # A packaged sidecar cannot run ``python -m``; only a source install can.
    return not getattr(sys, "frozen", False)


def _stdio_config(home: str) -> dict[str, Any]:
    return {
        "mcpServers": {
            "showme": {
                "command": sys.executable,
                "args": ["-m", "showme.mcp.server"],
                "env": {"PYTHONPATH": str(backend_root()), "SHOWME_HOME": home},
            }
        }
    }


def _http_config(url: str) -> dict[str, Any]:
    entry: dict[str, Any] = {"url": url}
    if os.environ.get("SHOWME_AUTH_TOKEN"):
        # Never write the real token into a snippet; the user pastes it.
        entry["headers"] = {"X-ShowMe-Token": "<paste your SHOWME_AUTH_TOKEN>"}
    return {"mcpServers": {"showme": entry}}


def _origin_allowed(origin: str | None, allowed: set[str]) -> bool:
    if not origin:
        return True  # non-browser MCP clients send no Origin header
    return origin in allowed or origin.startswith(LOOPBACK_ORIGIN_PREFIXES)


def _status(base_url: str) -> dict[str, Any]:
    ensure_manifests()
    enabled = load_enabled_categories()
    counts = category_counts()
    tools = [tool_name_for(entry.manifest.code) for entry in enabled_entries(enabled)]
    return {
        "enabled_categories": enabled,
        "categories": [
            {
                "id": cat,
                "label": label,
                "function_count": counts.get(cat, 0),
                "enabled": cat in enabled,
            }
            for cat, label in EXPORT_CATEGORIES.items()
        ],
        "tool_count": len(tools),
        "tools": tools,
        "excluded_codes": sorted(EXCLUDED_CODES),
        "never_exported_categories": sorted(NEVER_EXPORTED_CATEGORIES),
        "state_path": str(export_state_path()),
        "stdio_supported": _stdio_supported(),
        "http_url": f"{base_url}/api/mcp/export/http",
        "as_of": _now(),
    }


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    @router.get("/api/mcp/export")
    async def export_status(request: Request) -> dict[str, Any]:
        base = str(request.base_url).rstrip("/")
        return await asyncio.to_thread(_status, base)

    @router.put("/api/mcp/export")
    async def set_export_categories(body: ExportPatch, request: Request) -> dict[str, Any]:
        try:
            await asyncio.to_thread(save_enabled_categories, body.enabled_categories)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        base = str(request.base_url).rstrip("/")
        return await asyncio.to_thread(_status, base)

    @router.get("/api/mcp/export/config")
    async def export_config(
        request: Request,
        client: str = Query("claude_desktop", pattern=r"^(claude_desktop|cursor|http)$"),
    ) -> dict[str, Any]:
        from showme.app_paths import app_home

        base = str(request.base_url).rstrip("/")
        url = f"{base}/api/mcp/export/http"
        notes: list[str] = []
        if client == "http":
            config: dict[str, Any] | None = _http_config(url)
            notes.append("The sidecar must be running; the URL is loopback only.")
        elif _stdio_supported():
            config = _stdio_config(str(app_home()))
            notes.append("Starts a local stdio server from this source checkout.")
        else:
            config = None
            notes.append("This packaged build cannot run the stdio server. Use the http client config.")
        if not load_enabled_categories():
            notes.append("No categories are enabled yet, so the client will see no tools until you enable one.")
        return {
            "client": client,
            "file_hint": CLIENT_FILE_HINTS[client],
            "supported": config is not None,
            "config": config,
            "text": json.dumps(config, indent=2) if config is not None else None,
            "notes": notes,
            "as_of": _now(),
        }

    @router.post("/api/mcp/export/http")
    async def export_http(request: Request) -> Response:
        if not _origin_allowed(request.headers.get("origin"), deps.ws_allowed_origins):
            raise HTTPException(status_code=403, detail="origin not allowed")
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse(error_reply(None, PARSE_ERROR, "parse error"), status_code=400)
        reply = await ShowMeMcpServer().handle(body)
        if reply is None:
            return Response(status_code=202)
        return JSONResponse(reply)

    app.include_router(router)
