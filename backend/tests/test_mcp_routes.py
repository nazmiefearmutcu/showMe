"""/api/mcp/* routes: registry CRUD, lifecycle, tool matrix and gated calls.

The end-to-end test launches the local fake MCP server as a child process;
no network is used anywhere in this module.
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from showme.server import build_app

FAKE_SERVER = str(Path(__file__).with_name("_mcp_fake_server.py"))
TOKEN = "test-token"


@pytest.fixture
def client(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", TOKEN)
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    import showme.bots.lifespan as lifespan

    lifespan._RUNNER = None
    app = build_app(engine_root=None)
    c = TestClient(app, headers={"X-ShowMe-Token": TOKEN})
    yield c
    from showme.mcp.manager import get_manager

    get_manager().shutdown()


def _create(client, **overrides):
    body = {"name": "fake", "transport": "stdio", "command": sys.executable, "args": [FAKE_SERVER]}
    body.update(overrides)
    r = client.post("/api/mcp/servers", json=body)
    assert r.status_code == 201, r.text
    return r.json()


def test_create_list_update_delete_and_masking(client):
    created = _create(client, env={"API_TOKEN": "super-secret"})
    assert created["env"] == {"API_TOKEN": "********"}
    assert "super-secret" not in client.get("/api/mcp/servers").text

    listed = client.get("/api/mcp/servers").json()
    assert listed["count"] == 1
    assert listed["servers"][0]["runtime"]["status"] == "stopped"

    r = client.put(f"/api/mcp/servers/{created['id']}", json={"name": "renamed", "env": {"API_TOKEN": "********"}})
    assert r.status_code == 200 and r.json()["name"] == "renamed"
    assert client.get(f"/api/mcp/servers/{created['id']}").json()["env_keys"] == ["API_TOKEN"]

    assert client.delete(f"/api/mcp/servers/{created['id']}").json()["deleted"] is True
    assert client.delete(f"/api/mcp/servers/{created['id']}").status_code == 404


def test_create_validation_errors_are_400_or_422(client):
    assert client.post("/api/mcp/servers", json={"name": "x", "transport": "pigeon"}).status_code == 422
    assert client.post("/api/mcp/servers", json={"name": "x", "command": ""}).status_code == 400
    assert client.post("/api/mcp/servers", json={"name": "x", "transport": "http", "url": "ftp://a"}).status_code == 400
    assert client.post("/api/mcp/servers", json={"name": ""}).status_code == 422


def test_http_server_is_accepted_without_network(client):
    r = client.post("/api/mcp/servers", json={"name": "remote", "transport": "http",
                                             "url": "https://mcp.example.test/mcp",
                                             "headers": {"Authorization": "Bearer t"}})
    assert r.status_code == 201
    assert r.json()["headers"] == {"Authorization": "********"}


def test_unknown_server_routes_return_404(client):
    assert client.get("/api/mcp/servers/doesnotexist").status_code == 404
    assert client.put("/api/mcp/servers/doesnotexist", json={"name": "x"}).status_code == 404
    assert client.post("/api/mcp/servers/doesnotexist/start").status_code == 404
    assert client.get("/api/mcp/servers/doesnotexist/logs").status_code == 404


def test_tools_and_call_require_running_server(client):
    created = _create(client)
    assert client.get("/api/mcp/tools", params={"server_id": created["id"]}).status_code == 409
    r = client.post("/api/mcp/call", json={"server_id": created["id"], "tool": "echo", "arguments": {"text": "x"}})
    assert r.status_code == 409


def test_bad_result_id_and_missing_result(client):
    assert client.get("/api/mcp/results/not-hex").status_code == 422
    assert client.get("/api/mcp/results/" + "a" * 32).status_code == 404


def test_end_to_end_stdio_lifecycle_and_tool_matrix(client):
    created = _create(client, auto_start=False, env={"FAKE_MCP_LOG": "1"})
    sid = created["id"]

    started = client.post(f"/api/mcp/servers/{sid}/start").json()
    assert started["status"] == "running", started
    assert started["server_info"]["name"] == "fake"

    tools = client.get("/api/mcp/tools", params={"server_id": sid}).json()
    by_name = {t["name"]: t for t in tools["tools"]}
    assert by_name["echo"]["enabled"] is True
    assert by_name["delete_file"]["enabled"] is False  # write-like default off

    r = client.put(f"/api/mcp/tools/{sid}/echo", json={"enabled": False})
    assert r.status_code == 200
    assert client.post("/api/mcp/call", json={"server_id": sid, "tool": "echo", "arguments": {"text": "a"}}).status_code == 403
    client.put(f"/api/mcp/tools/{sid}/echo", json={"enabled": True})

    ok = client.post("/api/mcp/call", json={"server_id": sid, "tool": "echo", "arguments": {"text": "hello"}}).json()
    assert ok["ok"] is True and ok["data_mode"] == "external"
    assert ok["result"]["content"][0]["text"] == "hello"

    bad = client.post("/api/mcp/call", json={"server_id": sid, "tool": "echo", "arguments": {"text": "x" * 200}})
    assert bad.status_code == 422

    big = client.post("/api/mcp/call", json={"server_id": sid, "tool": "big", "arguments": {"size": 30000}}).json()
    assert big["truncated"] is True and big["result_id"]
    page = client.get(f"/api/mcp/results/{big['result_id']}", params={"offset": 0, "limit": 500}).json()
    assert page["total_chars"] > 30000 and len(page["text"]) == 500

    bulk = client.post(f"/api/mcp/tools/{sid}/bulk", json={"enabled": False, "names": ["echo", "big"]})
    assert bulk.status_code == 200
    assert client.post(f"/api/mcp/tools/{sid}/bulk", json={"enabled": True}).status_code == 200

    logs = client.get(f"/api/mcp/servers/{sid}/logs", params={"limit": 500}).json()
    assert any("fake server booting" in row["line"] for row in logs["lines"])

    restarted = client.post(f"/api/mcp/servers/{sid}/restart").json()
    assert restarted["status"] == "running"
    stopped = client.post(f"/api/mcp/servers/{sid}/stop").json()
    assert stopped["status"] == "stopped"
    assert client.delete(f"/api/mcp/servers/{sid}").json()["deleted"] is True


def test_failed_start_reports_error_state_not_500(client):
    created = _create(client, command="definitely-not-a-real-binary-showme", args=[])
    r = client.post(f"/api/mcp/servers/{created['id']}/start")
    assert r.status_code == 200
    assert r.json()["status"] == "error" and r.json()["last_error"]


def test_tool_route_rejects_bulk_all_before_listing(client):
    created = _create(client)
    r = client.post(f"/api/mcp/tools/{created['id']}/bulk", json={"enabled": True})
    assert r.status_code == 409


def test_route_payloads_report_keychain_storage_and_never_values(client):
    created = _create(client, env={"API_TOKEN": "route-secret-value"})
    assert created["secret_storage"] == "keychain"
    assert created["env_keys"] == ["API_TOKEN"]
    fetched = client.get(f"/api/mcp/servers/{created['id']}").json()
    assert fetched["env"] == {"API_TOKEN": "********"}
    assert "route-secret-value" not in client.get("/api/mcp/servers").text
    # Renaming without resending the value keeps the keychain entry usable.
    renamed = client.put(f"/api/mcp/servers/{created['id']}", json={"name": "renamed"}).json()
    assert renamed["name"] == "renamed" and renamed["env_keys"] == ["API_TOKEN"]
