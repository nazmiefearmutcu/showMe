"""MCP job registry: submit, poll, settle states, persistence, routes.

Uses the local fake MCP server as a child process (no network) and a scripted
in-memory transport for the timeout path.
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from showme.mcp.client import PROTOCOL_VERSION
from showme.mcp.jobs import ABANDONED_ERROR, JobRegistry
from showme.mcp.jsonrpc import McpError
from showme.mcp.manager import ManagerError, McpManager
from showme.mcp.registry import ServerRegistry
from showme.mcp.results import ResultStore

FAKE_SERVER = str(Path(__file__).with_name("_mcp_fake_server.py"))
TOKEN = "test-token"


def _wait_terminal(get, job_id, timeout=15.0):
    deadline = time.monotonic() + timeout
    job = get(job_id)
    while job and not job["terminal"] and time.monotonic() < deadline:
        time.sleep(0.05)
        job = get(job_id)
    return job


@pytest.fixture
def registry(tmp_path):
    return ServerRegistry(tmp_path / "state" / "mcp_servers.json")


@pytest.fixture
def manager(tmp_path, registry):
    mgr = McpManager(
        registry,
        results=ResultStore(tmp_path / "cache", inline_limit=500),
        jobs=JobRegistry(tmp_path / "state" / "mcp_jobs.sqlite"),
    )
    yield mgr
    mgr.shutdown()


def _fake_record(registry):
    return registry.create({"name": "local", "transport": "stdio", "command": sys.executable,
                            "args": [FAKE_SERVER]})


def test_job_registry_states_and_persistence(tmp_path):
    path = tmp_path / "jobs.sqlite"
    reg = JobRegistry(path)
    job = reg.create(server_id="srv1", tool="echo")
    assert job["state"] == "queued" and job["terminal"] is False and len(job["job_id"]) == 32
    reg.update(job["job_id"], state="running")
    done = reg.update(job["job_id"], state="done", output={"ok": True})
    assert done["state"] == "done" and done["terminal"] is True and done["output"] == {"ok": True}

    # A new registry over the same file (a restart) still answers the same job.
    again = JobRegistry(path).get(job["job_id"])
    assert again is not None and again["state"] == "done" and again["output"] == {"ok": True}
    assert JobRegistry(path).get("0" * 32) is None


def test_job_registry_rejects_unknown_state_and_never_invents_output():
    reg = JobRegistry()
    job = reg.create(server_id="s", tool="t")
    with pytest.raises(ValueError):
        reg.update(job["job_id"], state="finished")
    failed = reg.update(job["job_id"], state="failed", error="boom")
    assert failed["output"] is None and failed["error"] == "boom"
    assert reg.update("f" * 32, state="done") is None


def test_submit_runs_the_call_through_the_gate_and_settles_done(manager, registry):
    rec = _fake_record(registry)
    manager.start(rec.id)
    job = manager.submit_job(rec.id, "echo", {"text": "hello"})
    assert job["state"] in ("queued", "running", "done")
    settled = _wait_terminal(manager.jobs.get, job["job_id"])
    assert settled["state"] == "done", settled
    assert settled["output"]["ok"] is True
    assert settled["output"]["result"]["content"][0]["text"] == "hello"
    assert settled["output"]["data_mode"] == "external"


def test_large_job_result_is_kept_by_result_id_not_inline(manager, registry):
    rec = _fake_record(registry)
    manager.start(rec.id)
    job = manager.submit_job(rec.id, "big", {"size": 3000})
    settled = _wait_terminal(manager.jobs.get, job["job_id"])
    assert settled["state"] == "done"
    assert settled["output"] is None and settled["result_id"]
    page = manager.results.read(settled["result_id"], limit=100000)
    assert page is not None and page["total_chars"] > 3000


def test_refused_calls_are_refused_at_submit_time_not_as_jobs(manager, registry):
    rec = _fake_record(registry)
    with pytest.raises(ManagerError) as info:
        manager.submit_job(rec.id, "echo", {"text": "x"})
    assert info.value.status == 409  # server not running
    manager.start(rec.id)
    with pytest.raises(ManagerError) as info:
        manager.submit_job(rec.id, "delete_file", {"path": "x"})
    assert info.value.status == 403
    with pytest.raises(ManagerError) as info:
        manager.submit_job(rec.id, "nope", {})
    assert info.value.status == 404
    with pytest.raises(ManagerError) as info:
        manager.submit_job(rec.id, "echo", {})
    assert info.value.status == 422
    assert manager.jobs._order == []


class _TimeoutTransport:
    """Answers the handshake and tools/list, then times out every tools/call."""

    def __init__(self, on_log):
        self.on_log = on_log
        self.alive_flag = True

    def start(self):
        self.on_log("system", "scripted start")

    def alive(self):
        return self.alive_flag

    def request(self, message, timeout):
        method = message["method"]
        if method == "initialize":
            result = {"protocolVersion": PROTOCOL_VERSION, "capabilities": {"tools": {}},
                      "serverInfo": {"name": "scripted", "version": "1"}}
        elif method == "tools/list":
            result = {"tools": [{"name": "slow", "description": "", "inputSchema": {"type": "object"}}]}
        else:
            raise McpError("no answer in time", kind="timeout")
        return {"jsonrpc": "2.0", "id": message["id"], "result": result}

    def notify(self, message):
        return None

    def close(self):
        self.alive_flag = False


def test_timed_out_job_settles_as_timeout(tmp_path, registry):
    rec = registry.create({"name": "slow", "command": "node"})
    mgr = McpManager(
        registry,
        results=ResultStore(tmp_path / "cache"),
        transport_factory=lambda r, on_log: _TimeoutTransport(on_log),
        jobs=JobRegistry(tmp_path / "jobs.sqlite"),
    )
    try:
        mgr.start(rec.id)
        job = mgr.submit_job(rec.id, "slow", {})
        settled = _wait_terminal(mgr.jobs.get, job["job_id"])
        assert settled["state"] == "timeout"
        assert settled["output"] is None and "no answer" in settled["error"]
    finally:
        mgr.shutdown()


@pytest.fixture
def client(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", TOKEN)
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    import showme.bots.lifespan as lifespan
    from showme.server import build_app

    lifespan._RUNNER = None
    c = TestClient(build_app(engine_root=None), headers={"X-ShowMe-Token": TOKEN})
    yield c
    from showme.mcp.manager import get_manager

    get_manager().shutdown()


def test_job_routes_submit_poll_and_refuse(client):
    created = client.post("/api/mcp/servers", json={
        "name": "fake", "transport": "stdio", "command": sys.executable, "args": [FAKE_SERVER],
    }).json()
    sid = created["id"]
    not_running = client.post("/api/mcp/jobs", json={"server_id": sid, "tool": "echo", "arguments": {"text": "a"}})
    assert not_running.status_code == 409
    assert client.post(f"/api/mcp/servers/{sid}/start").status_code == 200

    r = client.post("/api/mcp/jobs", json={"server_id": sid, "tool": "echo", "arguments": {"text": "route"}})
    assert r.status_code == 202, r.text
    job_id = r.json()["job_id"]
    deadline = time.monotonic() + 15
    body = client.get(f"/api/mcp/jobs/{job_id}").json()
    while not body["terminal"] and time.monotonic() < deadline:
        time.sleep(0.05)
        body = client.get(f"/api/mcp/jobs/{job_id}").json()
    assert body["state"] == "done"
    assert body["output"]["result"]["content"][0]["text"] == "route"

    assert client.get("/api/mcp/jobs/" + "a" * 32).status_code == 404
    assert client.get("/api/mcp/jobs/not-a-job").status_code == 422


def test_tool_error_result_settles_as_failed_not_done(manager, monkeypatch):
    job = manager.jobs.create(server_id="s", tool="t")
    error_result = {"server_id": "s", "tool": "t", "ok": False, "is_error": True, "result_id": None,
                    "truncated": False, "result": {"content": [{"type": "text", "text": "bad input"}]}}
    monkeypatch.setattr(manager, "call", lambda *args, **kwargs: error_result)
    manager._run_job(job["job_id"], "s", "t", {})
    settled = manager.jobs.get(job["job_id"])
    assert settled["state"] == "failed"
    assert settled["error"] == "the tool returned an error result"
    # The server's own error content is kept so the caller can read what it said.
    assert settled["output"]["result"]["content"][0]["text"] == "bad input"


def test_jobs_abandoned_by_a_restart_settle_as_failed(tmp_path):
    path = tmp_path / "jobs.sqlite"
    first = JobRegistry(path)
    queued = first.create(server_id="s", tool="t")
    running = first.create(server_id="s", tool="t")
    first.update(running["job_id"], state="running")
    # A new registry over the same file is what a restarted sidecar builds.
    second = JobRegistry(path)
    for job in (queued, running):
        row = second.get(job["job_id"])
        assert row["state"] == "failed" and row["terminal"] is True
        assert row["error"] == ABANDONED_ERROR
