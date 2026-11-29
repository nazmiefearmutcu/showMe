"""The engine router and the planner share one budget source and one price table.

The network is never used: the provider call is replaced by a fake that returns
fixed token counts.
"""
from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from showme import llm
from showme.engine.agents.llm_router import ANTHROPIC_MODEL_IDS, LLMRequest, LLMRouter


@pytest.fixture
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.delenv("LLM_DAILY_BUDGET_USD", raising=False)
    monkeypatch.delenv("SHOWME_LLM_DAILY_USD", raising=False)
    return tmp_path


def test_budget_follows_saved_preferences_cap_when_env_unset(home: Path) -> None:
    from showme import llm_settings

    llm_settings.save(llm_settings.validate({"daily_cap_usd": 2.5}))
    assert LLMRouter().daily_budget == 2.5


def test_env_budget_overrides_preferences(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LLM_DAILY_BUDGET_USD", "7")
    assert LLMRouter().daily_budget == 7.0


def test_router_model_ids_are_priced_by_the_planner_table() -> None:
    for model_id in ANTHROPIC_MODEL_IDS.values():
        assert f"anthropic:{model_id}" in llm.PRICING, model_id
    assert "openai:gpt-4o" in llm.PRICING


def test_complete_prices_a_call_with_the_shared_cost_function(
    home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def fake_anthropic(self, model, req):  # noqa: ANN001 - test double
        return "ok", 1_000_000, 100_000

    monkeypatch.setattr(LLMRouter, "_call_anthropic", fake_anthropic)
    router = LLMRouter()
    router.anthropic_key = "test-key"
    result = asyncio.run(router.complete(LLMRequest(role="test", user="hi")))
    expected = llm.cost_for("anthropic", "claude-haiku-4-5-20251001", 1_000_000, 100_000)
    assert result.model == "claude-haiku"
    assert result.cost_usd == pytest.approx(expected)
    # Haiku 4.5 at $1 in and $5 out per million tokens: 1.00 + 0.50.
    assert result.cost_usd == pytest.approx(1.5)


def test_router_refuses_a_call_once_the_shared_cap_is_spent(
    home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("LLM_DAILY_BUDGET_USD", "1")
    router = LLMRouter()
    router.anthropic_key = "test-key"
    router.spent_today = 1.0
    result = asyncio.run(router.complete(LLMRequest(role="test", user="hi")))
    assert result.model == "budget-exceeded"


@pytest.mark.parametrize("raw", ["nan", "inf", "-3"])
def test_non_finite_or_negative_env_budget_falls_back_to_preferences(
    home: Path, monkeypatch: pytest.MonkeyPatch, raw: str
) -> None:
    from showme import llm_settings

    llm_settings.save(llm_settings.validate({"daily_cap_usd": 2.5}))
    monkeypatch.setenv("LLM_DAILY_BUDGET_USD", raw)
    assert LLMRouter().daily_budget == 2.5
