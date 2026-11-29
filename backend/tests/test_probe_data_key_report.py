"""User-triggered data key test: the result says what was asked (redacted
URL), how long it took, the HTTP status, and names timeouts and quota errors.
The key never appears in any field. Network is mocked with httpx transports."""

from __future__ import annotations

import asyncio

import httpx
import pytest

from showme import llm_providers, secret_store

KEY = "fred-key-7731"


@pytest.fixture(autouse=True)
def _isolated_keys(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.delenv("FRED_API_KEY", raising=False)
    secret_store.save_key("fred", KEY)


def _probe(transport: httpx.AsyncBaseTransport):
    return asyncio.run(llm_providers.probe_data_key("fred", transport=transport))


def _respond(status: int, payload: dict | None = None) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(status, json=payload if payload is not None else {})

    return httpx.MockTransport(handler)


def test_success_reports_status_latency_and_a_redacted_url():
    out = _probe(_respond(200, {"seriess": []}))
    assert out["ok"] is True
    assert out["http_status"] == 200
    assert isinstance(out["latency_ms"], int)
    assert out["redacted_url"] is not None
    assert "api_key=***" in out["redacted_url"]
    assert KEY not in repr(out)


def test_quota_error_is_named_and_key_free():
    out = _probe(_respond(402, {"error_message": f"plan limit for {KEY}"}))
    assert out["ok"] is False
    assert out["http_status"] == 402
    assert out["error"] == "http_error"
    assert "payment required" in out["message"]
    assert KEY not in repr(out)


def test_rejected_key_is_named():
    out = _probe(_respond(401, {"error_message": "bad key"}))
    assert out["http_status"] == 401
    assert "key rejected" in out["message"]


def test_timeout_is_its_own_kind_with_the_five_second_limit():
    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=request)

    out = _probe(httpx.MockTransport(boom))
    assert out["ok"] is False
    assert out["error"] == "timeout"
    assert out["http_status"] is None
    assert out["latency_ms"] is None
    assert "within 5 s" in out["message"]
    assert KEY not in repr(out)


def test_unreachable_host_keeps_no_http_status():
    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    out = _probe(httpx.MockTransport(boom))
    assert out["error"] == "unreachable"
    assert out["http_status"] is None
    assert KEY not in repr(out)


def test_probe_timeout_is_five_seconds():
    assert llm_providers._PROBE_TIMEOUT_S == 5.0


def test_redacted_url_masks_only_the_key_parameter():
    url = llm_providers._redacted_probe_url(
        "https://example.test/x", {"series_id": "GDP", "api_key": KEY}, "api_key"
    )
    assert url == "https://example.test/x?series_id=GDP&api_key=***"
    assert KEY not in url
