"""Provider probes for Preferences: list models and a one-call connection test.

Every function here makes at most one HTTP request per call, has a 20 s
deadline, and returns a result dict instead of raising for provider errors,
so the UI can show the exact failure. Keys are read from ``secret_store``
and are scrubbed from any error text before it leaves this module.
"""
from __future__ import annotations

import logging
import time
from datetime import datetime, timezone
from typing import Any

import httpx

from . import secret_store

LOG = logging.getLogger("showme.llm_providers")

_TIMEOUT_S = 20.0
_ANTHROPIC_BASE = "https://api.anthropic.com/v1"
_OPENAI_BASE = "https://api.openai.com/v1"
_OPENAI_MODEL_EXCLUDE = ("embedding", "whisper", "tts", "dall-e", "moderation", "transcribe", "realtime", "audio")

ProviderResult = dict[str, Any]


def _now_iso() -> str:
    return datetime.now(tz=timezone.utc).isoformat()


def _scrub(text: str, secrets: list[str]) -> str:
    out = text
    for s in secrets:
        if s:
            out = out.replace(s, "[redacted]")
    return out[:300]


def _http_error_text(resp: httpx.Response, secrets: list[str]) -> str:
    detail = ""
    try:
        body = resp.json()
        if isinstance(body, dict):
            err = body.get("error")
            if isinstance(err, dict):
                detail = str(err.get("message") or "")
            elif err:
                detail = str(err)
            detail = detail or str(body.get("message") or "")
    except ValueError:
        detail = resp.text[:200]
    label = {
        401: "unauthorized (key rejected)",
        402: "payment required (plan or quota does not cover this request)",
        403: "forbidden",
        404: "not found",
        429: "rate limited",
    }.get(resp.status_code, "request failed")
    message = f"HTTP {resp.status_code} {label}" + (f": {detail}" if detail else "")
    return _scrub(message, secrets)


def _client(transport: httpx.AsyncBaseTransport | None) -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=_TIMEOUT_S, transport=transport)


# A connection probe is one cheap request: it must answer quickly or say so.
_PROBE_TIMEOUT_S = 5.0


def _probe_client(transport: httpx.AsyncBaseTransport | None) -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=_PROBE_TIMEOUT_S, transport=transport)


def _redacted_probe_url(url: str, params: dict[str, str], key_param: str | None) -> str:
    """The probe URL as shown to the user: the key never appears, only a mask."""
    from urllib.parse import quote

    if not params:
        return url
    parts = []
    for k, v in params.items():
        value = "***" if k == key_param else quote(str(v), safe="")
        parts.append(f"{quote(str(k), safe='')}={value}")
    return f"{url}?{'&'.join(parts)}"


def _anthropic_headers(key: str) -> dict[str, str]:
    return {"x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json"}


def _bearer_headers(key: str | None) -> dict[str, str]:
    headers = {"content-type": "application/json"}
    if key:
        headers["authorization"] = f"Bearer {key}"
    return headers


def _compat_base(base_url: str) -> str:
    return base_url.rstrip("/")


def _key_for(provider: str) -> str | None:
    key, _source = secret_store.resolve_key(provider)
    return key


async def list_models(
    provider: str,
    *,
    base_url: str = "",
    transport: httpx.AsyncBaseTransport | None = None,
) -> ProviderResult:
    """Return ``{ok, models, as_of, error}``. Never raises for provider failures."""
    key = _key_for(provider)
    if provider in ("anthropic", "openai") and not key:
        return {"ok": False, "models": [], "as_of": None, "error": "no_key",
                "message": f"No {provider} key is saved or set in the environment."}
    if provider == "anthropic":
        url, headers = f"{_ANTHROPIC_BASE}/models", _anthropic_headers(key or "")
    elif provider == "openai":
        url, headers = f"{_OPENAI_BASE}/models", _bearer_headers(key)
    elif provider == "openai_compatible":
        if not base_url:
            return {"ok": False, "models": [], "as_of": None, "error": "no_base_url",
                    "message": "Set a base URL first (e.g. http://localhost:11434/v1)."}
        url, headers = f"{_compat_base(base_url)}/models", _bearer_headers(key)
    else:
        return {"ok": False, "models": [], "as_of": None, "error": "unknown_provider",
                "message": f"unknown provider: {provider}"}

    secrets = [key] if key else []
    try:
        async with _client(transport) as client:
            resp = await client.get(url, headers=headers)
    except httpx.HTTPError as exc:
        return {"ok": False, "models": [], "as_of": None, "error": "unreachable",
                "message": _scrub(f"could not reach provider: {type(exc).__name__}", secrets)}
    if resp.status_code >= 400:
        return {"ok": False, "models": [], "as_of": None, "error": "http_error",
                "message": _http_error_text(resp, secrets)}
    try:
        data = resp.json()
    except ValueError:
        return {"ok": False, "models": [], "as_of": None, "error": "bad_response",
                "message": "provider returned a non-JSON model list"}
    rows = data.get("data") if isinstance(data, dict) else None
    ids: list[str] = []
    for row in rows or []:
        if isinstance(row, dict) and isinstance(row.get("id"), str):
            ids.append(row["id"])
    if provider == "openai":
        ids = [m for m in ids if not any(tag in m.lower() for tag in _OPENAI_MODEL_EXCLUDE)]
    ids = sorted(set(ids))
    return {"ok": True, "models": ids, "as_of": _now_iso(), "error": None, "message": None}


async def test_connection(
    provider: str,
    *,
    model: str,
    base_url: str = "",
    transport: httpx.AsyncBaseTransport | None = None,
) -> ProviderResult:
    """One minimal completion (max 1 output token). Returns latency or the exact error."""
    key = _key_for(provider)
    if provider in ("anthropic", "openai") and not key:
        return {"ok": False, "latency_ms": None, "model": model, "error": "no_key",
                "message": f"No {provider} key is saved or set in the environment."}
    if not model:
        return {"ok": False, "latency_ms": None, "model": model, "error": "no_model",
                "message": "Choose a model before testing."}
    secrets = [key] if key else []
    if provider == "anthropic":
        url = f"{_ANTHROPIC_BASE}/messages"
        headers = _anthropic_headers(key or "")
        body: dict[str, Any] = {"model": model, "max_tokens": 1,
                                "messages": [{"role": "user", "content": "ping"}]}
    elif provider in ("openai", "openai_compatible"):
        if provider == "openai_compatible" and not base_url:
            return {"ok": False, "latency_ms": None, "model": model, "error": "no_base_url",
                    "message": "Set a base URL first (e.g. http://localhost:11434/v1)."}
        root = _OPENAI_BASE if provider == "openai" else _compat_base(base_url)
        url = f"{root}/chat/completions"
        headers = _bearer_headers(key)
        # api.openai.com takes max_completion_tokens (max_tokens is rejected by newer models).
        token_key = "max_completion_tokens" if provider == "openai" else "max_tokens"
        body = {"model": model, token_key: 1,
                "messages": [{"role": "user", "content": "ping"}]}
    else:
        return {"ok": False, "latency_ms": None, "model": model, "error": "unknown_provider",
                "message": f"unknown provider: {provider}"}

    started = time.monotonic()
    try:
        async with _client(transport) as client:
            resp = await client.post(url, headers=headers, json=body)
    except httpx.HTTPError as exc:
        return {"ok": False, "latency_ms": None, "model": model, "error": "unreachable",
                "message": _scrub(f"could not reach provider: {type(exc).__name__}", secrets)}
    latency = round((time.monotonic() - started) * 1000)
    if resp.status_code >= 400:
        return {"ok": False, "latency_ms": latency, "model": model, "error": "http_error",
                "message": _http_error_text(resp, secrets)}
    return {"ok": True, "latency_ms": latency, "model": model, "error": None, "message": None}


def _data_body_error(body: dict[str, Any]) -> str | None:
    """Return the provider's own error text when a 200 body reports a failure."""
    if "Error Message" in body or "error" in body:
        return str(body.get("Error Message") or body.get("error"))
    if str(body.get("Response", "")).lower() == "error":
        return str(body.get("Message") or "error")
    if str(body.get("status", "")) == "0" and str(body.get("message", "")).upper() == "NOTOK":
        return str(body.get("result") or "NOTOK")
    return None


async def probe_data_key(provider_id: str, *, transport: httpx.AsyncBaseTransport | None = None) -> ProviderResult:
    """One authenticated request for a data provider key, user-triggered only.

    The result always says what was asked (``redacted_url``, the key masked),
    how long the provider took (``latency_ms``) and the HTTP ``status`` when an
    answer came back (None for no answer). A key never appears in any message.
    """
    spec = secret_store.spec_for(provider_id)
    if spec is None or spec.kind != "data":
        return {"ok": False, "latency_ms": None, "http_status": None, "redacted_url": None,
                "error": "unknown_provider", "message": f"unknown data provider: {provider_id}"}
    key, _source = secret_store.resolve_key(provider_id)
    if not key:
        return {"ok": False, "latency_ms": None, "http_status": None, "redacted_url": None,
                "error": "no_key", "message": f"No {spec.label} key is saved or set in the environment."}
    if not spec.probe_url:
        return {"ok": False, "latency_ms": None, "http_status": None, "redacted_url": None,
                "error": "no_probe",
                "message": f"{spec.label} has no connection probe yet; the key is stored but not verified."}
    params = dict(spec.probe_params)
    headers: dict[str, str] = {}
    if spec.probe_key_param:
        params[spec.probe_key_param] = key
    if spec.probe_key_header:
        headers[spec.probe_key_header] = spec.probe_key_prefix + key
    secrets = [key]
    shown_url = _redacted_probe_url(spec.probe_url, params, spec.probe_key_param)
    started = time.monotonic()
    try:
        async with _probe_client(transport) as client:
            resp = await client.get(spec.probe_url, params=params, headers=headers)
    except httpx.TimeoutException:
        return {"ok": False, "latency_ms": None, "http_status": None, "redacted_url": shown_url,
                "error": "timeout",
                "message": f"no answer from {spec.label} within {_PROBE_TIMEOUT_S:g} s"}
    except httpx.HTTPError as exc:
        return {"ok": False, "latency_ms": None, "http_status": None, "redacted_url": shown_url,
                "error": "unreachable",
                "message": _scrub(f"could not reach {spec.label}: {type(exc).__name__}", secrets)}
    latency = round((time.monotonic() - started) * 1000)
    if resp.status_code >= 400:
        return {"ok": False, "latency_ms": latency, "http_status": resp.status_code,
                "redacted_url": shown_url, "error": "http_error",
                "message": _http_error_text(resp, secrets)}
    # Some providers (Alpha Vantage) answer 200 with an error body for bad keys.
    try:
        body = resp.json()
    except ValueError:
        body = None
    # Some providers answer 200 with an error body for a bad key: Alpha Vantage
    # ("Error Message"), CryptoCompare ("Response": "Error"), Etherscan
    # ("status": "0", "message": "NOTOK", result = "Invalid API Key").
    if isinstance(body, dict):
        failure = _data_body_error(body)
        if failure is not None:
            return {"ok": False, "latency_ms": latency, "http_status": resp.status_code,
                    "redacted_url": shown_url, "error": "provider_error",
                    "message": _scrub(failure, secrets)}
    return {"ok": True, "latency_ms": latency, "http_status": resp.status_code,
            "redacted_url": shown_url, "error": None, "message": None}


__all__ = ["list_models", "probe_data_key", "test_connection"]
