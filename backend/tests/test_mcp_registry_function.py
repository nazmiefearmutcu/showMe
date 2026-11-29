"""MCP Servers function: registration, seed pairing and the read-only snapshot.

The manager and the export categories are replaced with fakes, so the test never starts a
process, never opens a socket and never reads the real app data folder.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.api import mcp_registry


def test_mcp_is_registered_in_the_function_registry() -> None:
    assert FunctionRegistry.get("MCP") is not None
    assert "MCP" in FunctionRegistry.codes()


def test_mcp_seed_is_registered_with_matching_code() -> None:
    from showme.manifest import REGISTRY, load_seeds

    load_seeds()
    manifest = REGISTRY.get("MCP")
    assert manifest.code == "MCP"
    assert [col.key for col in manifest.table_schema.columns][:2] == ["name", "transport"]


class _FakeRegistry:
    def __init__(self, records: list[Any]) -> None:
        self._records = records

    def list(self) -> list[Any]:
        return list(self._records)


class _FakeManager:
    def __init__(self, records: list[Any], statuses: dict[str, dict[str, Any]]) -> None:
        self.registry = _FakeRegistry(records)
        self._statuses = statuses

    def status(self, server_id: str) -> dict[str, Any]:
        return self._statuses[server_id]


def _record(sid: str, name: str, transport: str = "stdio") -> SimpleNamespace:
    return SimpleNamespace(id=sid, name=name, transport=transport, enabled=True, auto_start=False)


def _status(status: str, tool_count: int | None, last_error: str | None = None) -> dict[str, Any]:
    return {
        "status": status,
        "tool_count": tool_count,
        "last_error": last_error,
        "as_of": "2026-11-29T00:00:00+00:00",
    }


def test_snapshot_keeps_unknown_tool_counts_null_and_counts_states(monkeypatch) -> None:
    manager = _FakeManager(
        [_record("aaa", "files"), _record("bbb", "remote", "http"), _record("ccc", "broken")],
        {
            "aaa": _status("running", 4),
            "bbb": _status("stopped", None),
            "ccc": _status("error", None, "initialize failed"),
        },
    )
    monkeypatch.setattr(mcp_registry, "get_manager", lambda: manager)
    monkeypatch.setattr(mcp_registry, "load_enabled_categories", lambda: ["equities"])

    result = asyncio.run(mcp_registry.MCPFunction().execute())
    data = result.data

    assert result.sources == ["showme-mcp-registry"]
    assert [row["name"] for row in data["rows"]] == ["files", "remote", "broken"]
    assert data["rows"][1]["tool_count"] is None
    assert data["rows"][1]["status"] == "stopped"
    assert data["rows"][2]["last_error"] == "initialize failed"
    assert data["summary"]["servers"] == 3
    assert data["summary"]["running"] == 1
    assert data["summary"]["errored"] == 1
    assert data["summary"]["export_categories"] == ["equities"]
    assert "methodology" in data and "field_dictionary" in data


def test_snapshot_with_no_servers_is_an_honest_empty_list(monkeypatch) -> None:
    monkeypatch.setattr(mcp_registry, "get_manager", lambda: _FakeManager([], {}))
    monkeypatch.setattr(mcp_registry, "load_enabled_categories", lambda: [])

    data = asyncio.run(mcp_registry.MCPFunction().execute()).data

    assert data["rows"] == []
    assert data["summary"]["servers"] == 0
    assert data["summary"]["export_categories_enabled"] == 0
