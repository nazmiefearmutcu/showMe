"""LLM access and decision parsing for Alpha Arena.

Each agent names a provider (anthropic or openai), a model and a prompt. The
key is read from the environment variable of that provider, the same variables
``showme.llm`` uses; nothing is stored by the arena. A missing key blocks that
agent with a visible reason instead of pretending it traded.

The model must answer with target weights as JSON. Anything else is recorded as
an invalid decision and the agent keeps its book unchanged for that round.
"""

from __future__ import annotations

import json
import math
import os
import re
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Iterable

import httpx

PROVIDER_KEY_ENV: dict[str, str] = {
    "anthropic": "ANTHROPIC_API_KEY",
    "openai": "OPENAI_API_KEY",
}
DEFAULT_MODELS: dict[str, str] = {
    "anthropic": "claude-haiku-4-5",
    "openai": "gpt-4o-mini",
}
ANTHROPIC_URL = "https://api.anthropic.com/v1/messages"
OPENAI_URL = "https://api.openai.com/v1/chat/completions"
MAX_OUTPUT_TOKENS = 700
MAX_PROMPT_CHARS = 2000
MAX_RATIONALE_CHARS = 500

RULES = (
    "You are one agent in a paper-trading competition. No real orders are placed. "
    "Each round you receive a market snapshot and your current paper book. "
    "Reply with ONLY a JSON object of this exact shape and nothing else: "
    '{"targets":[{"symbol":"<SYMBOL FROM THE SNAPSHOT>","weight":<number between -1 and 1>}],'
    '"rationale":"<one or two sentences>"}. '
    "weight is the target position as a fraction of your current paper equity; "
    "positive is long, negative is short, 0 or omitted symbols mean flat. "
    "The absolute weights must sum to at most 1. An empty targets list means move to cash."
)


class LlmCallError(RuntimeError):
    """The provider call failed. Messages never contain the API key."""


@dataclass(frozen=True)
class LlmReply:
    text: str
    input_tokens: int = 0
    output_tokens: int = 0


@dataclass
class Decision:
    ok: bool
    targets: dict[str, float] = field(default_factory=dict)
    rationale: str = ""
    error: str | None = None


def api_key_for(provider: str) -> str | None:
    env = PROVIDER_KEY_ENV.get(provider)
    if not env:
        return None
    value = os.environ.get(env, "").strip()
    return value or None


def build_prompt(agent_prompt: str, snapshot: dict[str, Any], book: dict[str, Any]) -> tuple[str, str]:
    system = RULES
    custom = (agent_prompt or "").strip()[:MAX_PROMPT_CHARS]
    if custom:
        system = f"{custom}\n\n{RULES}"
    user = json.dumps({"market_snapshot": snapshot, "your_paper_book": book}, ensure_ascii=False, default=str)
    return system, user


async def call_model(
    provider: str,
    model: str,
    system: str,
    user: str,
    *,
    api_key: str,
    timeout: float = 30.0,
    transport: httpx.AsyncBaseTransport | None = None,
) -> LlmReply:
    if provider == "anthropic":
        url = ANTHROPIC_URL
        headers = {
            "x-api-key": api_key,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
        }
        body: dict[str, Any] = {
            "model": model,
            "max_tokens": MAX_OUTPUT_TOKENS,
            "system": system,
            "messages": [{"role": "user", "content": user}],
        }
    elif provider == "openai":
        url = OPENAI_URL
        headers = {"Authorization": f"Bearer {api_key}", "content-type": "application/json"}
        body = {
            "model": model,
            "max_tokens": MAX_OUTPUT_TOKENS,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
        }
    else:
        raise LlmCallError(f"unsupported provider '{provider}'")

    try:
        async with httpx.AsyncClient(timeout=timeout, transport=transport) as client:
            res = await client.post(url, headers=headers, json=body)
    except httpx.HTTPError as exc:  # network or timeout; never echo headers
        raise LlmCallError(f"{provider} request failed: {type(exc).__name__}") from exc
    if res.status_code >= 400:
        raise LlmCallError(f"{provider} returned HTTP {res.status_code}")
    try:
        data = res.json()
    except ValueError as exc:
        raise LlmCallError(f"{provider} returned a non-JSON body") from exc

    if provider == "anthropic":
        text = "".join(
            str(part.get("text", "")) for part in data.get("content", []) if isinstance(part, dict)
        )
        usage = data.get("usage") or {}
        return LlmReply(text, int(usage.get("input_tokens") or 0), int(usage.get("output_tokens") or 0))
    choices = data.get("choices") or []
    text = str(((choices[0] or {}).get("message") or {}).get("content") or "") if choices else ""
    usage = data.get("usage") or {}
    return LlmReply(text, int(usage.get("prompt_tokens") or 0), int(usage.get("completion_tokens") or 0))


_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)


def parse_targets(text: str, allowed: Iterable[str]) -> Decision:
    """Validate a model reply into target weights. Never raises."""
    allowed_set = {s.upper() for s in allowed}
    raw = _FENCE.sub("", (text or "").strip()).strip()
    start, end = raw.find("{"), raw.rfind("}")
    if start < 0 or end <= start:
        return Decision(ok=False, error="reply contains no JSON object")
    try:
        obj = json.loads(raw[start : end + 1])
    except json.JSONDecodeError:
        return Decision(ok=False, error="reply JSON does not parse")
    if not isinstance(obj, dict) or not isinstance(obj.get("targets"), list):
        return Decision(ok=False, error="reply must contain a targets list")

    targets: dict[str, float] = {}
    for item in obj["targets"]:
        if not isinstance(item, dict):
            return Decision(ok=False, error="each target must be an object")
        symbol = str(item.get("symbol", "")).strip().upper()
        if symbol not in allowed_set:
            return Decision(ok=False, error=f"symbol '{symbol or '?'}' is not in the competition")
        if symbol in targets:
            return Decision(ok=False, error=f"symbol '{symbol}' appears twice")
        try:
            weight = float(item.get("weight"))
        except (TypeError, ValueError):
            return Decision(ok=False, error=f"weight for '{symbol}' is not a number")
        if not math.isfinite(weight) or abs(weight) > 1.0:
            return Decision(ok=False, error=f"weight for '{symbol}' must be between -1 and 1")
        targets[symbol] = weight

    if sum(abs(w) for w in targets.values()) > 1.0 + 1e-9:
        return Decision(ok=False, error="absolute weights sum above 1")

    rationale = str(obj.get("rationale") or "").strip()[:MAX_RATIONALE_CHARS]
    return Decision(ok=True, targets={k: v for k, v in targets.items() if v != 0.0}, rationale=rationale)


LlmCaller = Callable[[str, str, str, str], Awaitable[LlmReply]]
"""(provider, model, system, user) -> LlmReply. Injected so tests never touch the network."""
