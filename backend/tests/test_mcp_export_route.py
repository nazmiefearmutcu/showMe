"""/api/mcp/export routes: categories, client config snippets and the HTTP endpoint.

The app is built like the other route tests; showMe functions are replaced by
a fake, so no provider is contacted.
"""
from __future__ import annotations

import json
import sys

import pytest
from fastapi.testclient import TestClient

from showme.mcp import server as mcp_server
from showme.mcp.server import backend_root
from showme.server import build_app

TOKEN = "test-token"
LIVE = {
    "data_state": "live",
    "sources": ["yfinance"],
    "fetched_at": "2026-11-29T10:00:00+00:00",
    "warnings": [],
    "data": {"last": None},
}


@pytest.fixture
def home(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    monkeypatch.delenv("SHOWME_AUTH_TOKEN", raising=False)
    return tmp_path


@pytest.fixture
def client(home, monkeypatch):
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", TOKEN)
    import showme.bots.lifespan as lifespan

    lifespan._RUNNER = None

    async def fake_execute(code, params):
        return dict(LIVE, data={"code": code, "params": params})

    monkeypatch.setattr(mcp_server, "execute_showme_function", fake_execute)
    app = build_app(engine_root=None)
    return TestClient(app, headers={"X-ShowMe-Token": TOKEN})


def test_status_starts_empty_and_reports_stdio_support(client):
    body = client.get("/api/mcp/export").json()
    assert body["enabled_categories"] == []
    assert body["tool_count"] == 0
    assert body["stdio_supported"] is True
    assert body["http_url"].endswith("/api/mcp/export/http")
    ids = {c["id"] for c in body["categories"]}
    assert {"equities", "charts_tech"} <= ids
    assert "trade_execution" not in ids
    assert "trade_execution" in body["never_exported_categories"]


def test_put_enables_categories_and_rejects_unknown_ids(client):
    assert client.put("/api/mcp/export", json={"enabled_categories": ["trade_execution"]}).status_code == 422
    assert client.put("/api/mcp/export", json={"enabled_categories": ["nope"]}).status_code == 422

    body = client.put("/api/mcp/export", json={"enabled_categories": ["charts_tech"]}).json()
    assert body["enabled_categories"] == ["charts_tech"]
    assert "showme_quote" in body["tools"]
    assert body["tool_count"] == len(body["tools"]) > 0


def test_claude_desktop_and_cursor_config_run_the_stdio_server(client):
    for name in ("claude_desktop", "cursor"):
        body = client.get("/api/mcp/export/config", params={"client": name}).json()
        assert body["supported"] is True
        server = body["config"]["mcpServers"]["showme"]
        assert server["command"] == sys.executable
        assert server["args"] == ["-m", "showme.mcp.server"]
        assert server["env"]["PYTHONPATH"] == str(backend_root())
        assert json.loads(body["text"]) == body["config"]
        assert body["notes"]


def test_config_notes_when_no_category_is_enabled(client):
    body = client.get("/api/mcp/export/config").json()
    assert any("No categories" in n for n in body["notes"])
    client.put("/api/mcp/export", json={"enabled_categories": ["fx"]})
    assert not any("No categories" in n for n in client.get("/api/mcp/export/config").json()["notes"])


def test_packaged_build_gets_http_config_only(client, monkeypatch):
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    stdio = client.get("/api/mcp/export/config", params={"client": "cursor"}).json()
    assert stdio["supported"] is False and stdio["config"] is None
    http = client.get("/api/mcp/export/config", params={"client": "http"}).json()
    assert http["supported"] is True


def test_http_config_never_writes_the_real_token(client):
    body = client.get("/api/mcp/export/config", params={"client": "http"}).json()
    entry = body["config"]["mcpServers"]["showme"]
    assert entry["url"].endswith("/api/mcp/export/http")
    assert entry["headers"]["X-ShowMe-Token"] != TOKEN
    assert TOKEN not in body["text"]


def test_unknown_client_is_rejected(client):
    assert client.get("/api/mcp/export/config", params={"client": "vscode"}).status_code == 422


def test_http_endpoint_serves_tools_and_labelled_calls(client):
    client.put("/api/mcp/export", json={"enabled_categories": ["charts_tech"]})
    init = client.post("/api/mcp/export/http", json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
    assert init.status_code == 200 and init.json()["result"]["serverInfo"]["name"] == "showme"

    listed = client.post("/api/mcp/export/http", json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"}).json()
    assert any(t["name"] == "showme_quote" for t in listed["result"]["tools"])

    call = client.post("/api/mcp/export/http", json={
        "jsonrpc": "2.0", "id": 3, "method": "tools/call",
        "params": {"name": "showme_quote", "arguments": {"symbol": "AAPL"}},
    }).json()
    body = json.loads(call["result"]["content"][0]["text"])
    assert body["data_mode"] == "live"
    assert body["source"] == ["yfinance"]
    assert body["data"]["code"] == "QUOTE"


def test_http_notification_is_accepted_without_body(client):
    res = client.post("/api/mcp/export/http", json={"jsonrpc": "2.0", "method": "notifications/initialized"})
    assert res.status_code == 202
    assert res.content == b""


def test_http_parse_error_and_foreign_origin(client):
    bad = client.post("/api/mcp/export/http", content=b"{nope", headers={"content-type": "application/json"})
    assert bad.status_code == 400
    assert bad.json()["error"]["code"] == -32700

    foreign = client.post(
        "/api/mcp/export/http",
        json={"jsonrpc": "2.0", "id": 1, "method": "ping"},
        headers={"Origin": "https://evil.example"},
    )
    assert foreign.status_code == 403


def test_http_endpoint_requires_the_sidecar_token_when_set(home, monkeypatch):
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", TOKEN)
    import showme.bots.lifespan as lifespan

    lifespan._RUNNER = None
    anonymous = TestClient(build_app(engine_root=None))
    res = anonymous.post("/api/mcp/export/http", json={"jsonrpc": "2.0", "id": 1, "method": "ping"})
    assert res.status_code == 401


def test_excluding_one_function_hides_it_from_the_tool_list(client):
    client.put("/api/mcp/export", json={"enabled_categories": ["charts_tech"]})
    before = client.get("/api/mcp/export").json()
    assert "showme_quote" in before["tools"]

    body = client.put("/api/mcp/export", json={"disabled_functions": ["quote"]}).json()
    assert body["disabled_functions"] == ["QUOTE"]
    assert body["enabled_categories"] == ["charts_tech"]
    assert "showme_quote" not in body["tools"]
    assert body["tool_count"] == before["tool_count"] - 1


def test_excluding_a_non_exportable_code_is_rejected(client):
    assert client.put("/api/mcp/export", json={"disabled_functions": ["NOPE_XYZ"]}).status_code == 422
    assert client.put("/api/mcp/export", json={"disabled_functions": ["READ"]}).status_code == 422


def test_put_needs_categories_or_exclusions(client):
    assert client.put("/api/mcp/export", json={}).status_code == 422


def test_category_update_keeps_existing_exclusions(client):
    client.put("/api/mcp/export", json={"enabled_categories": ["charts_tech"], "disabled_functions": ["QUOTE"]})
    body = client.put("/api/mcp/export", json={"enabled_categories": ["charts_tech", "fx"]}).json()
    assert body["disabled_functions"] == ["QUOTE"]
    assert "showme_quote" not in body["tools"]


def test_status_lists_functions_of_enabled_categories_with_disabled_flag(client):
    client.put("/api/mcp/export", json={"enabled_categories": ["charts_tech"], "disabled_functions": ["QUOTE"]})
    body = client.get("/api/mcp/export").json()
    rows = {row["code"]: row for row in body["functions"]}
    assert rows["QUOTE"]["disabled"] is True
    assert rows["QUOTE"]["tool"] == "showme_quote"
    assert rows and all(row["category"] == "charts_tech" for row in rows.values())
    assert all(row["disabled"] is False for code, row in rows.items() if code != "QUOTE")


def test_combined_put_with_a_bad_code_saves_nothing(client):
    client.put("/api/mcp/export", json={"enabled_categories": ["charts_tech"]})
    response = client.put(
        "/api/mcp/export",
        json={"enabled_categories": ["charts_tech", "fx"], "disabled_functions": ["NOPE_XYZ"]},
    )
    assert response.status_code == 422
    body = client.get("/api/mcp/export").json()
    assert body["enabled_categories"] == ["charts_tech"]
    assert body["disabled_functions"] == []
