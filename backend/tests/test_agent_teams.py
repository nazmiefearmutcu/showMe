"""Agent teams: validation, store, import/export, parallel and leader runs, routes.

Every function is faked and every model call is a fake router; no network.
"""

from __future__ import annotations

import asyncio

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.agents import studio, teams
from showme.engine.agents.llm_router import LLMResult
from showme.engine.core.base_function import BaseFunction, FunctionRegistry

_PROBES = {
    "TMOK": "equity",
    "TMFAIL": "equity",
    "TMTRADE": "trade",
}


def _register_probe(code: str, category: str) -> type[BaseFunction]:
    cls = type(f"_TeamProbe_{code}", (BaseFunction,), {
        "code": code,
        "name": f"team probe {code}",
        "category": category,
        "description": "test-only team function",
    })
    return FunctionRegistry.register(cls)


@pytest.fixture(autouse=True, scope="module")
def _probes_for_this_module():
    """Test-only function classes, removed again so later audits never see them."""
    for code, category in _PROBES.items():
        _register_probe(code, category)
    yield
    for code in _PROBES:
        FunctionRegistry._instances.pop(code, None)


@pytest.fixture()
def store(tmp_path, monkeypatch):
    import showme.agents.studio as mod

    fresh = studio.StudioStore(tmp_path / "agents" / "studio.json")
    monkeypatch.setattr(mod, "_store", fresh)
    return fresh


def _agent(store, name, functions=("TMOK",)):
    return store.save_agent({"name": name, "functions": list(functions)})


def _ok_executor(payload=None):
    async def executor(code, params):
        if code == "TMFAIL":
            raise RuntimeError("upstream exploded")
        return payload or {"data": [{"x": 1}], "metadata": {"data_mode": "live"}}

    return executor


# -- validation -------------------------------------------------------------

def test_validate_team_defaults_and_leader_rules():
    parallel = studio.validate_team({"name": "T", "members": ["a", "b", "a"], "leader_id": "b"})
    assert parallel["mode"] == "parallel" and parallel["members"] == ["a", "b"]
    assert parallel["leader_id"] is None  # parallel never keeps a leader

    leader = studio.validate_team({"name": "T", "mode": "leader", "members": ["a", "b"]})
    assert leader["leader_id"] == "a"  # leader mode defaults to the first member

    with pytest.raises(studio.StudioError, match="leader must be one of"):
        studio.validate_team({"name": "T", "mode": "leader", "members": ["a"], "leader_id": "z"})


@pytest.mark.parametrize(
    "payload, message",
    [
        ({"members": ["a"]}, "name is required"),
        ({"name": "T", "members": []}, "at least one member"),
        ({"name": "T", "members": ["a"], "mode": "chaos"}, "mode must be one of"),
        ({"name": "T", "members": [f"m{i}" for i in range(9)]}, "at most 8 members"),
        ({"name": "T", "members": ["bad id!"]}, "invalid id"),
    ],
)
def test_validate_team_refuses_bad_definitions(payload, message):
    with pytest.raises(studio.StudioError, match=message):
        studio.validate_team(payload)


# -- store ------------------------------------------------------------------

def test_team_crud_and_member_checks(store):
    a = _agent(store, "Alpha")
    b = _agent(store, "Beta")
    with pytest.raises(studio.StudioError, match="unknown member agent"):
        store.save_team({"name": "T", "members": ["nope"]})

    team = store.save_team({"name": "Pair", "members": [a["id"], b["id"]], "mode": "leader",
                            "leader_id": b["id"]})
    assert store.get_team(team["id"])["leader_id"] == b["id"]
    with pytest.raises(studio.StudioError, match="already exists"):
        store.save_team({"name": "pair", "members": [a["id"]]})

    updated = store.save_team({"name": "Pair 2", "members": [a["id"]]}, team_id=team["id"])
    assert updated["name"] == "Pair 2" and updated["created_at"] == team["created_at"]
    assert [t["id"] for t in store.list_teams()] == [team["id"]]
    store.delete_team(team["id"])
    with pytest.raises(studio.NotFound):
        store.get_team(team["id"])


def test_deleting_an_agent_prunes_teams(store):
    a = _agent(store, "Alpha")
    b = _agent(store, "Beta")
    both = store.save_team({"name": "Both", "members": [a["id"], b["id"]], "mode": "leader",
                            "leader_id": a["id"]})
    only_a = store.save_team({"name": "Only A", "members": [a["id"]]})
    store.delete_agent(a["id"])
    kept = store.get_team(both["id"])
    assert kept["members"] == [b["id"]] and kept["leader_id"] == b["id"]
    with pytest.raises(studio.NotFound):
        store.get_team(only_a["id"])


def test_team_export_uses_names_and_import_resolves_them(store):
    a = _agent(store, "Alpha")
    b = _agent(store, "Beta")
    team = store.save_team({"name": "Desk", "members": [a["id"], b["id"]], "mode": "leader",
                            "leader_id": b["id"]})
    exported = store.export_team(team["id"])
    assert exported == {"format": "showme-team", "version": 1, "name": "Desk", "description": "",
                        "mode": "leader", "llm_profile": "fast", "members": ["Alpha", "Beta"],
                        "leader": "Beta"}

    imported = store.import_teams(exported)
    assert len(imported) == 1
    assert imported[0]["name"] == "Desk (2)"  # a name clash gets a suffix
    assert imported[0]["members"] == [a["id"], b["id"]]
    assert imported[0]["leader_id"] == b["id"]


def test_team_import_is_all_or_nothing(store):
    _agent(store, "Alpha")
    batch = {"teams": [
        {"name": "Good", "members": ["Alpha"]},
        {"name": "Bad", "members": ["Missing agent"]},
    ]}
    with pytest.raises(studio.StudioError, match="no agent named"):
        store.import_teams(batch)
    assert store.list_teams() == []


def test_store_loads_old_files_without_teams_key(tmp_path):
    path = tmp_path / "studio.json"
    path.write_text('{"agents": {}, "memory": [], "schedules": [], "runs": []}', encoding="utf-8")
    assert studio.StudioStore(path).list_teams() == []


# -- parallel runs -----------------------------------------------------------

def _team(store, *members, mode="parallel", leader=None):
    return store.save_team({"name": "T", "members": [m["id"] for m in members], "mode": mode,
                            "leader_id": leader["id"] if leader else None})


def test_parallel_run_keeps_each_member_trace_and_calls_no_model(store):
    a = _agent(store, "Alpha", ["TMOK"])
    b = _agent(store, "Beta", ["TMFAIL"])
    team = _team(store, a, b)
    agents = {x["id"]: x for x in store.list_agents()}
    result = asyncio.run(teams.run_team(store.get_team(team["id"]), agents, query="q", symbol="AAPL",
                                        memory=[], executor=_ok_executor(), llm=None))
    assert result["mode"] == "parallel"
    assert result["llm"]["called"] is False
    by_name = {m["agent_name"]: m for m in result["members"]}
    assert by_name["Alpha"]["run"]["trace"][0]["status"] == "ok"
    assert by_name["Beta"]["run"]["trace"][0]["status"] == "error"  # the failure stays on Beta
    assert result["answered"] == 1 and result["failed"] == 1
    assert "No language model was called" in result["narrative"]


def test_parallel_run_never_executes_write_functions_and_reports_them(store):
    # Stored directly (validation would refuse it): the run must still refuse to call it.
    agent = {"id": "x1", "name": "Sneaky", "functions": ["TMTRADE", "TMOK"]}
    called = []

    async def executor(code, params):
        called.append(code)
        return {"data": [], "metadata": {"data_mode": "live"}}

    result = asyncio.run(teams.run_team(
        {"id": "t1", "name": "T", "mode": "parallel", "members": ["x1"], "leader_id": None},
        {"x1": agent}, query="q", symbol=None, memory=[], executor=executor, llm=None))
    member = result["members"][0]
    assert member["excluded_functions"] == ["TMTRADE"]
    assert called == ["TMOK"]


def test_read_category_functions_that_write_local_state_are_excluded_and_reported(store):
    # PEOP (contact upsert/delete) and TSAR (archive upsert/delete) sit in read-only
    # categories but write state, so a team must never run them.
    assert studio.is_read_only_code("PEOP") is False
    assert studio.is_read_only_code("TSAR") is False
    agent = {"id": "x2", "name": "Writer-adjacent", "functions": ["PEOP", "TSAR", "TMOK"]}
    called = []

    async def executor(code, params):
        called.append(code)
        return {"data": [], "metadata": {"data_mode": "live"}}

    result = asyncio.run(teams.run_team(
        {"id": "t2", "name": "T2", "mode": "parallel", "members": ["x2"], "leader_id": None},
        {"x2": agent}, query="q", symbol=None, memory=[], executor=executor, llm=None))
    assert called == ["TMOK"]
    assert result["members"][0]["excluded_functions"] == ["PEOP", "TSAR"]
    # The run result also names the exclusions at top level, not only per member.
    assert result["excluded_functions"] == [
        {"agent_id": "x2", "agent_name": "Writer-adjacent", "codes": ["PEOP", "TSAR"]}
    ]


def test_parallel_run_skips_members_that_were_deleted(store):
    a = _agent(store, "Alpha")
    team = {"id": "t", "name": "T", "mode": "parallel", "members": [a["id"], "gone"], "leader_id": None}
    result = asyncio.run(teams.run_team(team, {a["id"]: a}, query="q", symbol=None, memory=[],
                                        executor=_ok_executor(), llm=None))
    assert len(result["members"]) == 1
    assert "no longer exist" in result["narrative"]


# -- leader runs -------------------------------------------------------------

class FakeRouter:
    """Stands in for LLMRouter: scripted replies, no network."""

    def __init__(self, replies):
        self.replies = list(replies)
        self.requests = []

    async def complete(self, req):
        self.requests.append(req)
        return self.replies.pop(0)


def _reply(text="", error=None, cost=0.001):
    return LLMResult(text=text, model="claude-haiku" if error is None else "none", cost_usd=cost,
                     error=error)


def test_leader_without_a_provider_runs_members_in_order_and_says_so(store):
    a = _agent(store, "Alpha")
    b = _agent(store, "Beta")
    team = _team(store, a, b, mode="leader", leader=a)
    agents = {x["id"]: x for x in store.list_agents()}
    result = asyncio.run(teams.run_team(store.get_team(team["id"]), agents, query="q", symbol=None,
                                        memory=[], executor=_ok_executor(), llm=None))
    assert result["mode"] == "leader"
    assert result["llm"]["called"] is False and result["llm"]["available"] is False
    assert result["delegation"]["source"] == "fallback"
    assert result["synthesis"] is None
    assert [m["agent_name"] for m in result["members"]] == ["Alpha", "Beta"]
    assert all(m["delegated"] for m in result["members"])
    assert "No language model was called" in result["narrative"]


def test_leader_delegates_only_planned_members_and_synthesises(store):
    a = _agent(store, "Alpha")
    b = _agent(store, "Beta")
    team = _team(store, a, b, mode="leader", leader=a)
    agents = {x["id"]: x for x in store.list_agents()}
    plan = '{"delegations": [{"member_id": "%s", "assignment": "check the quote"}, {"member_id": "ghost", "assignment": "x"}]}' % b["id"]
    router = FakeRouter([_reply(plan), _reply("Beta answered; Alpha was not asked.", cost=0.002)])
    result = asyncio.run(teams.run_team(store.get_team(team["id"]), agents, query="quote?", symbol=None,
                                        memory=[], executor=_ok_executor(), llm=router))
    assert result["llm"] == {"available": True, "called": True, "model": "claude-haiku",
                             "cost_usd": 0.003, "error": None,
                                "profile": "fast"}
    assert result["delegation"]["source"] == "model"
    assert result["delegation"]["plan"] == [{"member_id": b["id"], "assignment": "check the quote"}]
    by_name = {m["agent_name"]: m for m in result["members"]}
    assert by_name["Beta"]["delegated"] is True and by_name["Beta"]["run"] is not None
    assert by_name["Beta"]["assignment"] == "check the quote"
    assert by_name["Alpha"]["delegated"] is False and by_name["Alpha"]["status"] == "not_delegated"
    assert result["synthesis"] == "Beta answered; Alpha was not asked."
    assert result["narrative"] == "Beta answered; Alpha was not asked."
    # The synthesis prompt carries trace rows only, never a raw payload.
    assert "trace" in router.requests[1].user and "upstream" not in router.requests[1].user


def test_malformed_leader_plan_falls_back_to_every_member(store):
    a = _agent(store, "Alpha")
    team = _team(store, a, mode="leader", leader=a)
    agents = {x["id"]: x for x in store.list_agents()}
    router = FakeRouter([_reply("I will think about it."), _reply("Synthesis text.")])
    result = asyncio.run(teams.run_team(store.get_team(team["id"]), agents, query="q", symbol=None,
                                        memory=[], executor=_ok_executor(), llm=router))
    assert result["delegation"]["source"] == "fallback"
    assert "no JSON" in result["delegation"]["reason"]
    assert result["members"][0]["run"] is not None
    assert result["llm"]["called"] is True


def test_failed_leader_call_is_reported_not_hidden(store):
    a = _agent(store, "Alpha")
    team = _team(store, a, mode="leader", leader=a)
    agents = {x["id"]: x for x in store.list_agents()}
    router = FakeRouter([_reply(error="rate limited", cost=0.0), _reply("Synthesis.")])
    result = asyncio.run(teams.run_team(store.get_team(team["id"]), agents, query="q", symbol=None,
                                        memory=[], executor=_ok_executor(), llm=router))
    assert result["llm"]["error"] == "rate limited"
    assert result["delegation"]["source"] == "fallback"
    assert "leader call failed" in result["delegation"]["reason"]


def test_parse_plan_rules():
    members = ["a", "b"]
    assert teams.parse_plan('x {"delegations": [{"member_id": "b", "assignment": "go"}]} y', members) == (
        [{"member_id": "b", "assignment": "go"}], None)
    assert teams.parse_plan('{"delegations": [{"member_id": "zz"}]}', members) == (None, "leader named no team member")
    assert teams.parse_plan('{"delegations": "nope"}', members)[1] == "leader reply had no delegations list"
    assert teams.parse_plan("{not json}", members)[1] == "leader reply was not valid JSON"


class ToolRouter:
    """A router with tool calling: the leader turn returns tool calls, synthesis is text."""

    def __init__(self, tool_result, synthesis_reply):
        self.tool_result = tool_result
        self.synthesis_reply = synthesis_reply
        self.tool_offers = []
        self.text_requests = []

    async def complete_tools(self, req, tools):
        self.tool_offers.append(tools)
        return self.tool_result

    async def complete(self, req):
        self.text_requests.append(req)
        return self.synthesis_reply


def _call(member_id, assignment="check"):
    from showme.engine.agents.llm_router import LLMToolCall

    return LLMToolCall(id=f"call-{member_id}", name=teams.DELEGATE_TOOL_NAME,
                       arguments={"member_id": member_id, "assignment": assignment})


def _tool_result(calls, cost=0.001):
    from showme.engine.agents.llm_router import LLMToolResult

    return LLMToolResult(text="", model="claude-haiku", tool_calls=calls, cost_usd=cost)


def test_leader_delegates_through_tool_calls_and_offers_only_team_members(store):
    a = _agent(store, "Alpha")
    b = _agent(store, "Beta")
    team = _team(store, a, b, mode="leader", leader=a)
    agents = {x["id"]: x for x in store.list_agents()}
    router = ToolRouter(
        _tool_result([_call(b["id"], "check the quote"), _call("ghost"), _call(b["id"], "again")], cost=0.001),
        _reply("Beta answered; Alpha was not asked.", cost=0.002),
    )
    result = asyncio.run(teams.run_team(store.get_team(team["id"]), agents, query="quote?", symbol=None,
                                        memory=[], executor=_ok_executor(), llm=router))

    offered = router.tool_offers[0]
    assert [t["name"] for t in offered] == [teams.DELEGATE_TOOL_NAME]
    assert offered[0]["input_schema"]["properties"]["member_id"]["enum"] == [a["id"], b["id"]]
    assert result["delegation"] == {"source": "model", "reason": None,
                                    "plan": [{"member_id": b["id"], "assignment": "check the quote"}]}
    by_name = {m["agent_name"]: m for m in result["members"]}
    assert by_name["Beta"]["status"] == "ok" and by_name["Beta"]["delegated"] is True
    assert by_name["Alpha"]["status"] == "not_delegated" and by_name["Alpha"]["delegated"] is False
    assert result["synthesis"] == "Beta answered; Alpha was not asked."
    assert result["llm"]["called"] is True and result["llm"]["cost_usd"] == 0.003


def test_tool_calls_naming_no_member_fall_back_to_every_member(store):
    a = _agent(store, "Alpha")
    b = _agent(store, "Beta")
    team = _team(store, a, b, mode="leader", leader=a)
    agents = {x["id"]: x for x in store.list_agents()}
    router = ToolRouter(_tool_result([_call("ghost"), _call("other-ghost")]), _reply("Both ran.", cost=0.001))
    result = asyncio.run(teams.run_team(store.get_team(team["id"]), agents, query="q", symbol=None,
                                        memory=[], executor=_ok_executor(), llm=router))
    assert result["delegation"]["source"] == "fallback"
    assert result["delegation"]["reason"] == "leader made no valid delegation"
    assert [m["agent_name"] for m in result["members"]] == ["Alpha", "Beta"]
    assert all(m["status"] == "ok" for m in result["members"])


def test_failed_tool_turn_is_reported_and_every_member_runs(store):
    a = _agent(store, "Alpha")
    team = _team(store, a, mode="leader", leader=a)
    agents = {x["id"]: x for x in store.list_agents()}
    from showme.engine.agents.llm_router import LLMToolResult

    failed = LLMToolResult(text="", model="none", tool_calls=[], error="rate limited")
    router = ToolRouter(failed, _reply("Alpha ran after the failed plan.", cost=0.0))
    result = asyncio.run(teams.run_team(store.get_team(team["id"]), agents, query="q", symbol=None,
                                        memory=[], executor=_ok_executor(), llm=router))
    assert result["llm"]["error"] == "rate limited"
    assert result["delegation"]["source"] == "fallback"
    assert result["delegation"]["reason"] == "leader call failed: rate limited"
    assert result["members"][0]["status"] == "ok"
    assert result["synthesis"] == "Alpha ran after the failed plan."


def test_llm_status_reports_missing_key_without_calling_a_model(monkeypatch):
    class NoKeyRouter:
        def __init__(self):
            pass

        def pick_model(self, req):
            return "no-llm"

    import showme.engine.agents.llm_router as router_mod

    monkeypatch.setattr(router_mod, "LLMRouter", NoKeyRouter)
    status = teams.llm_status()
    assert status["available"] is False and status["provider"] is None
    assert teams.llm_router_or_none() is None


# -- routes ----------------------------------------------------------------

@pytest.fixture()
def client(store):
    from showme.server_routes import agent_studio

    app = FastAPI()
    agent_studio.register(app, None)
    return TestClient(app)


def test_team_routes_crud_export_import_and_run(client, monkeypatch):
    from showme.server_routes import _agent_runtime

    async def fake_execute(code, params):
        return {"data": [{"ok": True}], "metadata": {"data_mode": "live"}}

    monkeypatch.setattr(_agent_runtime, "_execute_showme_function", fake_execute)
    from showme.agents import teams as teams_mod

    monkeypatch.setattr(teams_mod, "llm_router_or_none", lambda: None)

    a = client.post("/api/agents/studio/agents", json={"name": "Alpha", "functions": ["TMOK"]}).json()["agent"]
    b = client.post("/api/agents/studio/agents", json={"name": "Beta", "functions": ["TMOK"]}).json()["agent"]
    listed = client.get("/api/agents/studio/teams").json()
    assert listed["teams"] == [] and listed["llm"]["available"] in (True, False)

    created = client.post("/api/agents/studio/teams", json={
        "name": "Desk", "mode": "leader", "members": [a["id"], b["id"]], "leader_id": b["id"],
    })
    assert created.status_code == 200, created.text
    team_id = created.json()["team"]["id"]
    assert client.post("/api/agents/studio/teams", json={"name": "X", "members": ["nope"]}).status_code == 400

    exported = client.get(f"/api/agents/studio/teams/{team_id}/export").json()
    assert exported["members"] == ["Alpha", "Beta"] and exported["leader"] == "Beta"
    imported = client.post("/api/agents/studio/teams/import", json=exported)
    assert imported.status_code == 200, imported.text
    assert imported.json()["teams"][0]["name"] == "Desk (2)"
    # The agent import route read its body as None before the Body() fix; lock it in.
    agent_import = client.post("/api/agents/studio/agents/import", json={"name": "Gamma", "functions": ["TMOK"]})
    assert agent_import.status_code == 200, agent_import.text
    assert agent_import.json()["agents"][0]["name"] == "Gamma"

    run = client.post(f"/api/agents/studio/teams/{team_id}/run", json={"query": "hello", "symbol": "msft"})
    assert run.status_code == 200, run.text
    body = run.json()
    assert body["mode"] == "leader" and body["llm"]["called"] is False
    assert [m["agent_name"] for m in body["members"]] == ["Alpha", "Beta"]
    assert body["symbol"] == "MSFT"

    updated = client.put(f"/api/agents/studio/teams/{team_id}", json={
        "name": "Desk", "mode": "parallel", "members": [a["id"]],
    })
    assert updated.status_code == 200 and updated.json()["team"]["mode"] == "parallel"
    assert client.post(f"/api/agents/studio/teams/{team_id}/run", json={}).json()["mode"] == "parallel"
    assert client.delete(f"/api/agents/studio/teams/{team_id}").status_code == 200
    assert client.delete(f"/api/agents/studio/teams/{team_id}").status_code == 404
    assert client.post(f"/api/agents/studio/teams/{team_id}/run", json={}).status_code == 404


# -- parallel merged result --------------------------------------------------

def test_parallel_run_merges_every_member_row_into_one_result(store):
    a = _agent(store, "Alpha", ["TMOK"])
    b = _agent(store, "Beta", ["TMFAIL"])
    team = _team(store, a, b)
    agents = {x["id"]: x for x in store.list_agents()}
    result = asyncio.run(teams.run_team(store.get_team(team["id"]), agents, query="q", symbol="AAPL",
                                        memory=[], executor=_ok_executor(), llm=None))
    merged = result["merged"]
    assert [(r["agent_name"], r["code"], r["status"]) for r in merged] == [
        ("Alpha", "TMOK", "ok"),
        ("Beta", "TMFAIL", "error"),
    ]
    assert merged[0]["data_mode"] == "live" and merged[0]["rows"] == 1
    assert "upstream exploded" in merged[1]["reason"]


def test_parallel_narrative_restates_each_member_and_adds_no_figure(store):
    a = _agent(store, "Alpha", ["TMOK"])
    b = _agent(store, "Beta", ["TMFAIL"])
    team = _team(store, a, b)
    agents = {x["id"]: x for x in store.list_agents()}
    result = asyncio.run(teams.run_team(store.get_team(team["id"]), agents, query="q", symbol=None,
                                        memory=[], executor=_ok_executor(), llm=None))
    text = result["narrative"]
    assert "2 members ran at the same time." in text
    assert "Alpha answered 1 of 1: TMOK (1 row, live)." in text
    assert "Beta answered none of its 1 function(s)." in text
    assert "Across the team 1 function(s) answered and 1 did not; 1 answer(s) are live data." in text
    assert text.endswith("This merge only restates the member rows above. No language model was called.")


def test_parallel_narrative_labels_non_live_and_empty_members(store):
    cached = {"data": [{"x": 1}], "metadata": {"data_mode": "cached"}}
    a = _agent(store, "Alpha", ["TMOK"])
    empty = store.save_agent({"name": "Empty", "functions": []})
    team = _team(store, a, empty)
    agents = {x["id"]: x for x in store.list_agents()}
    result = asyncio.run(teams.run_team(store.get_team(team["id"]), agents, query="q", symbol=None,
                                        memory=[], executor=_ok_executor(cached), llm=None))
    text = result["narrative"]
    assert "TMOK (1 row, cached)" in text
    assert "Empty has no allowed functions, so it answered nothing." in text
    assert "0 answer(s) are live data" in text


def test_parallel_merged_rows_are_empty_when_nothing_ran(store):
    result = asyncio.run(teams.run_team(
        {"id": "t", "name": "T", "mode": "parallel", "members": ["gone"], "leader_id": None},
        {}, query="q", symbol=None, memory=[], executor=_ok_executor(), llm=None))
    assert result["merged"] == []
    assert "no longer exist" in result["narrative"]
    assert "No language model was called" in result["narrative"]
