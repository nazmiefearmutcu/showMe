"""Alpha Arena model access: reply parsing, provider transport and error hygiene.

The transport is an httpx MockTransport, so nothing reaches the network.
"""
from __future__ import annotations

import asyncio
import json

import httpx
import pytest

from showme.engine.functions.quant import arena_llm as llm


def test_parse_accepts_fenced_json_and_keeps_weights():
    text = '```json\n{"targets":[{"symbol":"btc-usd","weight":0.6},{"symbol":"ETH-USD","weight":-0.2}],"rationale":"momentum"}\n```'
    d = llm.parse_targets(text, ["BTC-USD", "ETH-USD"])
    assert d.ok
    assert d.targets == {"BTC-USD": 0.6, "ETH-USD": -0.2}
    assert d.rationale == "momentum"


def test_empty_targets_mean_flat():
    d = llm.parse_targets('{"targets": [], "rationale": "cash"}', ["BTC-USD"])
    assert d.ok and d.targets == {}


@pytest.mark.parametrize(
    "text, fragment",
    [
        ("I think you should buy", "no JSON object"),
        ('{"targets": "BTC"}', "targets list"),
        ('{"targets":[{"symbol":"DOGE-USD","weight":0.1}]}', "not in the competition"),
        ('{"targets":[{"symbol":"BTC-USD","weight":1.5}]}', "between -1 and 1"),
        ('{"targets":[{"symbol":"BTC-USD","weight":"lots"}]}', "not a number"),
        ('{"targets":[{"symbol":"BTC-USD","weight":0.7},{"symbol":"ETH-USD","weight":0.7}]}', "sum above 1"),
        ('{"targets":[{"symbol":"BTC-USD","weight":0.1},{"symbol":"BTC-USD","weight":0.1}]}', "appears twice"),
    ],
)
def test_invalid_replies_are_named_not_traded(text, fragment):
    d = llm.parse_targets(text, ["BTC-USD", "ETH-USD"])
    assert not d.ok
    assert fragment in (d.error or "")
    assert d.targets == {}


def test_prompt_puts_agent_text_before_fixed_rules_and_carries_snapshot():
    system, user = llm.build_prompt("Trend only", {"symbols": {"BTC-USD": {"last_close": 1.0}}}, {"equity": 10.0})
    assert system.startswith("Trend only")
    assert "JSON object" in system
    payload = json.loads(user)
    assert payload["your_paper_book"]["equity"] == 10.0


def _mock(handler_store: list, body: dict, status: int = 200):
    def handler(request: httpx.Request) -> httpx.Response:
        handler_store.append(request)
        return httpx.Response(status, json=body)

    return httpx.MockTransport(handler)


def test_anthropic_request_shape_and_usage_parsing():
    seen: list = []
    transport = _mock(
        seen,
        {"content": [{"type": "text", "text": '{"targets": []}'}], "usage": {"input_tokens": 120, "output_tokens": 9}},
    )
    reply = asyncio.run(
        llm.call_model("anthropic", "claude-haiku-4-5", "sys", "usr", api_key="k-test", transport=transport)
    )
    assert reply.input_tokens == 120 and reply.output_tokens == 9
    req = seen[0]
    assert req.headers["x-api-key"] == "k-test"
    body = json.loads(req.content)
    assert body["system"] == "sys"
    assert body["max_tokens"] == llm.MAX_OUTPUT_TOKENS


def test_openai_request_shape_and_usage_parsing():
    seen: list = []
    transport = _mock(
        seen,
        {"choices": [{"message": {"content": '{"targets": []}'}}], "usage": {"prompt_tokens": 50, "completion_tokens": 4}},
    )
    reply = asyncio.run(llm.call_model("openai", "gpt-4o-mini", "sys", "usr", api_key="k-test", transport=transport))
    assert reply.text == '{"targets": []}'
    assert reply.input_tokens == 50 and reply.output_tokens == 4
    assert seen[0].headers["authorization"] == "Bearer k-test"


def test_http_error_message_never_contains_the_key():
    transport = _mock([], {"error": "bad"}, status=401)
    with pytest.raises(llm.LlmCallError) as info:
        asyncio.run(llm.call_model("openai", "gpt-4o-mini", "s", "u", api_key="sk-secret-123", transport=transport))
    assert "401" in str(info.value)
    assert "sk-secret-123" not in str(info.value)


def test_unknown_provider_is_refused():
    with pytest.raises(llm.LlmCallError):
        asyncio.run(llm.call_model("nobody", "m", "s", "u", api_key="x"))


def test_api_key_comes_from_provider_env(monkeypatch):
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    assert llm.api_key_for("openai") is None
    monkeypatch.setenv("OPENAI_API_KEY", "  ")
    assert llm.api_key_for("openai") is None
    monkeypatch.setenv("OPENAI_API_KEY", "k-test")
    assert llm.api_key_for("openai") == "k-test"
