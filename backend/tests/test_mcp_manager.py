"""Registry, results store, runtime lifecycle and gated tool calls.

Most tests use a fake transport factory (no processes). The stdio tests
launch ``_mcp_fake_server.py`` as a local child process; no network is used.
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

from showme.mcp.client import PROTOCOL_VERSION
from showme.mcp.jsonrpc import McpError
from showme.mcp.manager import ManagerError, McpManager, is_write_like
from showme import secret_store
from showme.mcp.registry import MASK, ServerRegistry, resolve_secret_values, secret_account, validate_fields
from showme.mcp.results import ResultStore
from showme.mcp.transport import StdioTransport

FAKE_SERVER = str(Path(__file__).with_name("_mcp_fake_server.py"))
TOOLS = [
    {"name": "get_quote", "description": "Quote", "inputSchema": {
        "type": "object", "properties": {"symbol": {"type": "string"}}, "required": ["symbol"]}},
    {"name": "place_order", "description": "Order", "inputSchema": {"type": "object"}},
    {"name": "blob", "description": "Big", "inputSchema": {"type": "object"}},
]


class ScriptedTransport:
    """In-memory transport: answers initialize, tools/list and tools/call."""

    def __init__(self, on_log, *, fail_start=False, big_size=0, call_error=None):
        self.on_log = on_log
        self.fail_start = fail_start
        self.big_size = big_size
        self.call_error = call_error
        self.alive_flag = True
        self.closed = False
        self.calls: list[tuple[str, dict]] = []

    def start(self):
        if self.fail_start:
            raise McpError("could not launch", kind="transport")
        self.on_log("system", "scripted start")

    def alive(self):
        return self.alive_flag

    def request(self, message, timeout):
        method = message["method"]
        if method == "initialize":
            result = {"protocolVersion": PROTOCOL_VERSION, "capabilities": {"tools": {}},
                      "serverInfo": {"name": "scripted", "version": "9"}}
        elif method == "tools/list":
            result = {"tools": TOOLS}
        elif method == "tools/call":
            if self.call_error:
                raise McpError(self.call_error, kind="timeout")
            name = message["params"]["name"]
            args = message["params"]["arguments"]
            self.calls.append((name, args))
            if name == "blob":
                result = {"content": [{"type": "text", "text": "x" * self.big_size}],
                          "structuredContent": {"blob": "y" * self.big_size}, "isError": False}
            else:
                result = {"content": [{"type": "text", "text": f"{name}:{args}"}], "isError": False}
        else:
            raise McpError("unexpected", kind="protocol")
        return {"jsonrpc": "2.0", "id": message["id"], "result": result}

    def notify(self, message):
        self.on_log("out", message["method"])

    def close(self):
        self.closed = True
        self.alive_flag = False


@pytest.fixture
def registry(tmp_path):
    return ServerRegistry(tmp_path / "state" / "mcp_servers.json")


@pytest.fixture
def make_manager(tmp_path, registry):
    holder = {}

    def factory(**kwargs):
        mode = kwargs.pop("mode", {})

        def build(rec, on_log):
            t = ScriptedTransport(on_log, **mode)
            holder["last"] = t
            return t

        return McpManager(
            registry,
            results=ResultStore(tmp_path / "cache", inline_limit=2000),
            transport_factory=build,
            **kwargs,
        ), holder

    return factory


def _stdio_record(registry, **overrides):
    data = {"name": "local", "transport": "stdio", "command": sys.executable, "args": [FAKE_SERVER]}
    data.update(overrides)
    return registry.create(data)


# -- registry ------------------------------------------------------------

def test_create_masks_env_and_keeps_values_in_keychain_not_file(registry, tmp_path):
    # Values moved from the registry file to the OS keychain: the file keeps names only.
    rec = registry.create({"name": "s", "command": "npx", "args": ["x"], "env": {"API_KEY": "secret-123"}})
    public = rec.to_public()
    assert public["env"] == {"API_KEY": MASK}
    assert public["env_keys"] == ["API_KEY"]
    assert public["secret_storage"] == "keychain"
    assert "secret-123" not in str(public)
    text = (tmp_path / "state" / "mcp_servers.json").read_text(encoding="utf-8")
    assert "secret-123" not in text
    assert "API_KEY" in text
    assert secret_store.read_mcp_secret(secret_account(rec.id, "env", "API_KEY")) == "secret-123"


def test_reloading_registry_keeps_servers(registry, tmp_path):
    rec = registry.create({"name": "s", "command": "node", "auto_start": True})
    again = ServerRegistry(tmp_path / "state" / "mcp_servers.json")
    loaded = again.get(rec.id)
    assert loaded is not None and loaded.auto_start is True and loaded.command == "node"


def test_update_keeps_masked_secret_values(registry):
    rec = registry.create({"name": "s", "command": "node", "env": {"TOKEN": "abc"}})
    registry.update(rec.id, {"env": {"TOKEN": MASK, "EXTRA": "1"}})
    env, _headers, missing = resolve_secret_values(registry.get(rec.id))
    assert env == {"TOKEN": "abc", "EXTRA": "1"} and missing == []


def test_update_partial_keeps_other_fields(registry):
    rec = registry.create({"name": "s", "command": "node", "args": ["a"], "env": {"K": "v"}})
    updated = registry.update(rec.id, {"name": "renamed"})
    assert updated.name == "renamed"
    assert updated.args == ["a"]
    env, _headers, _missing = resolve_secret_values(updated)
    assert env == {"K": "v"}


def test_delete_and_missing_ids(registry):
    rec = registry.create({"name": "s", "command": "node"})
    assert registry.delete(rec.id) is True
    assert registry.delete(rec.id) is False
    with pytest.raises(KeyError):
        registry.update(rec.id, {"name": "x"})


@pytest.mark.parametrize("data", [
    {"name": "", "command": "node"},
    {"name": "x" * 65, "command": "node"},
    {"name": "s", "transport": "carrier-pigeon", "command": "node"},
    {"name": "s", "command": ""},
    {"name": "s", "transport": "http", "url": "ftp://x"},
    {"name": "s", "transport": "http", "url": ""},
    {"name": "s", "command": "node", "env": {"bad key": "1"}},
    {"name": "s", "command": "node", "env": {"K": 5}},
    {"name": "s", "command": "node", "args": "not-a-list"},
    {"name": "s", "command": "node", "args": ["ok\nline"]},
])
def test_invalid_server_definitions_are_rejected(data):
    with pytest.raises(ValueError):
        validate_fields(data)


def test_http_definition_drops_stdio_fields():
    fields = validate_fields({"name": "r", "transport": "http", "url": "https://m.example/mcp",
                              "command": "ignored", "args": ["x"], "headers": {"Authorization": "t"}})
    assert fields["command"] == "" and fields["args"] == [] and fields["headers"] == {"Authorization": "t"}


def test_corrupt_registry_is_moved_aside(tmp_path):
    path = tmp_path / "state" / "mcp_servers.json"
    path.parent.mkdir(parents=True)
    path.write_text("{not json", encoding="utf-8")
    reg = ServerRegistry(path)
    assert reg.list() == []
    assert path.with_suffix(".corrupt.json").exists()


def test_tool_enable_defaults_follow_write_like_names(registry):
    rec = registry.create({"name": "s", "command": "node"})
    registry.set_tool_enabled(rec.id, ["get_quote"], True)
    assert registry.get(rec.id).tool_enabled == {"get_quote": True}
    with pytest.raises(ValueError):
        registry.set_tool_enabled(rec.id, [""], True)
    with pytest.raises(KeyError):
        registry.set_tool_enabled("missing", ["x"], True)


def test_write_like_detection():
    assert is_write_like("delete_file")
    assert is_write_like("placeOrder") is True  # camelCase splits into 'place' and 'Order'
    assert is_write_like("send_email")
    assert is_write_like("SetValue")
    assert is_write_like("get_quote") is False
    assert is_write_like("settings_read") is False


# -- results store ---------------------------------------------------------

def test_small_result_is_inline(tmp_path):
    store = ResultStore(tmp_path, inline_limit=100)
    out = store.put({"a": 1})
    assert out["truncated"] is False and out["result_id"] is None


def test_large_result_is_stored_and_pageable(tmp_path):
    store = ResultStore(tmp_path, inline_limit=50)
    payload = {"rows": list(range(200))}
    out = store.put(payload)
    assert out["truncated"] is True and out["stored"] is True
    assert len(out["preview"]) == 50
    page = store.read(out["result_id"], offset=0, limit=100)
    assert page["has_more"] is True and len(page["text"]) == 100
    full = store.read(out["result_id"], offset=0, limit=100000)
    assert full["has_more"] is False and '"rows"' in full["text"]


def test_result_store_rejects_bad_ids_and_prunes(tmp_path):
    store = ResultStore(tmp_path, inline_limit=10, max_files=2)
    assert store.read("../../etc/passwd") is None
    assert store.read("0" * 32) is None
    ids = [store.put({"n": i, "pad": "z" * 40})["result_id"] for i in range(4)]
    kept = [i for i in ids if (tmp_path / f"{i}.json").exists()]
    assert len(kept) == 2


def test_oversized_result_is_previewed_not_stored(tmp_path):
    store = ResultStore(tmp_path, inline_limit=10, max_bytes=100)
    out = store.put({"pad": "z" * 500})
    assert out["truncated"] is True and out["stored"] is False and out["result_id"] is None


# -- lifecycle -----------------------------------------------------------

def test_start_status_stop_restart_and_logs(make_manager, registry):
    mgr, holder = make_manager()
    rec = registry.create({"name": "s", "command": "node"})
    assert mgr.status(rec.id)["status"] == "stopped"
    st = mgr.start(rec.id)
    assert st["status"] == "running" and st["server_info"]["name"] == "scripted"
    assert mgr.start(rec.id)["status"] == "running"  # idempotent
    first = holder["last"]
    st = mgr.restart(rec.id)
    assert st["status"] == "running"
    assert first.closed is True
    assert mgr.stop(rec.id)["status"] == "stopped"
    logs = mgr.logs(rec.id)
    assert logs["last_seq"] > 0
    assert any("scripted start" in row["line"] for row in logs["lines"])
    assert any("stopped by user" in row["line"] for row in logs["lines"])


def test_start_failure_sets_error_state(make_manager, registry):
    mgr, _ = make_manager(mode={"fail_start": True})
    rec = registry.create({"name": "s", "command": "node"})
    st = mgr.start(rec.id)
    assert st["status"] == "error"
    assert "could not launch" in st["last_error"]


def test_disabled_server_cannot_start(make_manager, registry):
    mgr, _ = make_manager()
    rec = registry.create({"name": "s", "command": "node", "enabled": False})
    with pytest.raises(ManagerError) as info:
        mgr.start(rec.id)
    assert info.value.status == 409


def test_unknown_server_is_404(make_manager):
    mgr, _ = make_manager()
    with pytest.raises(ManagerError) as info:
        mgr.start("nope")
    assert info.value.status == 404


def test_autostart_runs_once_for_flagged_servers(make_manager, registry):
    mgr, _ = make_manager()
    auto = registry.create({"name": "a", "command": "node", "auto_start": True})
    registry.create({"name": "b", "command": "node"})
    assert mgr.autostart() == [auto.id]
    assert mgr.status(auto.id)["status"] == "running"
    assert mgr.autostart() == []
    mgr.shutdown()
    assert mgr.status(auto.id)["status"] == "stopped"


def test_dead_process_is_reported_as_error(make_manager, registry):
    mgr, holder = make_manager()
    rec = registry.create({"name": "s", "command": "node"})
    mgr.start(rec.id)
    holder["last"].alive_flag = False
    st = mgr.status(rec.id)
    assert st["status"] == "error" and "exited" in st["last_error"]


def test_list_servers_includes_runtime(make_manager, registry):
    mgr, _ = make_manager()
    registry.create({"name": "s", "command": "node", "env": {"K": "secret"}})
    [row] = mgr.list_servers()
    assert row["runtime"]["status"] == "stopped"
    assert row["env"] == {"K": MASK}


def test_delete_stops_running_server(make_manager, registry):
    mgr, holder = make_manager()
    rec = registry.create({"name": "s", "command": "node"})
    mgr.start(rec.id)
    assert mgr.delete_server(rec.id) is True
    assert holder["last"].closed is True
    assert mgr.delete_server(rec.id) is False


# -- tools ---------------------------------------------------------------

def test_list_tools_requires_running_server(make_manager, registry):
    mgr, _ = make_manager()
    rec = registry.create({"name": "s", "command": "node"})
    with pytest.raises(ManagerError) as info:
        mgr.list_tools(rec.id)
    assert info.value.status == 409


def test_list_tools_marks_default_enablement(make_manager, registry):
    mgr, _ = make_manager()
    rec = registry.create({"name": "s", "command": "node"})
    mgr.start(rec.id)
    out = mgr.list_tools(rec.id)
    by_name = {t["name"]: t for t in out["tools"]}
    assert by_name["get_quote"]["enabled"] is True
    assert by_name["place_order"]["enabled"] is False and by_name["place_order"]["write_like"] is True
    assert out["count"] == 3 and out["enabled_count"] == 2


def test_bulk_toggle_and_per_tool_toggle(make_manager, registry):
    mgr, _ = make_manager()
    rec = registry.create({"name": "s", "command": "node"})
    mgr.start(rec.id)
    mgr.list_tools(rec.id)
    mgr.bulk_set_tools(rec.id, True)
    assert mgr.list_tools(rec.id)["enabled_count"] == 3
    mgr.set_tool_enabled(rec.id, ["blob"], False)
    assert mgr.list_tools(rec.id)["enabled_count"] == 2
    mgr.bulk_set_tools(rec.id, False, ["get_quote", "blob"])
    assert mgr.list_tools(rec.id)["enabled_count"] == 1


def test_bulk_all_needs_loaded_tool_list(make_manager, registry):
    mgr, _ = make_manager()
    rec = registry.create({"name": "s", "command": "node"})
    with pytest.raises(ManagerError) as info:
        mgr.bulk_set_tools(rec.id, True)
    assert info.value.status == 409


def test_call_respects_enable_gate_and_schema(make_manager, registry):
    mgr, holder = make_manager()
    rec = registry.create({"name": "s", "command": "node"})
    mgr.start(rec.id)
    with pytest.raises(ManagerError) as info:
        mgr.call(rec.id, "place_order", {})
    assert info.value.status == 403
    assert holder["last"].calls == []

    with pytest.raises(ManagerError) as info:
        mgr.call(rec.id, "get_quote", {})
    assert info.value.status == 422
    assert info.value.detail and "required" in info.value.detail[0]

    with pytest.raises(ManagerError) as info:
        mgr.call(rec.id, "get_quote", {"symbol": 5})
    assert info.value.status == 422

    with pytest.raises(ManagerError) as info:
        mgr.call(rec.id, "unknown_tool", {})
    assert info.value.status == 404


def test_call_returns_labelled_inline_result(make_manager, registry):
    mgr, _ = make_manager()
    rec = registry.create({"name": "s", "command": "node"})
    mgr.start(rec.id)
    out = mgr.call(rec.id, "get_quote", {"symbol": "ABC"})
    assert out["ok"] is True and out["data_mode"] == "external"
    assert out["source"] == "mcp:s" and out["as_of"]
    assert out["truncated"] is False and out["result"]["content"][0]["text"].startswith("get_quote")


def test_large_call_result_is_truncated_and_retrievable(make_manager, registry):
    mgr, _ = make_manager(mode={"big_size": 5000})
    rec = registry.create({"name": "s", "command": "node"})
    mgr.start(rec.id)
    out = mgr.call(rec.id, "blob", {})
    assert out["truncated"] is True and out["result"] is None
    assert out["result_id"] and len(out["preview"]) == 2000
    page = mgr.results.read(out["result_id"], offset=0, limit=100000)
    assert '"structuredContent"' in page["text"]


def test_call_transport_error_maps_to_502(make_manager, registry):
    mgr, _ = make_manager(mode={"call_error": "timed out"})
    rec = registry.create({"name": "s", "command": "node"})
    mgr.start(rec.id)
    with pytest.raises(ManagerError) as info:
        mgr.call(rec.id, "get_quote", {"symbol": "A"})
    assert info.value.status == 502
    assert any("failed" in row["line"] for row in mgr.logs(rec.id)["lines"])


def test_call_requires_running_server(make_manager, registry):
    mgr, _ = make_manager()
    rec = registry.create({"name": "s", "command": "node"})
    with pytest.raises(ManagerError) as info:
        mgr.call(rec.id, "get_quote", {"symbol": "A"})
    assert info.value.status == 409


# -- real stdio subprocess (local child process) -----------------------------

def test_stdio_end_to_end_with_fake_server(registry, tmp_path):
    rec = _stdio_record(registry, env={"FAKE_MCP_LOG": "1"})
    mgr = McpManager(registry, results=ResultStore(tmp_path / "c", inline_limit=500))
    try:
        st = mgr.start(rec.id)
        assert st["status"] == "running", st
        tools = mgr.list_tools(rec.id)
        names = {t["name"] for t in tools["tools"]}
        assert {"echo", "big", "delete_file"} <= names
        out = mgr.call(rec.id, "echo", {"text": "hello"})
        assert out["result"]["content"][0]["text"] == "hello"
        big = mgr.call(rec.id, "big", {"size": 2000})
        assert big["truncated"] is True
        assert mgr.results.read(big["result_id"], limit=100000)["total_chars"] > 2000
        with pytest.raises(ManagerError) as info:
            mgr.call(rec.id, "delete_file", {"path": "x"})
        assert info.value.status == 403
        lines = [row["line"] for row in mgr.logs(rec.id, limit=500)["lines"]]
        assert any("fake server booting" in line for line in lines)
    finally:
        mgr.shutdown()
    assert mgr.status(rec.id)["status"] == "stopped"


def test_stdio_missing_command_becomes_error_state(registry, tmp_path):
    rec = registry.create({"name": "ghost", "command": "definitely-not-a-real-binary-showme"})
    mgr = McpManager(registry, results=ResultStore(tmp_path / "c"))
    try:
        st = mgr.start(rec.id)
        assert st["status"] == "error" and st["last_error"]
    finally:
        mgr.shutdown()


def test_stdio_transport_requires_command():
    with pytest.raises(ValueError):
        StdioTransport("  ")
