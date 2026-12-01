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


def _spend_entry(usd: float, provider: str = "openai", model: str = "gpt-4o-mini") -> llm.CostEntry:
    from datetime import datetime, timezone

    return llm.CostEntry(ts=datetime.now(timezone.utc).isoformat(), provider=provider, model=model,
                         input_tokens=1, output_tokens=1, usd=usd, purpose="planner")


def _fake_anthropic(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake(self, model, req):  # noqa: ANN001 - test double
        return "ok", 1_000_000, 100_000

    monkeypatch.setattr(LLMRouter, "_call_anthropic", fake)


def test_router_spend_lands_in_the_one_shared_ledger_only(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_anthropic(monkeypatch)
    router = LLMRouter()
    router.anthropic_key = "test-key"
    asyncio.run(router.complete(LLMRequest(role="test", user="hi")))

    ledger = llm.CostLedger.load(llm.default_ledger_path())
    assert len(ledger.entries) == 1
    entry = ledger.entries[0]
    assert (entry.provider, entry.model, entry.purpose) == ("anthropic", "claude-haiku-4-5-20251001", "router:test")
    assert entry.usd == pytest.approx(1.5)
    # The router no longer writes its own JSONL ledger: only llm_costs.json exists.
    assert not (home / "runtime" / "llm_calls.jsonl").exists()
    assert [p for p in home.rglob("*.json*") if p.is_file()] == [llm.default_ledger_path()]


def test_planner_and_router_share_one_cap_and_one_spend_total(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LLM_DAILY_BUDGET_USD", "1")
    assert llm.daily_cap_usd() == 1.0
    assert LLMRouter().daily_budget == llm.daily_cap_usd()

    ledger = llm.CostLedger(path=llm.default_ledger_path(), entries=[_spend_entry(0.9)])
    ledger.save()
    assert LLMRouter().spent_today == pytest.approx(0.9)
    assert llm.CostLedger.load().today_spend() == pytest.approx(0.9)


def test_spend_from_one_router_stops_the_next_one_at_the_shared_cap(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_anthropic(monkeypatch)
    monkeypatch.setenv("SHOWME_LLM_DAILY_USD", "1.0")
    first = LLMRouter()
    first.anthropic_key = "test-key"
    assert asyncio.run(first.complete(LLMRequest(role="test", user="hi"))).model == "claude-haiku"

    second = LLMRouter()
    second.anthropic_key = "test-key"
    assert second.spent_today == pytest.approx(1.5)
    assert asyncio.run(second.complete(LLMRequest(role="test", user="hi"))).model == "budget-exceeded"


def test_legacy_jsonl_spend_is_still_counted_during_migration(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from datetime import datetime, timezone

    monkeypatch.setenv("LLM_DAILY_BUDGET_USD", "1")
    legacy = home / "runtime" / "llm_calls.jsonl"
    legacy.parent.mkdir(parents=True, exist_ok=True)
    today = datetime.now(timezone.utc).date().isoformat()
    legacy.write_text('{"date": "%s", "cost_usd": 0.7}\n' % today)
    llm.CostLedger(path=llm.default_ledger_path(), entries=[_spend_entry(0.4)]).save()
    router = LLMRouter()
    assert router.spent_today == pytest.approx(1.1)
    assert router.spent_today >= router.daily_budget


def test_corrupt_shared_ledger_fails_closed(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LLM_DAILY_BUDGET_USD", "3")
    path = llm.default_ledger_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{not json")
    router = LLMRouter()
    assert router.spent_today == router.daily_budget == 3.0
    assert "shared_ledger_unreadable" in router._load_error
    router.anthropic_key = "test-key"
    assert asyncio.run(router.complete(LLMRequest(role="test", user="hi"))).model == "budget-exceeded"
    assert path.read_text() == "{not json"  # never overwritten by a save


@pytest.mark.parametrize("raw", ["nan", "inf", "-3"])
def test_planner_env_cap_ignores_non_finite_values_too(home: Path, monkeypatch: pytest.MonkeyPatch, raw: str) -> None:
    from showme import llm_settings

    llm_settings.save(llm_settings.validate({"daily_cap_usd": 2.5}))
    monkeypatch.setenv("SHOWME_LLM_DAILY_USD", raw)
    assert llm.daily_cap_usd() == 2.5


def test_planner_ledger_from_before_the_move_still_counts_until_first_save(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Upgrading must not reset today's spend: the pre-move planner ledger is read until the first save."""
    legacy = home / "legacy-planner" / "llm_costs.json"
    monkeypatch.setattr(llm, "_legacy_ledger_path", lambda: legacy)
    monkeypatch.setenv("LLM_DAILY_BUDGET_USD", "1")
    llm.CostLedger(path=legacy, entries=[_spend_entry(0.9)]).save()
    assert not llm.default_ledger_path().exists()

    assert llm.ledger_read_source(llm.default_ledger_path()) == legacy
    assert LLMRouter().spent_today == pytest.approx(0.9)
    assert llm.CostLedger.load().today_spend() == pytest.approx(0.9)

    # The first save writes the carried-over entries to the one ledger; the legacy file is no longer read.
    llm.CostLedger.load().save()
    assert llm.default_ledger_path().exists()
    assert llm.ledger_read_source(llm.default_ledger_path()) == llm.default_ledger_path()
    assert LLMRouter().spent_today == pytest.approx(0.9)


def test_default_ledger_is_read_from_app_home_not_a_legacy_file_when_both_exist(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    legacy = home / "legacy-planner" / "llm_costs.json"
    monkeypatch.setattr(llm, "_legacy_ledger_path", lambda: legacy)
    llm.CostLedger(path=legacy, entries=[_spend_entry(5.0)]).save()
    llm.CostLedger(path=llm.default_ledger_path(), entries=[_spend_entry(0.2)]).save()
    assert llm.ledger_read_source(llm.default_ledger_path()) == llm.default_ledger_path()
    assert llm.CostLedger.load().today_spend() == pytest.approx(0.2)
