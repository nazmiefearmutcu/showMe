"""MCP export server core: JSON-RPC handling, gating, labelled results, stdio.

The showMe executor is replaced with an in-memory fake; no provider or
network call happens in this module.
"""
from __future__ import annotations

import asyncio
import io
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from showme.mcp.export import save_enabled_categories
from showme.mcp.server import ShowMeMcpServer, backend_root, serve_stdio

BACKEND = Path(__file__).resolve().parents[1]


@pytest.fixture
def home(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    return tmp_path


class FakeExecutor:
    def __init__(self, payload=None, error: Exception | None = None):
        self.payload = payload
        self.error = error
        self.calls: list[tuple[str, dict]] = []

    async def __call__(self, code, params):
        self.calls.append((code, params))
        if self.error is not None:
            raise self.error
        return self.payload


LIVE_PAYLOAD = {
    "data_state": "live",
    "sources": ["yfinance"],
    "fetched_at": "2026-11-29T10:00:00+00:00",
    "warnings": [],
    "data": {"last": None, "currency": "USD"},
}


def _rpc(server: ShowMeMcpServer, msg):
    return asyncio.run(server.handle(msg))


def _text_payload(reply) -> dict:
    return json.loads(reply["result"]["content"][0]["text"])


def test_initialize_negotiates_protocol_and_declares_tools(home):
    server = ShowMeMcpServer(executor=FakeExecutor())
    reply = _rpc(server, {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}})
    assert reply["id"] == 1
    assert reply["result"]["protocolVersion"] == "2025-06-18"
    assert reply["result"]["capabilities"] == {"tools": {"listChanged": False}}
    assert reply["result"]["serverInfo"]["name"] == "showme"
    assert "data_mode" in reply["result"]["instructions"]

    fallback = _rpc(server, {"jsonrpc": "2.0", "id": 2, "method": "initialize", "params": {"protocolVersion": "1999-01-01"}})
    assert fallback["result"]["protocolVersion"] == "2025-03-26"


def test_notifications_and_client_replies_get_no_reply(home):
    server = ShowMeMcpServer(executor=FakeExecutor())
    assert _rpc(server, {"jsonrpc": "2.0", "method": "notifications/initialized"}) is None
    assert _rpc(server, {"jsonrpc": "2.0", "id": 9, "result": {}}) is None


def test_ping_and_unknown_method(home):
    server = ShowMeMcpServer(executor=FakeExecutor())
    assert _rpc(server, {"jsonrpc": "2.0", "id": 3, "method": "ping"}) == {"jsonrpc": "2.0", "id": 3, "result": {}}
    missing = _rpc(server, {"jsonrpc": "2.0", "id": 4, "method": "resources/templates/list"})
    assert missing["error"]["code"] == -32601


def test_invalid_envelope_and_params_are_rejected(home):
    server = ShowMeMcpServer(executor=FakeExecutor())
    bad = _rpc(server, {"id": 5, "method": "ping"})
    assert bad["error"]["code"] == -32600 and bad["id"] is None
    bad_params = _rpc(server, {"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": []})
    assert bad_params["error"]["code"] == -32602
    assert _rpc(server, []) ["error"]["code"] == -32600


def test_tools_list_is_empty_until_a_category_is_enabled(home):
    server = ShowMeMcpServer(executor=FakeExecutor())
    assert _rpc(server, {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})["result"]["tools"] == []

    save_enabled_categories(["equities"])
    names = {t["name"] for t in _rpc(server, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"})["result"]["tools"]}
    assert "showme_quote" not in names  # QUOTE is charts_tech, not equities
    assert names and all(n.startswith("showme_") for n in names)

    save_enabled_categories(["charts_tech"])
    names = {t["name"] for t in _rpc(server, {"jsonrpc": "2.0", "id": 3, "method": "tools/list"})["result"]["tools"]}
    assert "showme_quote" in names
    assert "showme_aim" not in names


def test_tools_call_returns_labelled_result_with_nulls_kept(home):
    save_enabled_categories(["charts_tech"])
    fake = FakeExecutor(payload=LIVE_PAYLOAD)
    server = ShowMeMcpServer(executor=fake)
    reply = _rpc(server, {
        "jsonrpc": "2.0", "id": 7, "method": "tools/call",
        "params": {"name": "showme_quote", "arguments": {"symbol": "AAPL"}},
    })
    assert reply["result"]["isError"] is False
    body = _text_payload(reply)
    assert body["code"] == "QUOTE"
    assert body["data_mode"] == "live"
    assert body["source"] == ["yfinance"]
    assert body["as_of"] == "2026-11-29T10:00:00+00:00"
    assert body["data"] == {"last": None, "currency": "USD"}
    assert fake.calls == [("QUOTE", {"symbol": "AAPL"})]


def test_provider_exception_becomes_labelled_failure(home):
    save_enabled_categories(["charts_tech"])
    server = ShowMeMcpServer(executor=FakeExecutor(error=RuntimeError("upstream 503")))
    reply = _rpc(server, {"jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": {"name": "showme_quote", "arguments": {"symbol": "AAPL"}}})
    assert reply["result"]["isError"] is True
    body = _text_payload(reply)
    assert body["data_mode"] == "provider_unavailable"
    assert body["source"] == []
    assert body["warnings"] == ["RuntimeError: upstream 503"]
    assert body["as_of"]


def test_provider_unavailable_payload_sets_is_error(home):
    save_enabled_categories(["charts_tech"])
    payload = {"data_state": "provider_unavailable", "sources": [], "fetched_at": "t", "warnings": ["no key"], "data": None}
    server = ShowMeMcpServer(executor=FakeExecutor(payload=payload))
    reply = _rpc(server, {"jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": {"name": "showme_quote", "arguments": {"symbol": "X"}}})
    assert reply["result"]["isError"] is True
    assert _text_payload(reply)["warnings"] == ["no key"]


def test_disabled_and_unknown_tools_are_refused_without_running(home):
    fake = FakeExecutor(payload=LIVE_PAYLOAD)
    server = ShowMeMcpServer(executor=fake)
    disabled = _rpc(server, {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "showme_quote", "arguments": {"symbol": "A"}}})
    assert disabled["error"]["code"] == -32602
    unknown = _rpc(server, {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "showme_aim", "arguments": {}}})
    assert unknown["error"]["code"] == -32602
    assert fake.calls == []


def test_arguments_are_validated_before_the_function_runs(home):
    save_enabled_categories(["charts_tech"])
    fake = FakeExecutor(payload=LIVE_PAYLOAD)
    server = ShowMeMcpServer(executor=fake)
    missing = _rpc(server, {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "showme_quote", "arguments": {}}})
    assert missing["result"]["isError"] is True
    assert "symbol" in missing["result"]["content"][0]["text"]
    extra = _rpc(server, {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "showme_quote", "arguments": {"symbol": "A", "order_qty": 5}}})
    assert extra["result"]["isError"] is True
    assert fake.calls == []


def test_batch_drops_notifications_and_empty_batch_is_an_error(home):
    server = ShowMeMcpServer(executor=FakeExecutor())
    replies = _rpc(server, [
        {"jsonrpc": "2.0", "id": 1, "method": "ping"},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
    ])
    assert replies == [{"jsonrpc": "2.0", "id": 1, "result": {}}]
    assert _rpc(server, [{"jsonrpc": "2.0", "method": "notifications/initialized"}]) is None
    assert _rpc(server, [])["error"]["code"] == -32600


def test_stdio_loop_answers_each_line_and_survives_bad_json(home):
    save_enabled_categories(["charts_tech"])
    lines = [
        json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}),
        "{not json",
        json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        "",
        json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
    ]
    stdin = io.StringIO("\n".join(lines) + "\n")
    stdout = io.StringIO()
    asyncio.run(serve_stdio(ShowMeMcpServer(executor=FakeExecutor()), stdin, stdout))
    replies = [json.loads(line) for line in stdout.getvalue().splitlines()]
    assert [r.get("id") for r in replies] == [1, None, 2]
    assert replies[1]["error"]["code"] == -32700
    assert any(t["name"] == "showme_quote" for t in replies[2]["result"]["tools"])


def test_stdio_process_starts_offline_and_writes_only_protocol_frames(home):
    save_enabled_categories([])
    env = dict(os.environ)
    env["PYTHONPATH"] = str(backend_root())
    env["SHOWME_HOME"] = str(home)
    env["PYTHONIOENCODING"] = "utf-8"
    payload = "\n".join([
        json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}}),
        json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
    ]) + "\n"
    proc = subprocess.run(
        [sys.executable, "-m", "showme.mcp.server"],
        input=payload,
        capture_output=True,
        text=True,
        env=env,
        cwd=str(BACKEND),
        timeout=120,
    )
    assert proc.returncode == 0, proc.stderr
    frames = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
    assert [f["id"] for f in frames] == [1, 2]
    assert frames[1]["result"]["tools"] == []
