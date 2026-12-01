"""One cost ledger across the planner, the router, ASK and schedules (no network).

Covers the wave-7 gaps: a local compatible endpoint is priced at zero on every path (planner included),
a billed planner reply is ledgered before it is parsed, a failed planner call keeps its reservation as
the cost, and a tool-loop turn that times out keeps its reservation too.
"""
from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

import showme.llm as llm_mod
from showme.assistant import tasks as tk
from showme.assistant.tool_loop import run_tool_loop
from showme.llm import (
    CostLedger,
    LlmPlannerError,
    Provider,
    call_cost_usd,
    cost_for,
    estimate_call_usd,
    ledger_estimated_spend,
    llm_plan_for,
)
from showme.run_budget import RunBudget, bound_budget

LOCAL = "http://localhost:11434/v1"
REMOTE = "https://api.example.com/v1"
GOOD_PLAN = '{"intent": "quote", "action": "price", "agents": [], "args": {}}'


@pytest.fixture(autouse=True)
def _cap(monkeypatch):
    monkeypatch.setattr(llm_mod, "daily_cap_usd", lambda: 100.0)


def _planner(name: str, model: str, base_url: str, reply: dict | Exception):
    async def call(envelope):
        if isinstance(reply, Exception):
            raise reply
        return reply

    return Provider(name=name, model=model, call=call, base_url=base_url, max_output_tokens=512)


# ---------------------------------------------------------------- shared pricing rule

def test_a_local_compatible_endpoint_costs_nothing_anywhere():
    assert call_cost_usd("openai_compatible", "llama3", LOCAL, 1_000_000, 1_000_000) == 0.0
    assert estimate_call_usd("openai_compatible", "llama3", 50_000, 1024, base_url=LOCAL) == 0.0


def test_a_remote_compatible_endpoint_keeps_the_conservative_price():
    assert call_cost_usd("openai_compatible", "m", REMOTE, 1_000_000, 0) == cost_for("openai_compatible", "m", 1_000_000, 0)
    assert call_cost_usd("openai_compatible", "m", REMOTE, 1_000_000, 0) > 0


def test_hosted_providers_ignore_the_base_url_rule():
    assert call_cost_usd("openai", "gpt-4o-mini", "", 1000, 500) == cost_for("openai", "gpt-4o-mini", 1000, 500)


# ---------------------------------------------------------------- planner ledger

@pytest.mark.asyncio
async def test_planner_prices_a_local_endpoint_at_zero_and_keeps_the_cap_open(tmp_path):
    prov = _planner("openai_compatible", "llama3", LOCAL,
                    {"plan_json": GOOD_PLAN, "input_tokens": 1_000_000, "output_tokens": 1_000_000})
    ledger = CostLedger(path=tmp_path / "local.json")
    plan, entry = await llm_plan_for("price of AAPL", providers=[prov], ledger=ledger)
    assert plan.action == "price"
    assert entry.usd == 0.0
    assert ledger.today_spend() == 0.0


@pytest.mark.asyncio
async def test_planner_prices_a_remote_compatible_endpoint_like_any_paid_model(tmp_path):
    prov = _planner("openai_compatible", "llama3", REMOTE,
                    {"plan_json": GOOD_PLAN, "input_tokens": 1_000, "output_tokens": 500})
    ledger = CostLedger(path=tmp_path / "remote.json")
    _, entry = await llm_plan_for("price of AAPL", providers=[prov], ledger=ledger)
    assert entry.usd == pytest.approx(cost_for("openai_compatible", "llama3", 1_000, 500))
    assert entry.usd > 0


@pytest.mark.asyncio
async def test_planner_ledgers_a_billed_reply_that_does_not_parse(tmp_path):
    reply = {"plan_json": "not a plan", "input_tokens": 1_000, "output_tokens": 500}
    prov = _planner("anthropic", "claude-haiku-4-5", "", reply)
    ledger = CostLedger(path=tmp_path / "parse.json")
    with pytest.raises(LlmPlannerError):
        await llm_plan_for("price of AAPL", providers=[prov], ledger=ledger)
    assert len(ledger.entries) == 1
    assert ledger.entries[0].usd == pytest.approx(cost_for("anthropic", "claude-haiku-4-5", 1_000, 500))


@pytest.mark.asyncio
async def test_planner_keeps_the_reservation_as_the_cost_when_the_call_raises(tmp_path):
    prov = _planner("anthropic", "claude-haiku-4-5", "", RuntimeError("upstream reset after send"))
    ledger = CostLedger(path=tmp_path / "raise.json")
    budget = RunBudget(tk.TASK_LLM_CAP_USD)
    with bound_budget(budget):
        with pytest.raises(LlmPlannerError):
            await llm_plan_for("price of AAPL", providers=[prov], ledger=ledger)
    assert len(ledger.entries) == 1
    assert ledger.entries[0].usd > 0  # the reservation, not zero: a failed send may still have been billed
    assert budget.spent == pytest.approx(ledger.entries[0].usd)
    assert budget.reserved == pytest.approx(0.0)


@pytest.mark.asyncio
async def test_planner_failed_local_call_costs_nothing(tmp_path):
    prov = _planner("openai_compatible", "llama3", LOCAL, ConnectionError("refused"))
    ledger = CostLedger(path=tmp_path / "local_fail.json")
    with pytest.raises(LlmPlannerError):
        await llm_plan_for("price of AAPL", providers=[prov], ledger=ledger)
    assert ledger.today_spend() == 0.0


def test_the_planner_provider_list_carries_the_local_base_url(monkeypatch):
    from showme import llm_settings

    settings = SimpleNamespace(provider="openai_compatible", base_url=LOCAL, model="llama3",
                               system_prompt="", temperature=0.0, max_tokens=512)
    monkeypatch.setattr(llm_settings, "load", lambda *a, **k: settings)
    monkeypatch.setattr(llm_mod, "_env_or_vault", lambda provider: None)
    providers = llm_mod.build_default_providers()
    assert [p.name for p in providers] == ["openai_compatible"]
    assert providers[0].base_url == LOCAL


# ---------------------------------------------------------------- the helper

def test_ledger_estimated_spend_records_zero_tokens_and_skips_nothing_billable(tmp_path):
    ledger = CostLedger(path=tmp_path / "est.json")
    assert ledger_estimated_spend(ledger, "anthropic", "claude-haiku-4-5", 0.0, "x") == 0.0
    assert ledger.entries == []
    assert ledger_estimated_spend(ledger, "anthropic", "claude-haiku-4-5", 0.04, "x") == pytest.approx(0.04)
    assert ledger.entries[0].input_tokens == 0 and ledger.entries[0].output_tokens == 0
    assert ledger.today_spend() == pytest.approx(0.04)


# ---------------------------------------------------------------- tool-loop timeout

@pytest.mark.asyncio
async def test_a_timed_out_tool_turn_keeps_its_reservation_in_the_ledger_and_the_run_budget(tmp_path):
    ledger = CostLedger(path=tmp_path / "tool.json")
    budget = RunBudget(tk.TASK_LLM_CAP_USD)

    async def step(messages, tools):
        await asyncio.sleep(5)
        return {"text": "", "tool_uses": []}

    async def dispatch(code, params):
        return {}

    with bound_budget(budget):
        result = await run_tool_loop(
            "price of AAPL",
            step=step,
            dispatch=dispatch,
            tools=[{"name": "des"}],
            name_to_code={"des": "DES"},
            time_budget_s=0.2,
            estimate_step=lambda messages, tools: 0.05,
            on_unbilled=lambda usd: ledger_estimated_spend(ledger, "anthropic", "claude-haiku-4-5", usd, "ask_tools"),
        )
    assert result.stop_reason == "time_budget"
    assert ledger.today_spend() == pytest.approx(0.05)
    assert budget.spent == pytest.approx(0.05)
    assert budget.reserved == pytest.approx(0.0)


@pytest.mark.asyncio
async def test_a_timed_out_tool_turn_without_an_estimate_records_nothing():
    seen: list[float] = []

    async def step(messages, tools):
        await asyncio.sleep(5)
        return {"text": "", "tool_uses": []}

    async def dispatch(code, params):
        return {}

    result = await run_tool_loop(
        "x", step=step, dispatch=dispatch, tools=[], name_to_code={}, time_budget_s=0.2,
        on_unbilled=seen.append,
    )
    assert result.stop_reason == "time_budget"
    assert seen == []


# ---------------------------------------------------------------- router + schedules + ASK helpers

@pytest.mark.asyncio
async def test_router_keeps_the_estimate_of_a_failed_sent_call(tmp_path, monkeypatch):
    from showme.engine.agents.llm_router import LLMRouter

    path = tmp_path / "router.json"
    monkeypatch.setattr(llm_mod, "default_ledger_path", lambda: path)

    async def boom():
        raise RuntimeError("provider 500 after send")

    with pytest.raises(RuntimeError):
        await LLMRouter._sent_or_ledgered("anthropic", "claude-haiku-4-5", "", 0.03, boom())
    saved = CostLedger.load(path)
    assert len(saved.entries) == 1
    assert saved.entries[0].usd == pytest.approx(0.03)


@pytest.mark.asyncio
async def test_router_failed_local_call_is_not_charged(tmp_path, monkeypatch):
    from showme.engine.agents.llm_router import LLMRouter

    path = tmp_path / "router_local.json"
    monkeypatch.setattr(llm_mod, "default_ledger_path", lambda: path)

    async def boom():
        raise RuntimeError("connection refused")

    with pytest.raises(RuntimeError):
        await LLMRouter._sent_or_ledgered("openai_compatible", "llama3", LOCAL, 0.0, boom())
    assert not path.exists()


@pytest.mark.asyncio
async def test_router_success_passes_the_value_through():
    from showme.engine.agents.llm_router import LLMRouter

    async def ok():
        return ("text", 1, 2)

    assert await LLMRouter._sent_or_ledgered("anthropic", "m", "", 0.01, ok()) == ("text", 1, 2)


def test_schedule_narration_prices_a_local_endpoint_at_zero(tmp_path):
    from showme.agents.schedule_llm import _record_cost

    ledger = CostLedger(path=tmp_path / "sched.json")
    provider = SimpleNamespace(name="openai_compatible", model="llama3", base_url=LOCAL)
    assert _record_cost(ledger, provider, 1_000_000, 1_000_000) == 0.0


def test_ask_cost_writer_prices_a_local_endpoint_at_zero(tmp_path):
    from showme.assistant.service import _record_cost

    ledger = CostLedger(path=tmp_path / "ask.json")
    assert _record_cost(ledger, "openai_compatible", "llama3", 1_000_000, 1_000_000, "ask_narration", LOCAL) == 0.0
    assert _record_cost(ledger, "openai_compatible", "llama3", 1_000_000, 0, "ask_narration", REMOTE) > 0


# ---------------------------------------------------------------- review fixes: failed calls keep their estimate

@pytest.mark.asyncio
async def test_a_schedule_narration_that_raises_after_sending_keeps_its_estimate(tmp_path, monkeypatch):
    import showme.assistant.grounding as grounding
    from showme.agents.schedule_llm import narrate

    monkeypatch.setattr(grounding, "grounding_payload", lambda items: "{}")
    ledger = CostLedger(path=tmp_path / "sched-fail.json")
    provider = SimpleNamespace(name="anthropic", model="claude-haiku-4-5", base_url="", max_output_tokens=700)

    async def narrator(system, user, prov):
        raise RuntimeError("HTTP 500 after the request was sent")

    result = await narrate("q", [SimpleNamespace(n=1)], provider=provider, ledger=ledger, narrator=narrator)
    assert result.status == "error"
    assert ledger.today_spend() > 0
    assert ledger.entries[-1].purpose == "schedule_narration"
    assert ledger.entries[-1].input_tokens == 0


@pytest.mark.asyncio
async def test_a_failed_schedule_narration_on_a_local_endpoint_costs_nothing(tmp_path, monkeypatch):
    import showme.assistant.grounding as grounding
    from showme.agents.schedule_llm import narrate

    monkeypatch.setattr(grounding, "grounding_payload", lambda items: "{}")
    ledger = CostLedger(path=tmp_path / "sched-local.json")
    provider = SimpleNamespace(name="openai_compatible", model="llama3", base_url=LOCAL, max_output_tokens=700)

    async def narrator(system, user, prov):
        raise RuntimeError("connection refused")

    result = await narrate("q", [SimpleNamespace(n=1)], provider=provider, ledger=ledger, narrator=narrator)
    assert result.status == "error"
    assert ledger.today_spend() == 0.0


@pytest.mark.asyncio
async def test_a_tool_turn_that_raises_after_sending_keeps_its_reservation():
    seen: list[float] = []

    async def step(messages, tools):
        raise RuntimeError("HTTP 500 after the request was sent")

    async def dispatch(code, params):
        return {}

    result = await run_tool_loop(
        "x", step=step, dispatch=dispatch, tools=[], name_to_code={}, time_budget_s=5.0,
        estimate_step=lambda messages, tools: 0.07, on_unbilled=seen.append,
    )
    assert result.stop_reason == "step_error"
    assert seen == [pytest.approx(0.07)]
