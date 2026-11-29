"""Dependency-free Model Context Protocol (MCP) client for showMe.

Layers:
  * ``jsonrpc``    - JSON-RPC 2.0 message helpers and the ``McpError`` type.
  * ``schema``     - JSON Schema subset validator for tool arguments.
  * ``transport`` - stdio subprocess and streamable HTTP/SSE transports.
  * ``client``     - ``McpClient``: initialize, ping, tools/list, tools/call.
  * ``results``    - large-result store (inline preview + paged retrieval).
  * ``registry``   - persisted server definitions under the app state folder.
  * ``manager``    - runtime lifecycle (start, stop, restart, logs) and the
                     gated tool-call path used by ``/api/mcp/*`` routes.

Nothing here imports a third-party package; the stdlib ``subprocess``,
``urllib`` and ``threading`` modules carry the transports.
"""
from __future__ import annotations

from showme.mcp.client import PROTOCOL_VERSION, McpClient
from showme.mcp.jsonrpc import McpError
from showme.mcp.manager import (
    ManagerError,
    McpManager,
    get_manager,
)
from showme.mcp.registry import ServerRecord, ServerRegistry
from showme.mcp.results import ResultStore
from showme.mcp.schema import validate_arguments

__all__ = [
    "PROTOCOL_VERSION",
    "McpClient",
    "McpError",
    "ManagerError",
    "McpManager",
    "ResultStore",
    "ServerRecord",
    "ServerRegistry",
    "get_manager",
    "validate_arguments",
]
