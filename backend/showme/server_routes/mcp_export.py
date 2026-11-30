"""showMe as an MCP server: export status, categories, client config and HTTP.

Routes (all under /api, so the sidecar token applies whenever it is set):

  GET  /api/mcp/export                enabled categories, tool list, endpoints
  PUT  /api/mcp/export                enable categories and/or disable single functions
  GET  /api/mcp/export/config         one-click client config (?client=claude_desktop|cursor|http)
  POST /api/mcp/export/http           MCP JSON-RPC over HTTP, one message per request
  GET  /api/mcp/export/activity       the last requests to the HTTP endpoint, newest first

The activity log keeps one row per HTTP request in memory (bounded to ACTIVITY_CAP):
time, client origin, JSON-RPC method, tool name for tools/call, ok or error code and
duration. Arguments, the request body and any token are never stored.

The stdio transport is ``python -m showme.mcp.server`` (see ``showme.mcp.server``);
the config route generates the snippet that starts it.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import threading
import time
from collections import deque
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
    exportable_manifests,
    export_state_path,
    load_enabled_categories,
    load_excluded_codes,
    save_enabled_categories,
    save_excluded_codes,
    tool_name_for,
    validate_excluded_codes,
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
    """Partial update: send the categories, the per-function exclusions, or both."""

    model_config = ConfigDict(extra="ignore")

    enabled_categories: list[str] | None = Field(default=None, max_length=32)
    disabled_functions: list[str] | None = Field(default=None, max_length=256)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


ACTIVITY_CAP = 200
_activity: deque[dict[str, Any]] = deque(maxlen=ACTIVITY_CAP)
_activity_lock = threading.Lock()


def _short(value: Any, limit: int = 120) -> str | None:
    return value[:limit] if isinstance(value, str) and value else None


def record_activity(origin: str | None, body: Any, ok: bool, error_code: Any, started: float) -> None:
    """Append one row for an HTTP request. Only the method and tool name are read from the body."""
    method: str | None = None
    tool: str | None = None
    if isinstance(body, dict):
        method = _short(body.get("method"), 80)
        if method == "tools/call" and isinstance(body.get("params"), dict):
            tool = _short(body["params"].get("name"), 80)
    elif isinstance(body, list):
        method = "batch"
    row = {
        "ts": _now(),
        "origin": _short(origin) or "no origin header",
        "method": method,
        "tool": tool,
        "ok": bool(ok),
        "error_code": error_code,
        "duration_ms": round((time.perf_counter() - started) * 1000, 1),
    }
    with _activity_lock:
        _activity.append(row)


def activity_rows() -> list[dict[str, Any]]:
    """Recorded requests, newest first. Each row is a copy."""
    with _activity_lock:
        return [dict(row) for row in reversed(_activity)]


def reset_activity() -> None:
    """Test helper: forget every recorded request."""
    with _activity_lock:
        _activity.clear()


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
    excluded = load_excluded_codes()
    counts = category_counts()
    entries = enabled_entries(enabled, excluded)
    tools = [tool_name_for(entry.manifest.code) for entry in entries]
    # Every function in an enabled category, so the UI can switch single ones off.
    listed = [
        {
            "code": m.code,
            "tool": tool_name_for(m.code),
            "name": m.name,
            "category": m.category.value,
            "disabled": m.code.upper() in excluded,
        }
        for m in exportable_manifests()
        if m.category.value in set(enabled)
    ]
    return {
        "enabled_categories": enabled,
        "disabled_functions": excluded,
        "functions": listed,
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
        if body.enabled_categories is None and body.disabled_functions is None:
            raise HTTPException(status_code=422, detail="send enabled_categories, disabled_functions or both")
        # Validate both halves before writing either, so a bad function code
        # cannot leave the category change half-saved.
        try:
            if body.disabled_functions is not None:
                validate_excluded_codes(body.disabled_functions)
            if body.enabled_categories is not None:
                await asyncio.to_thread(save_enabled_categories, body.enabled_categories)
            if body.disabled_functions is not None:
                await asyncio.to_thread(save_excluded_codes, body.disabled_functions)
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

    @router.get("/api/mcp/export/activity")
    async def export_activity(request: Request) -> dict[str, Any]:
        if not _origin_allowed(request.headers.get("origin"), deps.ws_allowed_origins):
            raise HTTPException(status_code=403, detail="origin not allowed")
        rows = await asyncio.to_thread(activity_rows)
        return {
            "rows": rows,
            "count": len(rows),
            "cap": ACTIVITY_CAP,
            "as_of": _now(),
            "scope": "Requests to this sidecar since it started, kept in memory. Arguments and tokens are not recorded.",
        }

    @router.post("/api/mcp/export/http")
    async def export_http(request: Request) -> Response:
        started = time.perf_counter()
        origin = request.headers.get("origin")
        if not _origin_allowed(origin, deps.ws_allowed_origins):
            record_activity(origin, None, False, 403, started)
            raise HTTPException(status_code=403, detail="origin not allowed")
        try:
            body = await request.json()
        except ValueError:
            record_activity(origin, None, False, PARSE_ERROR, started)
            return JSONResponse(error_reply(None, PARSE_ERROR, "parse error"), status_code=400)
        try:
            reply = await ShowMeMcpServer().handle(body)
        except Exception:
            record_activity(origin, body, False, "internal_error", started)
            raise
        if reply is None:
            record_activity(origin, body, True, None, started)
            return Response(status_code=202)
        error = reply.get("error") if isinstance(reply, dict) else None
        if isinstance(error, dict):
            record_activity(origin, body, False, error.get("code"), started)
        else:
            record_activity(origin, body, True, None, started)
        return JSONResponse(reply)

    app.include_router(router)
