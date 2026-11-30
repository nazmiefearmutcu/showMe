"""One provider list for the planner (showme.llm) and the engine router (llm_router).

The Preferences choice (provider + model) must reach both paths, keys resolve the same way,
and the router keeps its cheap/strong tiers only while the user has not named a model.
No network: the provider calls are not made.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from showme import llm, llm_settings
from showme.engine.agents.llm_router import COMPATIBLE_TOKEN, LLMRequest, LLMRouter


@pytest.fixture()
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    for name in ("SHOWME_LLM_HAIKU_MODEL", "SHOWME_LLM_OPENAI_MODEL", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"):
        monkeypatch.delenv(name, raising=False)
    return tmp_path


def _keys(monkeypatch: pytest.MonkeyPatch, **keys: str | None) -> None:
    """Replace the env/vault key lookup used by both the planner and the router."""
    from showme import secret_store

    monkeypatch.setattr(llm, "_env_or_vault", lambda provider: keys.get(provider))
    monkeypatch.setattr(secret_store, "resolve_key", lambda provider: (keys.get(provider), "test"))


def test_preferences_provider_comes_first_in_the_shared_list(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _keys(monkeypatch, anthropic="sk-a", openai="sk-o")
    llm_settings.update({"provider": "openai", "model": "gpt-4.1-mini"})
    choices = llm.provider_choices()
    assert [c.name for c in choices] == ["openai", "anthropic"]
    assert choices[0].active and choices[0].model == "gpt-4.1-mini" and choices[0].explicit

    planner = [p.name for p in llm.build_default_providers()]
    assert planner == ["openai", "anthropic"]


def test_router_and_planner_read_the_same_choice(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _keys(monkeypatch, anthropic="sk-a", openai="sk-o")
    llm_settings.update({"provider": "openai", "model": "gpt-4.1-mini"})
    router = LLMRouter()
    router.openai_key = "sk-override"
    assert router.pick_model(LLMRequest(role="t", user="x")) == "gpt-4o-mini"
    provider, wire, _ = router._wire_model("gpt-4o-mini")
    assert (provider, wire) == ("openai", "gpt-4.1-mini")
    planner = llm.build_default_providers()[0]
    assert (planner.name, planner.model) == ("openai", "gpt-4.1-mini")


def test_default_model_keeps_router_tiers(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _keys(monkeypatch, anthropic="sk-a")
    router = LLMRouter()
    req = LLMRequest(role="t", user="x")
    assert router.pick_model(req) == "claude-haiku"
    assert router.pick_model(LLMRequest(role="t", user="x", expected_complexity="high")) == "claude-sonnet"
    assert router.pick_model(LLMRequest(role="t", user="x", risk_critical=True)) == "claude-opus"
    assert router._wire_model("claude-haiku") == ("anthropic", "claude-haiku-4-5-20251001", "")


def test_explicit_model_applies_to_every_tier(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _keys(monkeypatch, anthropic="sk-a")
    llm_settings.update({"provider": "anthropic", "model": "claude-opus-4-7"})
    router = LLMRouter()
    assert router._wire_model("claude-haiku")[1] == "claude-opus-4-7"
    assert router._wire_model("claude-sonnet")[1] == "claude-opus-4-7"


def test_compatible_endpoint_is_routed_by_the_router_too(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _keys(monkeypatch)
    llm_settings.update({"provider": "openai_compatible", "base_url": "http://localhost:11434/v1", "model": "llama3.1"})
    router = LLMRouter()
    assert router.pick_model(LLMRequest(role="t", user="x")) == COMPATIBLE_TOKEN
    assert router._wire_model(COMPATIBLE_TOKEN) == ("openai_compatible", "llama3.1", "http://localhost:11434/v1")
    assert [p.name for p in llm.build_default_providers()] == ["openai_compatible"]


def test_no_keys_and_no_endpoint_means_no_provider_in_either_path(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _keys(monkeypatch)
    router = LLMRouter()
    assert llm.provider_choices() == []
    assert router.pick_model(LLMRequest(role="t", user="x")) == "no-llm"
    assert llm.build_default_providers() == []


def test_router_key_overrides_are_used_in_the_shared_list(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _keys(monkeypatch)
    router = LLMRouter()
    router.anthropic_key = "sk-explicit"
    choices = router._choices()
    assert [c.name for c in choices] == ["anthropic"]
    assert choices[0].key == "sk-explicit"
