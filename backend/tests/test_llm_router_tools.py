"""LLMRouter.complete_tools: tool offers, tool calls, budget gate and spend ledger.

The SDKs are replaced by in-memory fakes (``sys.modules`` stub and patched client
getters), so no request leaves the process.
"""
from __future__ import annotations

import asyncio
import sys
import types
from pathlib import Path
from types import SimpleNamespace as NS

import pytest

import showme.engine.agents.llm_router as router_mod
from showme import llm
from showme.engine.agents.llm_router import LLMRequest, LLMRouter, LLMToolResult

TOOL = {
    "name": "delegate_to_member",
    "description": "Send one member to work.",
    "input_schema": {
        "type": "object",
        "properties": {"member_id": {"type": "string", "enum": ["m1"]}},
        "required": ["member_id"],
    },
}


@pytest.fixture
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.delenv("LLM_DAILY_BUDGET_USD", raising=False)
    monkeypatch.delenv("SHOWME_LLM_DAILY_USD", raising=False)
    return tmp_path


class _Messages:
    def __init__(self, response=None, error: Exception | None = None) -> None:
        self.response = response
        self.error = error
        self.kwargs: dict | None = None

    async def create(self, **kwargs):
        self.kwargs = kwargs
        if self.error is not None:
            raise self.error
        return self.response


def _anthropic(monkeypatch, response=None, error=None) -> _Messages:
    messages = _Messages(response, error)
    client = NS(messages=messages)
    monkeypatch.setitem(sys.modules, "anthropic", types.ModuleType("anthropic"))
    monkeypatch.setattr(router_mod, "_get_anthropic_client", lambda module, key: client)
    return messages


def _openai(monkeypatch, response) -> dict:
    captured: dict = {}

    async def create(**kwargs):
        captured.update(kwargs)
        return response

    monkeypatch.setitem(sys.modules, "openai", types.ModuleType("openai"))
    monkeypatch.setattr(router_mod, "_get_openai_client",
                        lambda module, key, base_url=None: NS(chat=NS(completions=NS(create=create))))
    return captured


def _anthropic_reply() -> NS:
    return NS(
        content=[
            NS(type="text", text="Planning."),
            NS(type="tool_use", id="tu_1", name="delegate_to_member", input={"member_id": "m1", "assignment": "a"}),
            NS(type="tool_use", id="tu_2", name="delegate_to_member", input="not-a-dict"),
        ],
        usage=NS(input_tokens=120, output_tokens=30),
    )


def test_anthropic_tool_call_is_parsed_and_priced(home, monkeypatch):
    messages = _anthropic(monkeypatch, _anthropic_reply())
    router = LLMRouter()
    router.anthropic_key = "test-key"
    before = router.spent_today
    result = asyncio.run(router.complete_tools(LLMRequest(role="team_plan", user="q"), [TOOL]))

    assert isinstance(result, LLMToolResult)
    assert result.error is None and result.model == "claude-haiku"
    assert result.text == "Planning."
    # the non-object argument block is dropped, not guessed at
    assert [(c.id, c.name, c.arguments) for c in result.tool_calls] == [
        ("tu_1", "delegate_to_member", {"member_id": "m1", "assignment": "a"})
    ]
    assert messages.kwargs["tools"] == [{
        "name": "delegate_to_member",
        "description": "Send one member to work.",
        "input_schema": TOOL["input_schema"],
    }]
    assert result.cost_usd > 0 and router.spent_today == pytest.approx(before + result.cost_usd)
    # Spend goes to the one shared ledger (llm_costs.json); the legacy llm_calls.jsonl is read-only.
    assert llm.default_ledger_path().is_file(), "the call is written to the shared spend ledger"
    assert not list(home.rglob("llm_calls.jsonl"))


def test_openai_tool_calls_keep_only_object_arguments(home, monkeypatch):
    reply = NS(
        choices=[NS(message=NS(content=None, tool_calls=[
            NS(id="c1", function=NS(name="delegate_to_member", arguments='{"member_id": "m1"}')),
            NS(id="c2", function=NS(name="delegate_to_member", arguments="[1, 2]")),
            NS(id="c3", function=NS(name="delegate_to_member", arguments="{broken")),
        ]))],
        usage=NS(prompt_tokens=10, completion_tokens=4),
    )
    captured = _openai(monkeypatch, reply)
    monkeypatch.setattr(LLMRouter, "anthropic_key", property(lambda self: None))
    router = LLMRouter()
    router.openai_key = "test-key"
    result = asyncio.run(router.complete_tools(LLMRequest(role="team_plan", user="q"), [TOOL]))

    assert result.error is None and result.model == "gpt-4o-mini"
    assert [(c.id, c.arguments) for c in result.tool_calls] == [("c1", {"member_id": "m1"})]
    assert captured["tools"] == [{
        "type": "function",
        "function": {"name": "delegate_to_member", "description": "Send one member to work.",
                     "parameters": TOOL["input_schema"]},
    }]


def test_provider_error_is_returned_not_raised(home, monkeypatch):
    _anthropic(monkeypatch, error=RuntimeError("upstream 503"))
    router = LLMRouter()
    router.anthropic_key = "test-key"
    result = asyncio.run(router.complete_tools(LLMRequest(role="team_plan", user="q"), [TOOL]))
    assert result.error == "upstream 503"
    assert result.tool_calls == []


def test_budget_gate_stops_the_call_before_any_request(home, monkeypatch):
    messages = _anthropic(monkeypatch, _anthropic_reply())
    monkeypatch.setenv("LLM_DAILY_BUDGET_USD", "0")
    router = LLMRouter()
    router.anthropic_key = "test-key"
    result = asyncio.run(router.complete_tools(LLMRequest(role="team_plan", user="q"), [TOOL]))
    assert result.model == "budget-exceeded" and result.tool_calls == []
    assert messages.kwargs is None


def test_no_provider_key_makes_no_call(home, monkeypatch):
    monkeypatch.setattr(LLMRouter, "anthropic_key", property(lambda self: None))
    monkeypatch.setattr(LLMRouter, "openai_key", property(lambda self: None))
    router = LLMRouter()
    result = asyncio.run(router.complete_tools(LLMRequest(role="team_plan", user="q"), [TOOL]))
    assert result.model == "none" and result.error == "no LLM provider configured"
