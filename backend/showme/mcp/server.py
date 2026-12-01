"""MCP server that exposes showMe's exportable read-only functions.

One JSON-RPC 2.0 core (``ShowMeMcpServer``) serves two transports:

* stdio: ``python -m showme.mcp.server`` reads newline-delimited JSON-RPC
  messages on stdin and writes replies to stdout. Everything else (logs,
  import noise) goes to stderr so the protocol stream stays clean.
* HTTP: ``POST /api/mcp/export/http`` (``showme.server_routes.mcp_export``),
  one JSON-RPC message per request, guarded by the sidecar token.

Tools come from ``showme.mcp.export``: only categories the user enabled are
listed or callable. Every tool result is a showMe envelope with ``data_mode``,
``source`` and ``as_of``. Arguments are validated against the tool schema
before the function runs.
"""
from __future__ import annotations

import asyncio
import json
import logging
import sys
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any, IO

from showme import __version__
from showme.mcp.export import (
    build_envelope,
    enabled_entries,
    ensure_manifests,
    envelope_text,
    find_entry,
    load_enabled_categories,
    load_excluded_codes,
    tool_definition,
)
from showme.mcp.jsonrpc import METHOD_NOT_FOUND, error_reply
from showme.mcp.schema import validate_arguments

LOG = logging.getLogger("showme.mcp.server")

PROTOCOL_VERSION = "2025-03-26"
SUPPORTED_PROTOCOL_VERSIONS = ("2025-03-26", "2025-06-18")
TOOL_TIMEOUT_SECONDS = 90.0

PARSE_ERROR = -32700
INVALID_REQUEST = -32600
INVALID_PARAMS = -32602
INTERNAL_ERROR = -32603

INSTRUCTIONS = (
    "showMe read-only market data. Each result carries data_mode (showMe's own "
    "label: live, synthetic, reference, model or provider_unavailable), source "
    "and as_of. A null value means no value was available, not zero. Only "
    "categories enabled in showMe are listed."
)

Executor = Callable[[str, dict[str, Any]], Awaitable[Any]]


async def execute_showme_function(code: str, params: dict[str, Any]) -> Any:
    """Run one showMe function through the same path as ``/api/fn/{code}``.

    The sidecar module is imported lazily so importing this module (and the
    tests) never boots the engine.
    """
    from showme import server as srv

    routed = await asyncio.to_thread(srv._route_function_params, code, dict(params))
    result = await srv._execute_showme_function(code, routed)
    if result is None:
        raise RuntimeError("function returned no result")
    return srv.sanitize_function_payload(code, routed, srv.json_safe(result.to_dict()))


def _result(req_id: Any, result: Any) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def _tool_text(text: str, *, is_error: bool) -> dict[str, Any]:
    return {"content": [{"type": "text", "text": text}], "isError": is_error}


class ShowMeMcpServer:
    """JSON-RPC core shared by the stdio and HTTP transports."""

    def __init__(self, *, executor: Executor | None = None, state_path: Path | None = None) -> None:
        self._executor = executor
        self._state_path = state_path

    # -- entry points -------------------------------------------------
    async def handle(self, message: Any) -> Any:
        """Handle one message or a batch. Returns the reply, or None for notifications."""
        if isinstance(message, list):
            if not message:
                return error_reply(None, INVALID_REQUEST, "empty batch")
            replies = []
            for item in message:
                reply = await self._one(item)
                if reply is not None:
                    replies.append(reply)
            return replies or None
        return await self._one(message)

    async def _one(self, msg: Any) -> dict[str, Any] | None:
        if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
            return error_reply(None, INVALID_REQUEST, "not a JSON-RPC 2.0 message")
        if "method" not in msg:
            return None  # a client reply to a server request; showMe sends none
        if "id" not in msg:
            return None  # notification, e.g. notifications/initialized
        req_id = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") if msg.get("params") is not None else {}
        if not isinstance(method, str):
            return error_reply(req_id, INVALID_REQUEST, "method must be a string")
        if not isinstance(params, dict):
            return error_reply(req_id, INVALID_PARAMS, "params must be an object")
        try:
            if method == "initialize":
                return _result(req_id, self._initialize(params))
            if method == "ping":
                return _result(req_id, {})
            if method == "tools/list":
                return _result(req_id, self._tools_list())
            if method == "tools/call":
                return await self._tools_call(req_id, params)
        except Exception as exc:  # noqa: BLE001 - a handler bug must not kill the stream
            LOG.exception("mcp handler failed: %s", method)
            return error_reply(req_id, INTERNAL_ERROR, f"{type(exc).__name__}: {exc}")
        return error_reply(req_id, METHOD_NOT_FOUND, f"method not found: {method}")

    # -- handlers -----------------------------------------------------
    def _enabled(self) -> list[str]:
        return load_enabled_categories(self._state_path)

    def _excluded(self) -> list[str]:
        return load_excluded_codes(self._state_path)

    def _initialize(self, params: dict[str, Any]) -> dict[str, Any]:
        requested = params.get("protocolVersion")
        version = requested if requested in SUPPORTED_PROTOCOL_VERSIONS else PROTOCOL_VERSION
        return {
            "protocolVersion": version,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": "showme", "title": "showMe", "version": __version__},
            "instructions": INSTRUCTIONS,
        }

    def _tools_list(self) -> dict[str, Any]:
        ensure_manifests()
        entries = enabled_entries(self._enabled(), self._excluded())
        return {"tools": [tool_definition(entry.manifest) for entry in entries]}

    async def _tools_call(self, req_id: Any, params: dict[str, Any]) -> dict[str, Any]:
        name = params.get("name")
        arguments = params.get("arguments") if params.get("arguments") is not None else {}
        if not isinstance(name, str) or not isinstance(arguments, dict):
            return error_reply(req_id, INVALID_PARAMS, "tools/call needs a tool name and object arguments")
        ensure_manifests()
        entry = find_entry(name, self._enabled(), self._excluded())
        if entry is None:
            return error_reply(req_id, INVALID_PARAMS, f"unknown or disabled tool: {name}")

        definition = tool_definition(entry.manifest)
        errors = validate_arguments(definition["inputSchema"], arguments)
        if errors:
            text = "arguments do not match the tool schema: " + "; ".join(errors[:20])
            return _result(req_id, _tool_text(text, is_error=True))

        code = entry.manifest.code
        executor = self._executor or execute_showme_function
        try:
            payload = await asyncio.wait_for(executor(code, dict(arguments)), timeout=TOOL_TIMEOUT_SECONDS)
            envelope = build_envelope(entry.manifest, payload)
        except TimeoutError:
            envelope = build_envelope(entry.manifest, None, error=f"timed out after {TOOL_TIMEOUT_SECONDS:.0f}s")
        except Exception as exc:  # noqa: BLE001 - provider failures become labelled results
            envelope = build_envelope(entry.manifest, None, error=f"{type(exc).__name__}: {exc}")
        is_error = envelope["data_mode"] == "provider_unavailable"
        return _result(req_id, _tool_text(envelope_text(envelope), is_error=is_error))


async def serve_stdio(server: ShowMeMcpServer, stdin: IO[str], stdout: IO[str]) -> None:
    """Read newline-delimited messages from ``stdin`` until EOF, reply on ``stdout``."""
    while True:
        line = await asyncio.to_thread(stdin.readline)
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except ValueError:
            reply: Any = error_reply(None, PARSE_ERROR, "parse error")
        else:
            reply = await server.handle(message)
        if reply is not None:
            stdout.write(json.dumps(reply, default=str) + "\n")
            stdout.flush()


def main() -> int:
    logging.basicConfig(stream=sys.stderr, level=logging.WARNING)
    protocol_out = sys.stdout
    # Keep stdout reserved for protocol frames: any stray print goes to stderr.
    sys.stdout = sys.stderr
    ensure_manifests()
    asyncio.run(serve_stdio(ShowMeMcpServer(), sys.stdin, protocol_out))
    return 0


def backend_root() -> Path:
    """Directory that holds the ``showme`` package (the PYTHONPATH entry)."""
    return Path(__file__).resolve().parents[2]


if __name__ == "__main__":
    raise SystemExit(main())
