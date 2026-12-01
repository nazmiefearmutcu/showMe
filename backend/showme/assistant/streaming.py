"""Server-Sent Events framing and token streaming for LLM answers.

``sse_frame`` encodes one event. ``stream_anthropic_text`` and
``stream_openai_text`` read a provider's streaming response and yield
``("delta", text)`` for each text fragment and a final ``("usage", {...})``.
Both use the same provider keys and models as :mod:`showme.llm`; neither is
called from tests (they are tested by feeding canned SSE lines).
"""
from __future__ import annotations

import json
from collections.abc import AsyncIterator, Iterable
from typing import Any

ANTHROPIC_URL = "https://api.anthropic.com/v1/messages"
OPENAI_URL = "https://api.openai.com/v1/chat/completions"


def sse_frame(event: str, data: dict[str, Any]) -> str:
    """Encode one SSE event: ``event:`` line, single-line JSON ``data:`` line."""
    payload = json.dumps(data, ensure_ascii=False, default=str, separators=(",", ":"))
    return f"event: {event}\ndata: {payload}\n\n"


def parse_anthropic_line(line: str) -> tuple[str, Any] | None:
    """Map one Anthropic SSE data line to ``("delta"|"usage"|"error", value)``.

    Returns None for keep-alives, pings and events that carry no text or usage.
    """
    if not line.startswith("data:"):
        return None
    raw = line[5:].strip()
    if not raw or raw == "[DONE]":
        return None
    try:
        obj = json.loads(raw)
    except json.JSONDecodeError:
        return None
    kind = obj.get("type")
    if kind == "content_block_delta":
        delta = obj.get("delta") or {}
        if delta.get("type") == "text_delta" and isinstance(delta.get("text"), str):
            return ("delta", delta["text"])
        return None
    if kind == "message_start":
        usage = (obj.get("message") or {}).get("usage") or {}
        return ("usage", {"input_tokens": int(usage.get("input_tokens") or 0), "output_tokens": 0})
    if kind == "message_delta":
        usage = obj.get("usage") or {}
        return ("usage", {"input_tokens": 0, "output_tokens": int(usage.get("output_tokens") or 0)})
    if kind == "error":
        message = (obj.get("error") or {}).get("message") or "provider error"
        return ("error", str(message))
    return None


def parse_openai_line(line: str) -> tuple[str, Any] | None:
    """Map one OpenAI chat-completions SSE data line to ``("delta"|"usage", value)``."""
    if not line.startswith("data:"):
        return None
    raw = line[5:].strip()
    if not raw or raw == "[DONE]":
        return None
    try:
        obj = json.loads(raw)
    except json.JSONDecodeError:
        return None
    usage = obj.get("usage")
    if isinstance(usage, dict):
        return ("usage", {
            "input_tokens": int(usage.get("prompt_tokens") or 0),
            "output_tokens": int(usage.get("completion_tokens") or 0),
        })
    choices = obj.get("choices") or []
    if choices and isinstance(choices[0], dict):
        content = (choices[0].get("delta") or {}).get("content")
        if isinstance(content, str) and content:
            return ("delta", content)
    return None


async def stream_anthropic_text(
    *,
    api_key: str,
    model: str,
    system: str,
    user: str,
    timeout_s: float = 60.0,
    max_tokens: int = 700,
) -> AsyncIterator[tuple[str, Any]]:
    """Stream a text answer from the Anthropic Messages API."""
    import httpx  # type: ignore

    if not api_key:
        raise RuntimeError("ANTHROPIC_API_KEY missing")
    headers = {
        "x-api-key": api_key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
    }
    body = {
        "model": model,
        "max_tokens": max_tokens,
        "stream": True,
        "system": system,
        "messages": [{"role": "user", "content": user}],
    }
    async with httpx.AsyncClient(timeout=timeout_s) as client:
        async with client.stream("POST", ANTHROPIC_URL, headers=headers, json=body) as res:
            res.raise_for_status()
            async for line in res.aiter_lines():
                parsed = parse_anthropic_line(line)
                if parsed is None:
                    continue
                if parsed[0] == "error":
                    raise RuntimeError(str(parsed[1]))
                yield parsed


async def stream_openai_text(
    *,
    api_key: str,
    model: str,
    system: str,
    user: str,
    timeout_s: float = 60.0,
    max_tokens: int = 700,
) -> AsyncIterator[tuple[str, Any]]:
    """Stream a text answer from OpenAI chat completions."""
    import httpx  # type: ignore

    if not api_key:
        raise RuntimeError("OPENAI_API_KEY missing")
    headers = {"authorization": f"Bearer {api_key}", "content-type": "application/json"}
    body = {
        "model": model,
        "max_tokens": max_tokens,
        "stream": True,
        "stream_options": {"include_usage": True},
        "temperature": 0,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ],
    }
    async with httpx.AsyncClient(timeout=timeout_s) as client:
        async with client.stream("POST", OPENAI_URL, headers=headers, json=body) as res:
            res.raise_for_status()
            async for line in res.aiter_lines():
                parsed = parse_openai_line(line)
                if parsed is not None:
                    yield parsed


def word_chunks(text: str, size: int = 6) -> Iterable[str]:
    """Split a finished answer into small pieces for deterministic streaming."""
    words = text.split(" ")
    for i in range(0, len(words), size):
        piece = " ".join(words[i:i + size])
        yield piece + (" " if i + size < len(words) else "")


__all__ = [
    "parse_anthropic_line",
    "parse_openai_line",
    "sse_frame",
    "stream_anthropic_text",
    "stream_openai_text",
    "word_chunks",
]
