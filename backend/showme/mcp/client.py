"""``McpClient``: the MCP lifecycle over any transport from ``transport.py``."""
from __future__ import annotations

import itertools
import threading
from typing import Any, Protocol

from showme.mcp.jsonrpc import McpError, notification_message, raise_for_error, request_message

PROTOCOL_VERSION = "2025-03-26"
DEFAULT_TIMEOUT = 30.0
_MAX_TOOL_PAGES = 50


class Transport(Protocol):
    def request(self, message: dict[str, Any], timeout: float) -> dict[str, Any]: ...
    def notify(self, message: dict[str, Any]) -> None: ...
    def close(self) -> None: ...


def _empty_schema() -> dict[str, Any]:
    return {"type": "object", "properties": {}}


def normalize_tool(raw: Any) -> dict[str, Any] | None:
    """Reduce a ``tools/list`` entry to the fields showMe stores and validates."""
    if not isinstance(raw, dict) or not isinstance(raw.get("name"), str) or not raw["name"]:
        return None
    schema = raw.get("inputSchema")
    annotations = raw.get("annotations")
    return {
        "name": raw["name"],
        "description": str(raw.get("description") or ""),
        "input_schema": schema if isinstance(schema, dict) else _empty_schema(),
        "annotations": annotations if isinstance(annotations, dict) else {},
    }


class McpClient:
    """Stateful JSON-RPC client. Call ``initialize`` once before other methods."""

    def __init__(
        self,
        transport: Transport,
        *,
        timeout: float = DEFAULT_TIMEOUT,
        client_name: str = "showMe",
        client_version: str = "1.0",
    ) -> None:
        self._transport = transport
        self._timeout = float(timeout)
        self._client_name = client_name
        self._client_version = client_version
        self._ids = itertools.count(1)
        self._id_lock = threading.Lock()
        self.server_info: dict[str, Any] | None = None
        self.protocol_version: str | None = None
        self.capabilities: dict[str, Any] = {}

    # -- plumbing ------------------------------------------------------
    def _next_id(self) -> int:
        with self._id_lock:
            return next(self._ids)

    def _request(self, method: str, params: dict[str, Any] | None = None, *, timeout: float | None = None) -> Any:
        message = request_message(self._next_id(), method, params)
        response = self._transport.request(message, timeout or self._timeout)
        if not isinstance(response, dict) or response.get("id") != message["id"]:
            raise McpError(f"mismatched response to '{method}'", kind="protocol")
        raise_for_error(response)
        return response.get("result")

    # -- lifecycle -----------------------------------------------------
    def initialize(self) -> dict[str, Any]:
        result = self._request(
            "initialize",
            {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": self._client_name, "version": self._client_version},
            },
        )
        if not isinstance(result, dict):
            raise McpError("initialize returned no result", kind="protocol")
        self.server_info = result.get("serverInfo") if isinstance(result.get("serverInfo"), dict) else {}
        self.capabilities = result.get("capabilities") if isinstance(result.get("capabilities"), dict) else {}
        self.protocol_version = str(result.get("protocolVersion") or "")
        if hasattr(self._transport, "protocol_version"):
            self._transport.protocol_version = self.protocol_version or None  # type: ignore[attr-defined]
        self._transport.notify(notification_message("notifications/initialized"))
        return result

    def ping(self) -> bool:
        self._request("ping")
        return True

    def list_tools(self) -> list[dict[str, Any]]:
        tools: list[dict[str, Any]] = []
        seen: set[str] = set()
        cursor: str | None = None
        for _ in range(_MAX_TOOL_PAGES):
            params: dict[str, Any] = {"cursor": cursor} if cursor else {}
            result = self._request("tools/list", params)
            if not isinstance(result, dict):
                raise McpError("tools/list returned no result", kind="protocol")
            for raw in result.get("tools") or []:
                tool = normalize_tool(raw)
                if tool and tool["name"] not in seen:
                    seen.add(tool["name"])
                    tools.append(tool)
            cursor = result.get("nextCursor") if isinstance(result.get("nextCursor"), str) else None
            if not cursor:
                break
        return tools

    def call_tool(self, name: str, arguments: dict[str, Any] | None = None, *, timeout: float | None = None) -> dict[str, Any]:
        result = self._request(
            "tools/call",
            {"name": name, "arguments": arguments or {}},
            timeout=timeout,
        )
        if not isinstance(result, dict):
            raise McpError("tools/call returned no result", kind="protocol")
        return result

    def close(self) -> None:
        self._transport.close()


__all__ = ["DEFAULT_TIMEOUT", "PROTOCOL_VERSION", "McpClient", "normalize_tool"]
