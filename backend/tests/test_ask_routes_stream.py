"""/api/ask/stream and /api/ask/sessions routes (network and engine mocked)."""
from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from showme.server import build_app
from showme.server_routes import ask as ask_routes


@pytest.fixture
def client(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", "test-token")
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    import showme.bots.lifespan as lifespan
    lifespan._RUNNER = None
    app = build_app(engine_root=None)
    return TestClient(app, headers={"X-ShowMe-Token": "test-token"})


def _parse_sse(text: str) -> list[tuple[str, dict]]:
    out = []
    for block in text.split("\n\n"):
        event = None
        data = None
        for line in block.split("\n"):
            if line.startswith("event: "):
                event = line[len("event: "):]
            elif line.startswith("data: "):
                data = json.loads(line[len("data: "):])
        if event and data is not None:
            out.append((event, data))
    return out


def test_session_crud_round_trip(client):
    created = client.post("/api/ask/sessions", json={"title": "Rates"})
    assert created.status_code == 201
    sid = created.json()["id"]
    assert client.get("/api/ask/sessions").json()["count"] == 1
    assert client.get(f"/api/ask/sessions/{sid}").json()["title"] == "Rates"
    renamed = client.patch(f"/api/ask/sessions/{sid}", json={"title": "Curve"})
    assert renamed.status_code == 200 and renamed.json()["title"] == "Curve"
    assert client.delete(f"/api/ask/sessions/{sid}").json() == {"deleted": True, "id": sid}
    assert client.get(f"/api/ask/sessions/{sid}").status_code == 404


def test_session_validation_and_not_found(client):
    assert client.post("/api/ask/sessions", json={"title": 5}).status_code == 400
    assert client.patch("/api/ask/sessions/nope", json={"title": "x"}).status_code == 404
    assert client.patch("/api/ask/sessions/nope", json={}).status_code == 400
    assert client.delete("/api/ask/sessions/nope").status_code == 404
    assert client.get("/api/ask/sessions/nope/export").status_code == 404


def test_export_markdown_and_json(client):
    sid = client.post("/api/ask/sessions", json={"title": "Export"}).json()["id"]
    md = client.get(f"/api/ask/sessions/{sid}/export")
    assert md.status_code == 200
    assert md.headers["content-type"].startswith("text/markdown")
    assert md.text.startswith("# Export")
    js = client.get(f"/api/ask/sessions/{sid}/export?format=json")
    assert js.json()["id"] == sid
    assert client.get(f"/api/ask/sessions/{sid}/export?format=pdf").status_code == 422


def test_stream_rejects_empty_query_and_bad_mode(client):
    assert client.post("/api/ask/stream", json={"query": "  "}).status_code == 400
    assert client.post("/api/ask/stream", json={"query": "x", "mode": "turbo"}).status_code == 400


def test_stream_unknown_session_is_404(client):
    r = client.post("/api/ask/stream", json={"query": "x", "session_id": "missing"})
    assert r.status_code == 404


def test_stream_without_engine_is_503(client):
    r = client.post("/api/ask/stream", json={"query": "price of AAPL"})
    assert r.status_code == 503


def test_stream_emits_sse_events_and_persists_turn(client, monkeypatch):
    phases = [SimpleNamespace(name="plan", elapsed_ms=2.0, output={"method": "deterministic"}),
              SimpleNamespace(name="search", elapsed_ms=5.0, output={"kind": "ok"})]
    response = SimpleNamespace(
        plan=SimpleNamespace(to_dict=lambda: {"intent": "lookup", "action": "a", "agents": [], "args": {}}),
        search={"kind": "ok", "code": "DES",
                "data": {"rows": [{"symbol": "AAPL", "close": 190.0}], "sources": ["fixture"]},
                "warnings": []},
        narrative="(no summarizer requested)",
        phases=phases,
        warnings=[],
        cost_usd=0.0,
    )

    async def fake_ask(req, deps, *, use_llm_planner=True):
        assert use_llm_planner is False  # lite default
        return response

    monkeypatch.setattr(ask_routes, "_engine_deps", lambda deps, safe_import: None)
    import showme.agents.orchestrator as orch
    monkeypatch.setattr(orch, "ask", fake_ask)

    sid = client.post("/api/ask/sessions", json={}).json()["id"]
    r = client.post("/api/ask/stream", json={"query": "price of AAPL", "session_id": sid, "mode": "lite"})
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/event-stream")
    events = _parse_sse(r.text)
    names = [e for e, _ in events]
    assert names[0] == "phase" and names[-1] == "done"
    assert "function" in names and "delta" in names
    done = events[-1][1]
    assert done["method"] == "deterministic"
    assert done["method_reason"] == "lite"
    assert done["session_id"] == sid
    saved = client.get(f"/api/ask/sessions/{sid}").json()
    assert saved["message_count"] == 2
    assert saved["title"] == "price of AAPL"


def test_existing_stateless_ask_route_still_registered(client):
    paths = {route.path for route in client.app.routes}
    assert "/api/ask" in paths
    assert "/api/ask/stream" in paths
    assert "/api/ask/sessions" in paths


def _advice_route_setup(monkeypatch, calls: list[str]):
    async def fake_ask(req, deps, *, use_llm_planner=True):
        calls.append(req.query)
        return SimpleNamespace(
            plan=SimpleNamespace(to_dict=lambda: {"intent": "scan", "action": "a", "agents": [], "args": {}}),
            search={"kind": "noop", "warnings": []},
            narrative="(no summarizer requested)",
            phases=[],
            warnings=[],
            cost_usd=0.0,
        )

    monkeypatch.setattr(ask_routes, "_engine_deps", lambda deps, safe_import: None)
    import showme.agents.orchestrator as orch
    monkeypatch.setattr(orch, "ask", fake_ask)


def test_stream_route_declines_advice_by_default(client, monkeypatch):
    calls: list[str] = []
    _advice_route_setup(monkeypatch, calls)
    r = client.post("/api/ask/stream", json={"query": "should I buy AAPL stock right now?", "mode": "lite"})
    events = _parse_sse(r.text)
    done = events[-1][1]
    assert calls == []
    assert done["method_reason"] == "compliance_advice"
    stages = [g for g in done["trace"]["guard"] if g.get("stage") == "compliance"]
    assert stages and stages[0]["preset"] == "on"


def test_stream_route_runs_advice_when_preset_is_off(client, monkeypatch):
    calls: list[str] = []
    _advice_route_setup(monkeypatch, calls)
    r = client.post(
        "/api/ask/stream",
        json={"query": "should I buy AAPL stock right now?", "mode": "lite", "compliance": False},
    )
    events = _parse_sse(r.text)
    done = events[-1][1]
    assert calls == ["should I buy AAPL stock right now?"]
    assert done["method_reason"] != "compliance_advice"
    stages = [g for g in done["trace"]["guard"] if g.get("stage") == "compliance"]
    assert stages and stages[0]["preset"] == "off"
