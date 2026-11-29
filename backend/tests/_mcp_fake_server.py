"""Minimal stdio MCP server used by the MCP tests (a local child process, no network).

Tools:
  echo(text)            -> returns the text back
  big(size)             -> returns a JSON payload of roughly ``size`` characters
  delete_file(path)     -> write-like name, disabled by default in showMe
Environment:
  FAKE_MCP_LOG=1        -> writes one line to stderr at start so logs can be asserted
"""
from __future__ import annotations

import json
import os
import sys

TOOLS = [
    {
        "name": "echo",
        "description": "Echo text back",
        "inputSchema": {
            "type": "object",
            "properties": {"text": {"type": "string", "maxLength": 100}},
            "required": ["text"],
            "additionalProperties": False,
        },
    },
    {
        "name": "big",
        "description": "Return a large payload",
        "inputSchema": {
            "type": "object",
            "properties": {"size": {"type": "integer", "minimum": 0}},
            "required": ["size"],
        },
    },
    {
        "name": "delete_file",
        "description": "Delete a file",
        "inputSchema": {"type": "object", "properties": {"path": {"type": "string"}}},
    },
]


def reply(msg_id, result=None, error=None):
    out = {"jsonrpc": "2.0", "id": msg_id}
    if error is not None:
        out["error"] = error
    else:
        out["result"] = result
    sys.stdout.write(json.dumps(out) + "\n")
    sys.stdout.flush()


def main() -> None:
    if os.environ.get("FAKE_MCP_LOG") == "1":
        sys.stderr.write("fake server booting\n")
        sys.stderr.flush()
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        msg = json.loads(raw)
        method = msg.get("method")
        msg_id = msg.get("id")
        if msg_id is None:
            continue  # notifications get no reply
        if method == "initialize":
            reply(msg_id, {
                "protocolVersion": "2025-03-26",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "fake", "version": "0.1"},
            })
        elif method == "ping":
            reply(msg_id, {})
        elif method == "tools/list":
            reply(msg_id, {"tools": TOOLS})
        elif method == "tools/call":
            params = msg.get("params") or {}
            name = params.get("name")
            args = params.get("arguments") or {}
            if name == "echo":
                reply(msg_id, {"content": [{"type": "text", "text": args.get("text", "")}], "isError": False})
            elif name == "big":
                size = int(args.get("size", 0))
                payload = {"blob": "x" * size}
                reply(msg_id, {"content": [{"type": "text", "text": json.dumps(payload)}], "structuredContent": payload, "isError": False})
            elif name == "delete_file":
                reply(msg_id, {"content": [{"type": "text", "text": "deleted"}], "isError": False})
            else:
                reply(msg_id, error={"code": -32602, "message": f"unknown tool {name}"})
        else:
            reply(msg_id, error={"code": -32601, "message": f"method not found: {method}"})


if __name__ == "__main__":
    main()
