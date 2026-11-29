"""JSON-RPC 2.0 message helpers shared by every MCP transport."""
from __future__ import annotations

from typing import Any

JSONRPC_VERSION = "2.0"
METHOD_NOT_FOUND = -32601


class McpError(Exception):
    """Any failure talking to an MCP server.

    ``kind`` tells callers what to do with it:
      * ``rpc``       - the server answered with a JSON-RPC error object.
      * ``timeout``   - no answer within the deadline.
      * ``transport`` - the pipe, socket or process is gone or unreachable.
      * ``http``      - HTTP status >= 400 from a streamable HTTP server.
      * ``protocol``  - the server answered something malformed.
    """

    def __init__(
        self,
        message: str,
        *,
        kind: str = "protocol",
        code: int | None = None,
        data: Any = None,
    ) -> None:
        super().__init__(message)
        self.kind = kind
        self.code = code
        self.data = data


def request_message(req_id: int, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
    msg: dict[str, Any] = {"jsonrpc": JSONRPC_VERSION, "id": req_id, "method": method}
    if params is not None:
        msg["params"] = params
    return msg


def notification_message(method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
    msg: dict[str, Any] = {"jsonrpc": JSONRPC_VERSION, "method": method}
    if params is not None:
        msg["params"] = params
    return msg


def error_reply(req_id: Any, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": JSONRPC_VERSION, "id": req_id, "error": {"code": code, "message": message}}


def is_response(msg: Any) -> bool:
    return isinstance(msg, dict) and "id" in msg and ("result" in msg or "error" in msg)


def is_server_request(msg: Any) -> bool:
    return isinstance(msg, dict) and "id" in msg and isinstance(msg.get("method"), str)


def raise_for_error(response: dict[str, Any]) -> None:
    err = response.get("error")
    if err is None:
        return
    if isinstance(err, dict):
        raise McpError(
            str(err.get("message") or "JSON-RPC error"),
            kind="rpc",
            code=err.get("code") if isinstance(err.get("code"), int) else None,
            data=err.get("data"),
        )
    raise McpError(str(err), kind="rpc")


__all__ = [
    "JSONRPC_VERSION",
    "METHOD_NOT_FOUND",
    "McpError",
    "error_reply",
    "is_response",
    "is_server_request",
    "notification_message",
    "raise_for_error",
    "request_message",
]
