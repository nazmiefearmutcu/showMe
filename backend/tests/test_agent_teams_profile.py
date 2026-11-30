"""Team LLM profile: validation, export round trip and the router request it shapes. No network."""
from __future__ import annotations

import asyncio

import pytest

from showme.agents import studio, teams
from showme.engine.agents.llm_router import LLMResult, LLMToolResult
from showme.engine.core.base_function import BaseFunction, FunctionRegistry


class _Probe(BaseFunction):
    code = "TPOK"
    name = "Profile probe"
    category = "equity"
    description = "Test-only read-only function for team profile tests."

    async def execute(self, params):  # pragma: no cover - the executor below is used instead
        raise NotImplementedError


@pytest.fixture(autouse=True)
def _probe_registration():
    FunctionRegistry._instances.setdefault("TPOK", _Probe())
    yield
    FunctionRegistry._instances.pop("TPOK", None)


@pytest.fixture()
def store(tmp_path, monkeypatch):
    import showme.agents.studio as mod

    fresh = studio.StudioStore(tmp_path / "agents" / "studio.json")
    monkeypatch.setattr(mod, "_store", fresh)
    return fresh


def test_profile_defaults_to_fast_and_rejects_unknown_values():
    base = {"name": "Desk", "members": ["a1"], "mode": "parallel"}
    assert studio.validate_team(base)["llm_profile"] == "fast"
    assert studio.validate_team({**base, "llm_profile": "DEEP"})["llm_profile"] == "deep"
    with pytest.raises(studio.StudioError):
        studio.validate_team({**base, "llm_profile": "turbo"})


def test_profile_survives_save_export_and_import(store):
    agent = store.save_agent({"name": "Alpha", "functions": ["TPOK"]})
    team = store.save_team({"name": "Desk", "members": [agent["id"]], "llm_profile": "deep"})
    assert team["llm_profile"] == "deep"
    exported = store.export_team(team["id"])
    assert exported["llm_profile"] == "deep"
    imported = store.import_teams({**exported, "name": "Copy"})
    assert imported[0]["llm_profile"] == "deep"


def test_teams_saved_before_profiles_read_as_fast():
    assert teams._profile_of({"name": "Old"}) == "fast"
    assert teams._profile_of({"llm_profile": "bogus"}) == "fast"


def test_request_complexity_follows_profile():
    fast = teams._llm_request("team_plan", "s", "u", 10, "fast")
    deep = teams._llm_request("team_plan", "s", "u", 10, "deep")
    assert fast.expected_complexity == "low"
    assert deep.expected_complexity == "high"


class _RecordingRouter:
    def __init__(self) -> None:
        self.seen: list[str] = []

    async def complete_tools(self, req, tools):
        self.seen.append(req.expected_complexity)
        return LLMToolResult(text="", model="claude-sonnet", tool_calls=[], cost_usd=0.0)

    async def complete(self, req):
        self.seen.append(req.expected_complexity)
        return LLMResult(text="synthesis", model="claude-sonnet", cost_usd=0.0)


def test_leader_run_sends_the_team_profile_to_the_router(store):
    agent = store.save_agent({"name": "Alpha", "functions": ["TPOK"]})
    team = store.save_team({"name": "Desk", "members": [agent["id"]], "mode": "leader",
                            "leader_id": agent["id"], "llm_profile": "deep"})
    router = _RecordingRouter()
    result = asyncio.run(teams.run_team(
        team, {agent["id"]: agent}, query="q", symbol=None, memory=[],
        executor=_no_call_executor(), llm=router,
    ))
    assert router.seen and set(router.seen) == {"high"}
    assert result["llm"]["profile"] == "deep"


async def _no_call_executor_fn(code, params):  # pragma: no cover - members run no function here
    return {"rows": [], "status": "ok"}


def _no_call_executor():
    return _no_call_executor_fn
