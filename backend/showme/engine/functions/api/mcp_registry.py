"""MCP - MCP Servers registry snapshot (read-only).

One response feeds the MCP Servers pane's status overview: every registered external MCP
server with its runtime status, tool count and last error, plus the showMe-as-MCP-server export
categories. It never starts, stops or calls a server; the pane owns those actions through the
/api/mcp routes. Missing values are null, never zero.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.mcp.export import EXPORT_CATEGORIES, load_enabled_categories
from showme.mcp.manager import get_manager

SOURCE = "showme-mcp-registry"
METHODOLOGY = (
    "MCP Servers reads the local registry of external MCP servers stored in the showMe data folder. "
    "Status, tool count and last error come from each server's runtime in this process; a server that "
    "is not running reports a null tool count rather than zero. Export categories are the showMe "
    "functions the user has chosen to expose to external MCP clients. Nothing here starts a server or "
    "calls a tool."
)


def _snapshot() -> dict[str, Any]:
    mgr = get_manager()
    rows: list[dict[str, Any]] = []
    for rec in mgr.registry.list():
        runtime = mgr.status(rec.id)
        rows.append(
            {
                "id": rec.id,
                "name": rec.name,
                "transport": rec.transport,
                "enabled": rec.enabled,
                "auto_start": rec.auto_start,
                "status": runtime["status"],
                "tool_count": runtime["tool_count"],
                "last_error": runtime["last_error"],
                "as_of": runtime["as_of"],
            }
        )
    enabled = load_enabled_categories()
    running = sum(1 for row in rows if row["status"] == "running")
    errored = sum(1 for row in rows if row["status"] == "error")
    return {
        "rows": rows,
        "summary": {
            "servers": len(rows),
            "running": running,
            "errored": errored,
            "export_categories_enabled": len(enabled),
            "export_categories_total": len(EXPORT_CATEGORIES),
            "export_categories": enabled,
        },
        "methodology": METHODOLOGY,
        "field_dictionary": {
            "status": "stopped, starting, running or error, as held by this process.",
            "tool_count": "Tools listed by the running server; null until its tools are loaded.",
            "last_error": "Most recent start or protocol error, or null.",
            "export_categories_enabled": "showMe function categories exposed to external MCP clients.",
        },
    }


@FunctionRegistry.register
class MCPFunction(BaseFunction):
    DATA_MODE = "reference"

    code = "MCP"
    name = "MCP Servers"
    category = "api"
    description = (
        "MCP Servers registry snapshot: external MCP servers with runtime status, tool counts and last "
        "errors, plus the showMe categories exported to MCP clients. Read-only; never starts a server."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        started = datetime.now(timezone.utc)
        data = await asyncio.to_thread(_snapshot)
        elapsed = (datetime.now(timezone.utc) - started).total_seconds() * 1000.0
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=data,
            sources=[SOURCE],
            elapsed_ms=round(elapsed, 2),
        )


__all__ = ["MCPFunction"]
