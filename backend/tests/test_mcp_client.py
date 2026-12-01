"""MCP JSON-RPC client, HTTP/SSE transport and tool normalisation (offline)."""
from __future__ import annotations

import json

import pytest

from showme.mcp.client import PROTOCOL_VERSION, McpClient, normalize_tool
from showme.mcp.jsonrpc import McpError, raise_for_error
from showme.mcp.transport import HttpTransport, _parse_sse


class FakeTransport:
    """Records outgoing messages and answers requests through ``responder``."""

    def __init__(self, responder=None):
        self.sent: list[dict] = []
        self.notified: list[dict] = []
        self.responder = responder or (lambda msg: {"jsonrpc": "2.0", "id": msg["id"], "result": {}})
        self.closed = False
        self.timeouts: list[float] = []

    def request(self, message, timeout):
        self.sent.append(message)
        self.timeouts.append(timeout)
        return self.responder(message)

    def notify(self, message):
        self.notified.append(message)

    def close(self):
        self.closed = True


def _ok(result):
    return lambda msg: {"jsonrpc": "2.0", "id": msg["id"], "result": result}


def test_initialize_sends_protocol_and_initialized_notification():
    transport = FakeTransport(_ok({
        "protocolVersion": PROTOCOL_VERSION,
        "capabilities": {"tools": {}},
        "serverInfo": {"name": "srv", "version": "1"},
    }))
    client = McpClient(transport)
    result = client.initialize()
    assert result["serverInfo"]["name"] == "srv"
    assert transport.sent[0]["method"] == "initialize"
    assert transport.sent[0]["params"]["protocolVersion"] == PROTOCOL_VERSION
    assert transport.notified == [{"jsonrpc": "2.0", "method": "notifications/initialized"}]
    assert client.server_info == {"name": "srv", "version": "1"}
    assert client.capabilities == {"tools": {}}


def test_ping_and_request_ids_increase():
    transport = FakeTransport(_ok({}))
    client = McpClient(transport)
    assert client.ping() is True
    client.ping()
    ids = [m["id"] for m in transport.sent]
    assert ids == sorted(ids) and len(set(ids)) == 2


def test_rpc_error_is_raised_with_code_and_data():
    def responder(msg):
        return {"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32602, "message": "bad", "data": {"k": 1}}}

    client = McpClient(FakeTransport(responder))
    with pytest.raises(McpError) as info:
        client.ping()
    assert info.value.kind == "rpc"
    assert info.value.code == -32602
    assert info.value.data == {"k": 1}


def test_mismatched_response_id_is_protocol_error():
    client = McpClient(FakeTransport(lambda msg: {"jsonrpc": "2.0", "id": 999, "result": {}}))
    with pytest.raises(McpError) as info:
        client.ping()
    assert info.value.kind == "protocol"


def test_list_tools_follows_cursor_and_normalises():
    pages = [
        {"tools": [{"name": "a", "description": "A", "inputSchema": {"type": "object"}}], "nextCursor": "c2"},
        {"tools": [{"name": "b"}, {"name": "a"}, {"description": "no name"}], "nextCursor": None},
    ]
    seen_params = []

    def responder(msg):
        seen_params.append(msg.get("params"))
        return {"jsonrpc": "2.0", "id": msg["id"], "result": pages.pop(0)}

    tools = McpClient(FakeTransport(responder)).list_tools()
    assert [t["name"] for t in tools] == ["a", "b"]
    assert tools[1]["input_schema"] == {"type": "object", "properties": {}}
    assert seen_params[1] == {"cursor": "c2"}


def test_normalize_tool_rejects_nameless_entries():
    assert normalize_tool({"description": "x"}) is None
    assert normalize_tool("nope") is None
    assert normalize_tool({"name": "t", "inputSchema": "bad"})["input_schema"]["type"] == "object"


def test_call_tool_passes_arguments_and_timeout():
    transport = FakeTransport(_ok({"content": [{"type": "text", "text": "hi"}], "isError": False}))
    result = McpClient(transport).call_tool("echo", {"text": "hi"}, timeout=7.5)
    assert result["content"][0]["text"] == "hi"
    assert transport.sent[0]["params"] == {"name": "echo", "arguments": {"text": "hi"}}
    assert transport.timeouts[-1] == 7.5


def test_non_dict_results_are_protocol_errors():
    client = McpClient(FakeTransport(lambda msg: {"jsonrpc": "2.0", "id": msg["id"], "result": "x"}))
    with pytest.raises(McpError):
        client.call_tool("t", {})


def test_raise_for_error_handles_string_error():
    with pytest.raises(McpError):
        raise_for_error({"error": "boom"})
    raise_for_error({"result": 1})  # no error -> no raise


def test_close_delegates_to_transport():
    transport = FakeTransport()
    McpClient(transport).close()
    assert transport.closed is True


# -- streamable HTTP transport -------------------------------------------

class FakeOpener:
    def __init__(self, replies):
        self.replies = list(replies)
        self.calls: list[dict] = []

    def __call__(self, method, url, headers, body, timeout):
        self.calls.append({"method": method, "url": url, "headers": headers, "body": body})
        return self.replies.pop(0)


def test_http_json_reply_and_session_header_is_echoed():
    init_body = json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"protocolVersion": PROTOCOL_VERSION, "serverInfo": {"name": "remote"}}}).encode()
    opener = FakeOpener([
        (200, {"content-type": "application/json", "mcp-session-id": "sess-1"}, init_body),
        (202, {}, b""),
        (200, {"content-type": "application/json"}, json.dumps({"jsonrpc": "2.0", "id": 2, "result": {}}).encode()),
        (200, {}, b""),  # DELETE on close
    ])
    transport = HttpTransport("https://mcp.example.test/mcp", {"Authorization": "Bearer x"}, opener=opener)
    client = McpClient(transport)
    client.initialize()
    assert transport.session_id == "sess-1"
    client.ping()
    client.close()
    assert opener.calls[0]["headers"]["Authorization"] == "Bearer x"
    assert opener.calls[0]["headers"]["Accept"].startswith("application/json")
    assert opener.calls[2]["headers"]["Mcp-Session-Id"] == "sess-1"
    assert opener.calls[2]["headers"]["MCP-Protocol-Version"] == PROTOCOL_VERSION
    assert opener.calls[3]["method"] == "DELETE"


def test_http_sse_reply_picks_matching_event():
    body = (
        'event: message\n'
        'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n'
        'event: message\n'
        'data: {"jsonrpc":"2.0","id":5,"result":{"ok":true}}\n\n'
    ).encode()
    opener = FakeOpener([(200, {"content-type": "text/event-stream"}, body)])
    transport = HttpTransport("http://127.0.0.1:9000/mcp", opener=opener)
    reply = transport.request({"jsonrpc": "2.0", "id": 5, "method": "ping"}, timeout=5)
    assert reply["result"] == {"ok": True}


def test_http_error_status_and_missing_reply_raise():
    transport = HttpTransport("https://x.test/mcp", opener=FakeOpener([(401, {}, b"denied")]))
    with pytest.raises(McpError) as info:
        transport.request({"jsonrpc": "2.0", "id": 1, "method": "ping"}, timeout=5)
    assert info.value.kind == "http" and info.value.code == 401

    transport = HttpTransport("https://x.test/mcp", opener=FakeOpener([(200, {"content-type": "application/json"}, b'{"jsonrpc":"2.0","id":9,"result":{}}')]))
    with pytest.raises(McpError):
        transport.request({"jsonrpc": "2.0", "id": 1, "method": "ping"}, timeout=5)


def test_http_invalid_json_is_protocol_error():
    transport = HttpTransport("https://x.test/mcp", opener=FakeOpener([(200, {"content-type": "application/json"}, b"<html>")]))
    with pytest.raises(McpError) as info:
        transport.request({"jsonrpc": "2.0", "id": 1, "method": "ping"}, timeout=5)
    assert info.value.kind == "protocol"


@pytest.mark.parametrize("url", ["file:///etc/passwd", "ftp://x", "not a url", ""])
def test_http_transport_rejects_non_http_urls(url):
    with pytest.raises(ValueError):
        HttpTransport(url, opener=FakeOpener([]))


def test_parse_sse_ignores_bad_events_and_trailing_data():
    raw = b'data: {"a":1}\n\ndata: not-json\n\ndata: {"b":2}'
    assert _parse_sse(raw) == [{"a": 1}, {"b": 2}]
