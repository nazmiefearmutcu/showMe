"""Agent studio: store validation, memory, schedules, test-run trace and routes.

All function execution is faked; no network is touched.
"""

from __future__ import annotations

import asyncio
import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.agents import studio, studio_run
from showme.engine.core.base_function import BaseFunction, FunctionRegistry


class _TradeProbe(BaseFunction):
    """Registered only for these tests: a trade-category function."""

    code = "TSTTRADE"
    name = "trade probe"
    category = "trade"
    description = "test-only trade function"


FunctionRegistry.register(_TradeProbe)


def _read_only_probe(code: str) -> type[BaseFunction]:
    """Test-only read-only function classes (registered under unique codes)."""
    cls = type(f"_Probe_{code}", (BaseFunction,), {
        "code": code,
        "name": f"probe {code}",
        "category": "equity",
        "description": "test-only read-only function",
    })
    return FunctionRegistry.register(cls)


for _code in ("TSTOK", "TSTBOOM", "TSTSLOW", "TSTFA"):
    _read_only_probe(_code)

_PROBE_CODES = ("TSTTRADE", "TSTOK", "TSTBOOM", "TSTSLOW", "TSTFA")
_PROBE_CLASSES = {code: FunctionRegistry._instances[code] for code in _PROBE_CODES}


@pytest.fixture(autouse=True, scope="module")
def _probe_functions_only_for_this_module():
    """Keep the test-only probes out of the global registry for later test
    modules (the truth and offline audits walk every registered function)."""
    FunctionRegistry._instances.update(_PROBE_CLASSES)
    yield
    for code in _PROBE_CODES:
        FunctionRegistry._instances.pop(code, None)


# Collected modules must not see the probes either: drop them at import time
# and let the module fixture add them back only while this module runs.
for _code in _PROBE_CODES:
    FunctionRegistry._instances.pop(_code, None)


@pytest.fixture()
def store(tmp_path, monkeypatch):
    import showme.agents.studio as mod

    fresh = studio.StudioStore(tmp_path / "agents" / "studio.json")
    monkeypatch.setattr(mod, "_store", fresh)
    return fresh


def test_des_is_registered_for_studio():
    import showme.engine.functions.equity.des  # noqa: F401

    assert FunctionRegistry.get("DES") is not None


def test_validate_agent_requires_name_and_known_read_only_functions(store):
    import showme.engine.functions.equity.des  # noqa: F401

    with pytest.raises(studio.StudioError, match="name is required"):
        store.save_agent({"name": "  ", "functions": []})
    with pytest.raises(studio.StudioError, match="unknown function code"):
        store.save_agent({"name": "a", "functions": ["NOPE1"]})
    with pytest.raises(studio.StudioError, match="not allowed for agents"):
        store.save_agent({"name": "a", "functions": [_TradeProbe.code]})
    with pytest.raises(studio.StudioError, match="model must be one of"):
        store.save_agent({"name": "a", "model": "gpt-9000"})


def test_agent_crud_roundtrip_and_name_collision(store):
    import showme.engine.functions.equity.des  # noqa: F401

    created = store.save_agent(
        {"name": "Value scout", "instructions": "look at DES", "functions": ["des", "DES"]}
    )
    assert created["functions"] == ["DES"]  # normalised and de-duplicated
    assert created["id"]

    with pytest.raises(studio.StudioError, match="already exists"):
        store.save_agent({"name": "value SCOUT"})

    updated = store.save_agent(
        {"name": "Value scout", "instructions": "changed", "functions": ["DES"]},
        agent_id=created["id"],
    )
    assert updated["instructions"] == "changed"
    assert updated["created_at"] == created["created_at"]

    store.delete_agent(created["id"])
    assert store.list_agents() == []
    with pytest.raises(studio.NotFound):
        store.get_agent(created["id"])


def test_export_then_import_renames_clashing_names(store):
    import showme.engine.functions.equity.des  # noqa: F401

    original = store.save_agent({"name": "Scout", "functions": ["DES"], "instructions": "x"})
    exported = store.export_agent(original["id"])
    assert exported["format"] == "showme-agent"
    assert exported["name"] == "Scout"

    imported = store.import_agents([exported, exported])
    assert [row["name"] for row in imported] == ["Scout (2)", "Scout (3)"]
    with pytest.raises(studio.StudioError, match="nothing to import"):
        store.import_agents([])


def test_memory_add_toggle_delete_and_clear(store):
    entry = store.add_memory({"type": "preference", "text": "prefers EU banks"})
    assert entry["enabled"] is True
    store.set_memory_enabled(entry["id"], False)
    assert store.list_memory()[0]["enabled"] is False
    with pytest.raises(studio.StudioError, match="memory type"):
        store.add_memory({"type": "rumour", "text": "x"})
    with pytest.raises(studio.StudioError, match="text is required"):
        store.add_memory({"type": "note", "text": "   "})
    store.delete_memory(entry["id"])
    with pytest.raises(studio.NotFound):
        store.delete_memory(entry["id"])
    store.add_memory({"type": "note", "text": "a"})
    store.add_memory({"type": "note", "text": "b"})
    assert store.clear_memory() == 2
    assert store.list_memory() == []


def test_schedule_validation_counters_and_history(store):
    import showme.engine.functions.equity.des  # noqa: F401

    agent = store.save_agent({"name": "Daily", "functions": ["DES"]})
    with pytest.raises(studio.StudioError, match="between"):
        store.save_schedule({"agent_id": agent["id"], "interval_minutes": 1})
    with pytest.raises(studio.NotFound):
        store.save_schedule({"agent_id": "missing", "interval_minutes": 60})

    sched = store.save_schedule({"agent_id": agent["id"], "interval_minutes": 30, "query": "q"})
    assert sched["run_count"] == 0 and sched["last_run_at"] is None

    store.record_run({"schedule_id": sched["id"], "status": "ok", "answered": 1, "failed": 0})
    store.record_run({"schedule_id": sched["id"], "status": "error", "answered": 0, "failed": 1})
    row = store.list_schedules()[0]
    assert row["run_count"] == 2
    assert row["last_run_at"] is not None
    assert [r["status"] for r in store.list_runs(schedule_id=sched["id"])] == ["error", "ok"]

    store.delete_schedule(sched["id"])
    assert store.list_runs() == []


def test_corrupt_store_file_is_treated_as_empty(tmp_path):
    path = tmp_path / "studio.json"
    path.write_text("{not json", encoding="utf-8")
    store = studio.StudioStore(path)
    assert store.list_agents() == []
    assert store.list_memory() == []


def test_outcome_classification_never_invents_values():
    assert studio_run.summarise_outcome({"data": [1, 2]})["status"] == "ok"
    assert studio_run.summarise_outcome({"data": [1, 2]})["rows"] == 2
    unavailable = studio_run.summarise_outcome({"metadata": {"data_mode": "provider_unavailable"}})
    assert unavailable["status"] == "unavailable"
    assert studio_run.summarise_outcome({"error": "boom"})["status"] == "error"
    assert studio_run.summarise_outcome(None)["status"] == "unavailable"


def _agent(functions):
    return {"id": "a1", "name": "A", "functions": functions}


def test_run_agent_reports_every_outcome_and_injects_only_enabled_memory():
    async def executor(code, params):
        if code == "TSTBOOM":
            raise RuntimeError("upstream exploded")
        if code == "TSTSLOW":
            await asyncio.sleep(5)
        return {"data": [{"x": 1}], "metadata": {"data_mode": "live"}}

    memory = [
        {"id": "m1", "type": "fact", "text": "on", "enabled": True},
        {"id": "m2", "type": "fact", "text": "off", "enabled": False},
    ]
    result = asyncio.run(
        studio_run.run_agent(
            _agent(["TSTOK", "TSTBOOM", "TSTSLOW"]),
            query="q",
            symbol="aapl",
            memory=memory,
            executor=executor,
            per_function_timeout=0.05,
        )
    )
    statuses = {row["code"]: row["status"] for row in result["trace"]}
    assert statuses == {"TSTOK": "ok", "TSTBOOM": "error", "TSTSLOW": "error"}
    assert result["answered"] == 1
    assert result["failed"] == 2
    assert [m["id"] for m in result["injected_memory"]] == ["m1"]
    assert "No language model was called" in result["narrative"]


def test_run_agent_marks_functions_skipped_when_budget_is_gone():
    async def executor(code, params):
        return {"data": []}

    result = asyncio.run(
        studio_run.run_agent(
            _agent(["TSTOK", "TSTFA"]),
            query="",
            symbol=None,
            memory=[],
            executor=executor,
            budget=0.0,
        )
    )
    assert [row["status"] for row in result["trace"]] == ["skipped", "skipped"]


def test_run_agent_with_no_functions_says_nothing_ran():
    result = asyncio.run(
        studio_run.run_agent(_agent([]), query="", symbol=None, memory=[], executor=None)
    )
    assert result["trace"] == []
    assert "nothing was run" in result["narrative"]


@pytest.fixture()
def client(store):
    from showme.server_routes import agent_studio

    app = FastAPI()
    agent_studio.register(app, None)  # the studio routes do not use deps
    return TestClient(app)


def test_routes_are_registered_and_crud_works(client):
    import showme.engine.functions.equity.des  # noqa: F401

    created = client.post("/api/agents/studio/agents", json={"name": "Scout", "functions": ["DES"]})
    assert created.status_code == 200, created.text
    agent_id = created.json()["agent"]["id"]

    assert client.get("/api/agents/studio/agents").json()["agents"][0]["name"] == "Scout"
    bad = client.post("/api/agents/studio/agents", json={"name": "Scout"})
    assert bad.status_code == 400 and "already exists" in bad.json()["detail"]

    exported = client.get(f"/api/agents/studio/agents/{agent_id}/export").json()
    assert exported["functions"] == ["DES"]
    assert client.delete(f"/api/agents/studio/agents/{agent_id}").status_code == 200
    assert client.delete(f"/api/agents/studio/agents/{agent_id}").status_code == 404


def test_test_route_runs_functions_through_the_runtime_executor(client, monkeypatch):
    import showme.engine.functions.equity.des  # noqa: F401
    from showme.server_routes import _agent_runtime

    calls = []

    async def fake_execute(code, params):
        calls.append((code, params))
        return {"data": [{"ok": True}], "metadata": {"data_mode": "live"}}

    monkeypatch.setattr(_agent_runtime, "_execute_showme_function", fake_execute)
    agent_id = client.post(
        "/api/agents/studio/agents", json={"name": "Runner", "functions": ["DES"]}
    ).json()["agent"]["id"]
    client.post("/api/agents/studio/memory", json={"type": "note", "text": "ctx"})

    resp = client.post(f"/api/agents/studio/agents/{agent_id}/test", json={"symbol": "msft"})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert calls == [("DES", {"symbol": "MSFT"})]
    assert body["trace"][0]["status"] == "ok"
    assert len(body["injected_memory"]) == 1


def test_memory_and_schedule_routes(client):
    import showme.engine.functions.equity.des  # noqa: F401

    entry = client.post("/api/agents/studio/memory", json={"type": "fact", "text": "x"}).json()["entry"]
    assert client.patch(f"/api/agents/studio/memory/{entry['id']}", json={"enabled": False}).json()["entry"]["enabled"] is False
    assert client.post("/api/agents/studio/memory/clear").json()["cleared"] == 1

    agent_id = client.post("/api/agents/studio/agents", json={"name": "S", "functions": []}).json()["agent"]["id"]
    sched = client.post(
        "/api/agents/studio/schedules", json={"agent_id": agent_id, "interval_minutes": 15}
    ).json()["schedule"]
    run = client.post(
        f"/api/agents/studio/schedules/{sched['id']}/runs",
        json={"status": "ok", "answered": 0, "failed": 0, "summary": "nothing"},
    )
    assert run.status_code == 200
    runs = client.get(f"/api/agents/studio/schedules/{sched['id']}/runs").json()["runs"]
    assert len(runs) == 1
    assert client.post("/api/agents/studio/schedules", json={"agent_id": "nope", "interval_minutes": 15}).status_code == 404


def test_store_file_is_valid_json_after_writes(store):
    # Memory is kept in the conversation store's memory table, not in studio.json.
    store.add_memory({"type": "note", "text": "persist me"})
    if store._path.exists():
        raw = json.loads(store._path.read_text(encoding="utf-8"))
        assert raw.get("memory", []) == []
    assert store.list_memory()[0]["text"] == "persist me"


def test_function_result_envelopes_are_classified_by_their_labels():
    from showme.engine.core.base_function import FunctionResult

    failed = FunctionResult(
        code="DES",
        instrument=None,
        data=[],
        metadata={"fallback": True, "provider_errors": ["upstream 503"]},
        sources=["no_live_source"],
    )
    outcome = studio_run.summarise_outcome(failed)
    assert outcome["status"] == "unavailable"
    assert outcome["reason"] == "upstream 503"

    synthetic = {"data": [{"px": 1}], "data_state": "synthetic", "metadata": {}}
    outcome = studio_run.summarise_outcome(synthetic)
    assert outcome["status"] == "ok"
    assert outcome["data_mode"] == "synthetic"
    assert "not live" in outcome["reason"]

    live = {"data": [{"px": 1}], "data_state": "live", "metadata": {}}
    assert studio_run.summarise_outcome(live) == {
        "status": "ok", "data_mode": "live", "rows": 1, "reason": "",
    }


def test_import_is_all_or_nothing(store):
    import showme.engine.functions.equity.des  # noqa: F401

    good = {"name": "Fine", "functions": ["DES"]}
    bad = {"name": "Broken", "functions": ["NOT_A_REAL_CODE"]}
    with pytest.raises(studio.StudioError):
        store.import_agents([good, bad])
    assert store.list_agents() == []


def test_test_route_labels_failed_function_results(client, monkeypatch):
    import showme.engine.functions.equity.des  # noqa: F401
    from showme.engine.core.base_function import FunctionResult
    from showme.server_routes import _agent_runtime

    async def fake_execute(code, params):
        return FunctionResult(
            code=code,
            instrument=None,
            data=[],
            metadata={"fallback": True, "provider_errors": ["timeout upstream"]},
            sources=["no_live_source"],
        )

    monkeypatch.setattr(_agent_runtime, "_execute_showme_function", fake_execute)
    agent_id = client.post(
        "/api/agents/studio/agents", json={"name": "Failer", "functions": ["DES"]}
    ).json()["agent"]["id"]
    body = client.post(f"/api/agents/studio/agents/{agent_id}/test", json={}).json()
    assert body["trace"][0]["status"] == "unavailable"
    assert body["trace"][0]["reason"] == "timeout upstream"
    assert body["answered"] == 0


def test_memory_search_ranks_by_word_overlap_and_reports_scores(store):
    store.add_memory({"type": "preference", "text": "prefers EU banks for dividends"})
    store.add_memory({"type": "fact", "text": "holds NVDA in the growth sleeve"})
    store.add_memory({"type": "note", "text": "check dividend calendar monthly"})

    ranked = store.search_memory("dividend banks")
    assert [row["text"] for row in ranked][0] == "prefers EU banks for dividends"
    assert ranked[0]["score"] == 2
    assert ranked[1]["score"] == 1
    assert ranked[-1]["score"] == 0
    # No query keeps stored order and scores every row zero.
    plain = store.search_memory("")
    assert [row["text"] for row in plain][0] == "prefers EU banks for dividends"
    assert all(row["score"] == 0 for row in plain)


def test_injected_memory_is_enabled_only_and_capped_by_relevance(store):
    for index in range(studio.MAX_MEMORY_INJECTED + 3):
        store.add_memory({"type": "note", "text": f"gold price watch {index}"})
    disabled = store.add_memory({"type": "fact", "text": "gold reserve target"})
    store.set_memory_enabled(disabled["id"], False)

    injected = store.injected_memory("gold price")
    assert len(injected) == studio.MAX_MEMORY_INJECTED
    assert all(row["id"] != disabled["id"] for row in injected)
    assert all("score" in row for row in injected)


def test_memory_search_route_filters_by_query_with_scores(client):
    client.post("/api/agents/studio/memory", json={"type": "preference", "text": "likes utilities"})
    client.post("/api/agents/studio/memory", json={"type": "note", "text": "rebalance in March"})
    body = client.get("/api/agents/studio/memory", params={"q": "utilities"}).json()
    assert body["query"] == "utilities"
    assert body["entries"][0]["text"] == "likes utilities"
    assert body["entries"][0]["score"] == 1
    assert client.get("/api/agents/studio/memory").json()["query"] is None


# -- memory editing and source (ai-agent-memory-store) ----------------------


def test_memory_entry_stores_source_and_defaults_to_manual(store):
    typed = store.add_memory({"type": "fact", "text": "holds NVDA"})
    saved = store.add_memory({"type": "note", "text": "from an answer", "source": "ask"})
    assert typed["source"] == "manual"
    assert saved["source"] == "ask"
    assert typed["updated_at"] == typed["created_at"]
    with pytest.raises(studio.StudioError, match="memory source"):
        store.add_memory({"type": "note", "text": "x", "source": "web"})


def test_legacy_rows_without_source_read_as_manual(tmp_path):
    # Rows from the JSON-only build (no source field) migrate into the memory table as manual entries.
    path = tmp_path / "agents" / "studio.json"
    path.parent.mkdir(parents=True)
    legacy = {
        "agents": {},
        "memory": [
            {
                "id": "abc123",
                "type": "note",
                "text": "old",
                "enabled": True,
                "created_at": "2026-01-01T00:00:00+00:00",
                "updated_at": "2026-01-01T00:00:00+00:00",
            }
        ],
    }
    path.write_text(json.dumps(legacy), encoding="utf-8")
    migrated = studio.StudioStore(path)
    assert migrated.list_memory()[0]["source"] == "manual"
    assert migrated.list_memory()[0]["text"] == "old"
    assert json.loads(path.read_text(encoding="utf-8"))["memory"] == []


def test_update_memory_rewrites_type_and_text_in_place(store):
    entry = store.add_memory({"type": "note", "text": "likes banks", "source": "agent_run"})
    updated = store.update_memory(entry["id"], {"type": "fact", "text": "likes EU banks"})
    assert updated["type"] == "fact"
    assert updated["text"] == "likes EU banks"
    assert updated["id"] == entry["id"]
    assert updated["created_at"] == entry["created_at"]
    assert updated["source"] == "agent_run"
    listed = store.list_memory()
    assert len(listed) == 1 and listed[0]["text"] == "likes EU banks"


def test_update_memory_partial_and_validated(store):
    entry = store.add_memory({"type": "note", "text": "keep me"})
    assert store.update_memory(entry["id"], {"type": "preference"})["text"] == "keep me"
    with pytest.raises(studio.StudioError, match="memory type"):
        store.update_memory(entry["id"], {"type": "rumour"})
    with pytest.raises(studio.StudioError, match="memory text is required"):
        store.update_memory(entry["id"], {"text": "   "})
    with pytest.raises(studio.StudioError, match="nothing to change"):
        store.update_memory(entry["id"], {})
    with pytest.raises(studio.StudioError, match="at most"):
        store.update_memory(entry["id"], {"text": "x" * (studio.MAX_MEMORY_TEXT_CHARS + 1)})
    with pytest.raises(studio.NotFound):
        store.update_memory("0" * 32, {"text": "ghost"})
    with pytest.raises(studio.StudioError, match="invalid id"):
        store.update_memory("../etc", {"text": "x"})


def test_memory_patch_route_edits_text_and_still_toggles(client):
    entry = client.post("/api/agents/studio/memory", json={"type": "note", "text": "first"}).json()["entry"]
    edited = client.patch(
        f"/api/agents/studio/memory/{entry['id']}", json={"type": "fact", "text": "second"}
    ).json()["entry"]
    assert edited["text"] == "second" and edited["type"] == "fact" and edited["enabled"] is True
    toggled = client.patch(f"/api/agents/studio/memory/{entry['id']}", json={"enabled": False}).json()["entry"]
    assert toggled["enabled"] is False and toggled["text"] == "second"
    bad = client.patch(f"/api/agents/studio/memory/{entry['id']}", json={"type": "rumour"})
    assert bad.status_code == 400
    missing = client.patch("/api/agents/studio/memory/" + "0" * 32, json={"text": "x"})
    assert missing.status_code == 404
