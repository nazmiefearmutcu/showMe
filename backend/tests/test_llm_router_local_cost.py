"""A compatible endpoint on this machine (Ollama, LM Studio) is not charged against the daily cap."""

from __future__ import annotations

from showme.engine.agents import llm_router as router_mod


def test_local_compatible_endpoints_are_free():
    for base in ("http://localhost:11434/v1", "http://127.0.0.1:1234/v1", "http://[::1]:8080/v1",
                 "http://ollama.localhost:11434"):
        assert router_mod._call_cost("openai_compatible", "llama3", base, 1_000_000, 1_000_000) == 0.0


def test_remote_compatible_endpoints_keep_the_conservative_estimate():
    cost = router_mod._call_cost("openai_compatible", "some-model", "https://api.example.com/v1", 1_000_000, 0)
    assert cost == 3.0  # unknown model: the high default input price, never an undercharge


def test_hosted_providers_are_priced_as_before():
    from showme.llm import cost_for

    assert router_mod._call_cost("openai", "gpt-4o-mini", "", 1000, 500) == cost_for("openai", "gpt-4o-mini", 1000, 500)
