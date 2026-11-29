"""Keys saved in Preferences reach every consumer without a sidecar restart.

Covers the data adapters (LiveVaultKey), the OpenFIGI provider, and the
engine LLM router. The autouse conftest fixture gives each test an empty
in-memory vault, so nothing touches the developer's real credential store.
"""
from __future__ import annotations

import pytest

from showme import secret_store


@pytest.fixture(autouse=True)
def _no_env_keys(monkeypatch):
    for name in ("FINNHUB_API_KEY", "ALPHAVANTAGE_API_KEY", "COINGECKO_API_KEY",
                 "OPENFIGI_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"):
        monkeypatch.delenv(name, raising=False)


def test_finnhub_adapter_sees_key_saved_after_construction():
    from showme.engine.data_sources.equity.finnhub_adapter import FinnhubAdapter

    adapter = FinnhubAdapter()
    assert adapter.api_key == ""

    secret_store.save_key("finnhub", "vault-key-1234")

    assert adapter.api_key == "vault-key-1234"


def test_removing_saved_key_clears_adapter_key():
    from showme.engine.data_sources.equity.finnhub_adapter import FinnhubAdapter

    secret_store.save_key("finnhub", "vault-key-1234")
    adapter = FinnhubAdapter()
    assert adapter.api_key == "vault-key-1234"

    secret_store.delete_key("finnhub")

    assert adapter.api_key == ""


def test_environment_variable_wins_over_vault(monkeypatch):
    from showme.engine.data_sources.equity.alphavantage_adapter import AlphaVantageAdapter

    secret_store.save_key("alphavantage", "vault-key-1234")
    monkeypatch.setenv("ALPHAVANTAGE_API_KEY", "env-key-9999")

    assert AlphaVantageAdapter().api_key == "env-key-9999"


def test_explicit_assignment_overrides_lookup():
    from showme.engine.data_sources.equity.finnhub_adapter import FinnhubAdapter

    secret_store.save_key("finnhub", "vault-key-1234")
    adapter = FinnhubAdapter()
    adapter.api_key = "injected-5678"

    assert adapter.api_key == "injected-5678"


def test_coingecko_and_cryptocompare_read_their_catalog_keys():
    from showme.engine.data_sources.crypto.coingecko_adapter import CoinGeckoAdapter
    from showme.engine.data_sources.crypto.cryptocompare_adapter import CryptoCompareAdapter

    secret_store.save_key("coingecko", "cg-key-abcd")
    secret_store.save_key("cryptocompare", "cc-key-wxyz")

    assert CoinGeckoAdapter().api_key == "cg-key-abcd"
    assert CryptoCompareAdapter().api_key == "cc-key-wxyz"


def test_openfigi_provider_reads_saved_key():
    from showme.providers.openfigi import OpenFigiAdapter

    secret_store.save_key("openfigi", "figi-key-7777")
    adapter = OpenFigiAdapter()

    assert adapter._api_key() == "figi-key-7777"


def test_engine_router_uses_saved_keys_and_follows_changes():
    from showme.engine.agents.llm_router import LLMRouter

    router = LLMRouter()
    assert router.anthropic_key is None
    assert router.pick_model(_req()) == "no-llm"

    secret_store.save_key("anthropic", "sk-ant-vault-1111")

    assert router.anthropic_key == "sk-ant-vault-1111"
    assert router.pick_model(_req()) == "claude-haiku"


def test_engine_router_explicit_key_assignment_still_works():
    from showme.engine.agents.llm_router import LLMRouter

    router = LLMRouter()
    router.anthropic_key = "key-explicit"

    assert router.anthropic_key == "key-explicit"


def _req():
    from showme.engine.agents.llm_router import LLMRequest

    return LLMRequest(role="test", user="u")


def test_openai_test_call_uses_max_completion_tokens():
    import asyncio
    import json

    import httpx

    from showme import llm_providers

    secret_store.save_key("openai", "sk-openai-vault-2222")
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"choices": []})

    out = asyncio.run(llm_providers.test_connection(
        "openai", model="gpt-5-mini", transport=httpx.MockTransport(handler)))

    assert out["ok"] is True
    body = json.loads(seen[0].content)
    assert body["max_completion_tokens"] == 1
    assert "max_tokens" not in body


def test_openai_planner_call_uses_max_completion_tokens(monkeypatch):
    import asyncio
    import json

    import httpx

    from showme import llm

    seen: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content))
        return httpx.Response(200, json={"choices": [{"message": {"content": "{}"}}], "usage": {}})

    original = httpx.AsyncClient

    def _patched(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return original(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", _patched)
    asyncio.run(llm._openai_call({"model": "gpt-5-mini", "system": "s", "user": "u"},
                                 api_key="sk-openai-vault-2222", max_tokens=300))

    assert seen[0]["max_completion_tokens"] == 300
    assert "max_tokens" not in seen[0]


def _probe_transport(status: int, payload: dict):
    import httpx

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(status, json=payload)

    return httpx.MockTransport(handler)


@pytest.mark.parametrize(
    ("provider_id", "payload"),
    [
        ("etherscan", {"status": "0", "message": "NOTOK", "result": "Invalid API Key"}),
        ("cryptocompare", {"Response": "Error", "Message": "Your API key is invalid"}),
        ("alphavantage", {"Error Message": "the parameter apikey is invalid"}),
    ],
)
def test_probe_reports_provider_error_bodies_returned_with_http_200(provider_id, payload):
    import asyncio

    from showme import llm_providers

    secret_store.save_key(provider_id, "bad-key-0000")
    out = asyncio.run(llm_providers.probe_data_key(provider_id, transport=_probe_transport(200, payload)))

    assert out["ok"] is False
    assert out["error"] == "provider_error"
    assert "bad-key-0000" not in out["message"]


def test_probe_accepts_healthy_etherscan_body():
    import asyncio

    from showme import llm_providers

    secret_store.save_key("etherscan", "good-key-1111")
    out = asyncio.run(llm_providers.probe_data_key(
        "etherscan", transport=_probe_transport(200, {"status": "1", "message": "OK", "result": {"ethusd": "3000"}})))

    assert out["ok"] is True
