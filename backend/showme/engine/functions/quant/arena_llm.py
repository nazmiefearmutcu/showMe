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
    '{"actions":[{"symbol":"<SYMBOL FROM THE SNAPSHOT>","action":"hold"|"buy"|"sell",'
    '"size":<number from 0 to 1, required for buy and sell>,"stop":<positive price or null>}],'
    '"rationale":"<one or two sentences>"}. '
    "buy sets your long exposure in that symbol to size, a fraction of your current paper equity; "
    "sell sets short exposure to size; hold keeps the current position unchanged. "
    "stop is an optional protective exit price for that position: if the next hourly close is at or "
    "beyond it, the paper position is closed at the stop level. Omitted symbols are hold. "
    "The sizes of all actions must sum to at most 1 in absolute value, counting held positions you hold. "
    "An empty actions list means hold everything."
)

ACTION_NAMES = ("hold", "buy", "sell")
MAX_SIZE = 1.0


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
    # Action form only: symbols the agent chose to hold, protective stop prices by symbol,
    # and each symbol's validated action (action, size, stop) as the agent sent it.
    holds: set[str] = field(default_factory=set)
    stops: dict[str, float] = field(default_factory=dict)
    actions: dict[str, dict[str, Any]] = field(default_factory=dict)
    form: str = "targets"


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


def _action_size(raw: Any, symbol: str) -> float:
    if raw is None or raw == "":
        raise ValueError(f"size for '{symbol}' must be above 0 and at most 1")
    try:
        size = float(raw)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"size for '{symbol}' is not a number") from exc
    if not math.isfinite(size) or size <= 0.0 or size > MAX_SIZE:
        raise ValueError(f"size for '{symbol}' must be above 0 and at most 1")
    return size


def _action_stop(raw: Any, symbol: str) -> float | None:
    if raw is None or raw == "":
        return None
    try:
        stop = float(raw)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"stop for '{symbol}' is not a number") from exc
    if not math.isfinite(stop) or stop <= 0.0:
        raise ValueError(f"stop for '{symbol}' must be a positive price")
    return stop


def parse_decision(text: str, allowed: Iterable[str]) -> Decision:
    """Validate a model reply into a per-round decision. Never raises.

    Two forms are accepted. The action form ``{"actions": [...]}`` carries, per symbol,
    ``action`` (hold, buy or sell), ``size`` (a fraction of equity above 0 and at most 1,
    needed for buy and sell) and an optional ``stop`` price. buy means long exposure
    ``size``, sell means short exposure ``size``, hold keeps the position. The legacy
    ``{"targets": [...]}`` form is parsed by :func:`parse_targets` and is still accepted.
    """
    allowed_list = [str(s).strip().upper() for s in allowed]
    allowed_set = set(allowed_list)
    raw = _FENCE.sub("", (text or "").strip()).strip()
    start, end = raw.find("{"), raw.rfind("}")
    if start < 0 or end <= start:
        return Decision(ok=False, error="reply contains no JSON object", form="actions")
    try:
        obj = json.loads(raw[start : end + 1])
    except json.JSONDecodeError:
        return Decision(ok=False, error="reply JSON does not parse", form="actions")
    if not isinstance(obj, dict):
        return Decision(ok=False, error="reply must be a JSON object", form="actions")
    if "actions" not in obj:
        if isinstance(obj.get("targets"), list):
            return parse_targets(text, allowed_list)
        return Decision(ok=False, error="reply must contain an actions list", form="actions")
    if not isinstance(obj["actions"], list):
        return Decision(ok=False, error="actions must be a list", form="actions")

    rationale = str(obj.get("rationale") or "").strip()[:MAX_RATIONALE_CHARS]
    targets: dict[str, float] = {}
    holds: set[str] = set()
    stops: dict[str, float] = {}
    actions: dict[str, dict[str, Any]] = {}
    seen: set[str] = set()
    for item in obj["actions"]:
        if not isinstance(item, dict):
            return Decision(ok=False, error="each action must be an object", form="actions")
        symbol = str(item.get("symbol", "")).strip().upper()
        if symbol not in allowed_set:
            return Decision(ok=False, error=f"symbol '{symbol or '?'}' is not in the competition", form="actions")
        if symbol in seen:
            return Decision(ok=False, error=f"symbol '{symbol}' appears twice", form="actions")
        seen.add(symbol)
        action = str(item.get("action") or "").strip().lower()
        if action not in ACTION_NAMES:
            return Decision(
                ok=False, error=f"action for '{symbol}' must be hold, buy or sell", form="actions"
            )
        try:
            stop = _action_stop(item.get("stop"), symbol)
            if action == "hold":
                entry: dict[str, Any] = {"action": "hold", "size": None, "stop": stop}
                holds.add(symbol)
            else:
                size = _action_size(item.get("size"), symbol)
                signed = size if action == "buy" else -size
                targets[symbol] = signed
                entry = {"action": action, "size": size, "stop": stop}
        except ValueError as exc:
            return Decision(ok=False, error=str(exc), form="actions")
        if stop is not None:
            stops[symbol] = stop
        actions[symbol] = entry

    if sum(abs(w) for w in targets.values()) > 1.0 + 1e-9:
        return Decision(ok=False, error="absolute sizes sum above 1", form="actions")
    return Decision(
        ok=True,
        targets=targets,
        rationale=rationale,
        holds=holds,
        stops=stops,
        actions=actions,
        form="actions",
    )


LlmCaller = Callable[[str, str, str, str], Awaitable[LlmReply]]
"""(provider, model, system, user) -> LlmReply. Injected so tests never touch the network."""
