"""Launch-time MCP autostart: the boot hook starts flagged servers and never raises.

The manager is replaced with a fake, so no process starts and no socket opens.
"""
from __future__ import annotations

import logging

import pytest

import showme.mcp.manager as manager_mod


class _FakeManager:
    def __init__(self, started: list[str]) -> None:
        self._started = started
        self.calls = 0

    def autostart(self) -> list[str]:
        self.calls += 1
        return list(self._started)


def test_autostart_at_launch_starts_flagged_servers(monkeypatch):
    fake = _FakeManager(["aaa111"])
    monkeypatch.setattr(manager_mod, "get_manager", lambda: fake)
    assert manager_mod.autostart_at_launch() == ["aaa111"]
    assert fake.calls == 1


def test_autostart_at_launch_returns_empty_when_nothing_is_flagged(monkeypatch):
    fake = _FakeManager([])
    monkeypatch.setattr(manager_mod, "get_manager", lambda: fake)
    assert manager_mod.autostart_at_launch() == []


def test_autostart_at_launch_never_raises_on_registry_failure(monkeypatch, caplog):
    def broken():
        raise OSError("registry unreadable")

    monkeypatch.setattr(manager_mod, "get_manager", broken)
    with caplog.at_level(logging.WARNING, logger="showme.mcp.manager"):
        assert manager_mod.autostart_at_launch() == []
    assert "mcp autostart failed" in caplog.text


class _NoLaunchTransport:
    """Transport whose launch fails at once: the start is latched as an error state."""

    def __init__(self, on_log) -> None:
        self.on_log = on_log

    def start(self) -> None:
        raise RuntimeError("no launch in tests")

    def alive(self) -> bool:
        return False

    def close(self) -> None:
        return None


def test_autostart_stays_retryable_after_a_registry_read_failure(tmp_path, monkeypatch):
    from showme.mcp.jobs import JobRegistry
    from showme.mcp.manager import McpManager
    from showme.mcp.registry import ServerRegistry
    from showme.mcp.results import ResultStore

    registry = ServerRegistry(tmp_path / "state" / "mcp_servers.json")
    rec = registry.create({"name": "files", "command": "node", "auto_start": True})
    mgr = McpManager(
        registry,
        results=ResultStore(tmp_path / "cache"),
        transport_factory=lambda _rec, on_log: _NoLaunchTransport(on_log),
        jobs=JobRegistry(tmp_path / "state" / "mcp_jobs.sqlite"),
    )
    real_list = registry.list
    reads = {"n": 0}

    def flaky_list():
        reads["n"] += 1
        if reads["n"] == 1:
            raise OSError("registry locked")
        return real_list()

    monkeypatch.setattr(registry, "list", flaky_list)
    with pytest.raises(OSError):
        mgr.autostart()
    # The failed read must not latch the flag: the next call still starts the server.
    assert mgr.autostart() == [rec.id]
    assert mgr.autostart() == []
    mgr.shutdown()


def test_launch_hook_is_wired_into_the_app_lifespan():
    # The lifespan is too heavy to boot in a unit test, so pin the wiring: the
    # boot path must call the hook, and the listing route must no longer be the
    # only trigger.
    from pathlib import Path

    source = (Path(__file__).resolve().parents[1] / "showme" / "server.py").read_text(encoding="utf-8")
    assert "autostart_at_launch" in source
