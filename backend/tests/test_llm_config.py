"""Preferences LLM + API-key config: settings, vault, provider probes, planner wiring.

No test touches the network: provider HTTP goes through ``httpx.MockTransport``
and the OS vault is replaced by an in-memory fake (see conftest).
"""
from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest

from showme import llm, llm_providers, llm_settings, secret_store
from showme.secret_store import SecretStoreError


# ── settings ──────────────────────────────────────────────────────────────


def test_validate_defaults_and_model_fallback() -> None:
    s = llm_settings.validate({"provider": "openai"})
    assert s.provider == "openai"
    assert s.model == "gpt-4o-mini"
    assert s.base_url == ""


def test_validate_rejects_unknown_provider() -> None:
    with pytest.raises(llm_settings.LlmSettingsError, match="unknown provider"):
        llm_settings.validate({"provider": "mistral"})


@pytest.mark.parametrize(
    "patch, message",
    [
        ({"temperature": 2.5}, "temperature"),
        ({"max_tokens": 0}, "max tokens"),
        ({"max_tokens": 9000}, "max tokens"),
        ({"daily_cap_usd": -1}, "daily cap"),
        ({"temperature": "warm"}, "must be numbers"),
        ({"system_prompt": "x" * 2001}, "system prompt"),
    ],
)
def test_validate_rejects_out_of_range(patch: dict, message: str) -> None:
    with pytest.raises(llm_settings.LlmSettingsError, match=message):
        llm_settings.validate(patch)


def test_compatible_endpoint_needs_http_base_url_and_model() -> None:
    with pytest.raises(llm_settings.LlmSettingsError, match="base URL"):
        llm_settings.validate({"provider": "openai_compatible", "base_url": "localhost:11434", "model": "m"})
    with pytest.raises(llm_settings.LlmSettingsError, match="choose a model"):
        llm_settings.validate({"provider": "openai_compatible", "base_url": "http://localhost:11434/v1/"})
    ok = llm_settings.validate({"provider": "openai_compatible", "base_url": "http://localhost:11434/v1/", "model": "llama3"})
    assert ok.base_url == "http://localhost:11434/v1"


def test_base_url_is_dropped_for_hosted_providers() -> None:
    s = llm_settings.validate({"provider": "anthropic", "base_url": "http://evil.example"})
    assert s.base_url == ""


def test_save_load_round_trip_and_corrupt_file_falls_back(tmp_path: Path) -> None:
    path = tmp_path / "llm_settings.json"
    saved = llm_settings.update({"provider": "openai", "temperature": 0.4, "daily_cap_usd": 2.5}, path=path)
    assert llm_settings.load(path) == saved
    path.write_text("{not json", encoding="utf-8")
    assert llm_settings.load(path) == llm_settings.LlmSettings()


def test_update_merges_over_saved_values(tmp_path: Path) -> None:
    path = tmp_path / "s.json"
    llm_settings.update({"provider": "openai", "temperature": 0.7}, path=path)
    merged = llm_settings.update({"max_tokens": 256}, path=path)
    assert merged.provider == "openai"
    assert merged.temperature == 0.7
    assert merged.max_tokens == 256


# ── vault and key resolution ─────────────────────────────────────────────


def test_env_key_wins_over_vault(monkeypatch: pytest.MonkeyPatch) -> None:
    secret_store.save_key("fred", "vault-key-1234")
    monkeypatch.setenv("FRED_API_KEY", "env-key-9999")
    assert secret_store.resolve_key("fred") == ("env-key-9999", "environment")
    assert secret_store.resolve_env("FRED_API_KEY") == "env-key-9999"


def test_vault_key_used_when_env_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("FRED_API_KEY", raising=False)
    secret_store.save_key("fred", "vault-key-1234")
    assert secret_store.resolve_key("fred") == ("vault-key-1234", "keychain")
    assert secret_store.resolve_env("FRED_API_KEY") == "vault-key-1234"


def test_status_masks_key_and_never_returns_raw_value(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("FINNHUB_API_KEY", raising=False)
    secret_store.save_key("finnhub", "abcdefgh-SECRET-wxyz")
    status = secret_store.key_status("finnhub")
    assert status["configured"] is True
    assert status["source"] == "keychain"
    assert status["masked"] == "••••wxyz"
    assert "SECRET" not in json.dumps(status)


def test_save_key_rejects_blank_and_whitespace_values() -> None:
    with pytest.raises(ValueError):
        secret_store.save_key("fred", "   ")
    with pytest.raises(ValueError):
        secret_store.save_key("fred", "two words")


def test_unknown_provider_id_is_rejected() -> None:
    with pytest.raises(KeyError):
        secret_store.save_key("not_a_provider", "abc")
    assert secret_store.spec_for("not_a_provider") is None


def test_vault_error_is_reported_not_raised_for_status(monkeypatch: pytest.MonkeyPatch) -> None:
    class _Broken:
        def get(self, account: str) -> str | None:
            raise SecretStoreError("OS vault read failed: NoKeyringError")

        def set(self, account: str, value: str) -> None:
            raise SecretStoreError("write failed")

        def delete(self, account: str) -> bool:
            raise SecretStoreError("delete failed")

    secret_store.set_vault_for_tests(_Broken())
    try:
        monkeypatch.delenv("FRED_API_KEY", raising=False)
        status = secret_store.key_status("fred")
        assert status["configured"] is False
        assert status["vault_error"] and "NoKeyringError" in status["vault_error"]
        assert secret_store.resolve_env("FRED_API_KEY") == ""
    finally:
        secret_store.set_vault_for_tests(None)


# ── planner wiring ───────────────────────────────────────────────────────


@pytest.fixture(autouse=True)
def _fresh_llm_settings_file():
    """The suite shares one SHOWME_HOME; drop saved LLM settings before each test."""
    path = llm_settings.default_settings_path()
    path.unlink(missing_ok=True)
    yield
    path.unlink(missing_ok=True)


def _clear_llm_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "SHOWME_LLM_HAIKU_MODEL",
                 "SHOWME_LLM_OPENAI_MODEL", "SHOWME_LLM_DAILY_USD"):
        monkeypatch.delenv(name, raising=False)


def test_build_providers_uses_vault_key_and_active_provider_first(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _clear_llm_env(monkeypatch)
    llm_settings.update({"provider": "openai", "model": "gpt-4.1-mini", "system_prompt": "Be terse."})
    secret_store.save_key("openai", "sk-vault-0001")
    secret_store.save_key("anthropic", "sk-ant-vault-0002")
    providers = llm.build_default_providers()
    assert [p.name for p in providers] == ["openai", "anthropic"]
    assert providers[0].model == "gpt-4.1-mini"
    assert providers[0].system_suffix == "Be terse."
    assert providers[1].model == "claude-haiku-4-5"


def test_build_providers_adds_compatible_endpoint_without_key(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_llm_env(monkeypatch)
    llm_settings.update({"provider": "openai_compatible", "base_url": "http://localhost:11434/v1", "model": "llama3.1"})
    providers = llm.build_default_providers()
    assert [p.name for p in providers] == ["openai_compatible"]
    assert providers[0].model == "llama3.1"


def test_build_providers_empty_without_any_key(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_llm_env(monkeypatch)
    assert llm.build_default_providers() == []


def test_daily_cap_env_wins_over_saved_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_llm_env(monkeypatch)
    llm_settings.update({"daily_cap_usd": 3.0})
    assert llm.daily_cap_usd() == 3.0
    monkeypatch.setenv("SHOWME_LLM_DAILY_USD", "0.5")
    assert llm.daily_cap_usd() == 0.5


def test_openai_call_sends_key_and_settings_to_compatible_endpoint() -> None:
    import asyncio

    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        seen["auth"] = request.headers.get("authorization")
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, json={"choices": [{"message": {"content": "{}"}}],
                                          "usage": {"prompt_tokens": 3, "completion_tokens": 1}})

    async def _run() -> dict:
        original = httpx.AsyncClient

        def _patched(*args, **kwargs):
            kwargs["transport"] = httpx.MockTransport(handler)
            return original(*args, **kwargs)

        import unittest.mock as mock
        with mock.patch("httpx.AsyncClient", _patched):
            return await llm._openai_call(
                {"model": "llama3.1", "system": "s", "user": "u"},
                api_key="", base_url="http://localhost:11434/v1/chat/completions",
                json_mode=False, temperature=0.2, max_tokens=64,
            )

    out = asyncio.run(_run())
    assert out["plan_json"] == "{}"
    assert seen["url"] == "http://localhost:11434/v1/chat/completions"
    assert seen["auth"] is None
    assert "response_format" not in seen["body"]
    assert seen["body"]["max_tokens"] == 64
    assert seen["body"]["temperature"] == 0.2


# ── provider probes (mocked transport) ───────────────────────────────────


def _transport(status: int, payload: dict | str, seen: list[httpx.Request] | None = None) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(request)
        if isinstance(payload, str):
            return httpx.Response(status, text=payload)
        return httpx.Response(status, json=payload)

    return httpx.MockTransport(handler)


def test_list_models_without_key_makes_no_request(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio

    _clear_llm_env(monkeypatch)
    seen: list[httpx.Request] = []
    out = asyncio.run(llm_providers.list_models("anthropic", transport=_transport(200, {"data": []}, seen)))
    assert out["ok"] is False
    assert out["error"] == "no_key"
    assert seen == []


def test_list_models_returns_sorted_ids_and_filters_openai_non_chat(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio

    _clear_llm_env(monkeypatch)
    secret_store.save_key("openai", "sk-test-0003")
    payload = {"data": [{"id": "gpt-4o-mini"}, {"id": "text-embedding-3-small"},
                        {"id": "whisper-1"}, {"id": "gpt-4.1"}]}
    out = asyncio.run(llm_providers.list_models("openai", transport=_transport(200, payload)))
    assert out["ok"] is True
    assert out["models"] == ["gpt-4.1", "gpt-4o-mini"]
    assert out["as_of"]


def test_list_models_error_text_is_scrubbed_of_key(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio

    _clear_llm_env(monkeypatch)
    secret_store.save_key("anthropic", "sk-ant-LEAKME-7777")
    payload = {"error": {"message": "invalid x-api-key sk-ant-LEAKME-7777"}}
    out = asyncio.run(llm_providers.list_models("anthropic", transport=_transport(401, payload)))
    assert out["ok"] is False
    assert out["error"] == "http_error"
    assert "401" in out["message"]
    assert "LEAKME" not in out["message"]
    assert "[redacted]" in out["message"]


def test_test_connection_reports_latency_on_success(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio

    _clear_llm_env(monkeypatch)
    secret_store.save_key("anthropic", "sk-ant-ok-0004")
    seen: list[httpx.Request] = []
    out = asyncio.run(llm_providers.test_connection(
        "anthropic", model="claude-haiku-4-5", transport=_transport(200, {"content": []}, seen)))
    assert out["ok"] is True
    assert isinstance(out["latency_ms"], int)
    assert len(seen) == 1
    body = json.loads(seen[0].content)
    assert body["max_tokens"] == 1
    assert seen[0].headers["x-api-key"] == "sk-ant-ok-0004"


def test_test_connection_reports_exact_provider_error(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio

    _clear_llm_env(monkeypatch)
    secret_store.save_key("openai", "sk-bad-0005")
    out = asyncio.run(llm_providers.test_connection(
        "openai", model="gpt-4o-mini",
        transport=_transport(429, {"error": {"message": "Rate limit reached"}})))
    assert out["ok"] is False
    assert out["latency_ms"] is not None
    assert out["message"] == "HTTP 429 rate limited: Rate limit reached"


def test_test_connection_unreachable_is_reported(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio

    _clear_llm_env(monkeypatch)
    secret_store.save_key("openai", "sk-net-0006")

    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    out = asyncio.run(llm_providers.test_connection(
        "openai", model="gpt-4o-mini", transport=httpx.MockTransport(boom)))
    assert out["ok"] is False
    assert out["error"] == "unreachable"
    assert "ConnectError" in out["message"]


def test_probe_data_key_uses_query_param_and_detects_alpha_vantage_error(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio

    monkeypatch.delenv("ALPHAVANTAGE_API_KEY", raising=False)
    secret_store.save_key("alphavantage", "av-key-0007")
    seen: list[httpx.Request] = []
    out = asyncio.run(llm_providers.probe_data_key(
        "alphavantage", transport=_transport(200, {"Error Message": "Invalid API key av-key-0007"}, seen)))
    assert seen[0].url.params["apikey"] == "av-key-0007"
    assert out["ok"] is False
    assert out["error"] == "provider_error"
    assert "av-key-0007" not in out["message"]


def test_probe_data_key_without_key_or_probe(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio

    monkeypatch.delenv("OPENFIGI_API_KEY", raising=False)
    no_key = asyncio.run(llm_providers.probe_data_key("fred", transport=_transport(200, {})))
    assert no_key["error"] == "no_key"
    secret_store.save_key("openfigi", "figi-key-0008")
    no_probe = asyncio.run(llm_providers.probe_data_key("openfigi", transport=_transport(200, {})))
    assert no_probe["error"] == "no_probe"


def test_adapter_reads_vault_key(monkeypatch: pytest.MonkeyPatch) -> None:
    from showme.engine.data_sources.macro.fred_adapter import FREDAdapter

    monkeypatch.delenv("FRED_API_KEY", raising=False)
    secret_store.save_key("fred", "fred-vault-0009")
    adapter = FREDAdapter()
    assert adapter.api_key == "fred-vault-0009"
