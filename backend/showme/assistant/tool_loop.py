"""Multi-step tool loop for the ASK assistant.

The model may call read-only showMe data functions by code, with parameters,
for up to ``max_steps`` rounds and within a wall-clock ``time_budget_s``. Each
call is recorded (code, params, status, rows, elapsed_ms) so the answer can cite
it and the UI can show the trace.

The loop is transport-agnostic: ``step`` performs one model turn and
``dispatch`` runs one function. Production wires the Anthropic Messages API and
the real function dispatcher; tests inject fakes. Tool results go back to the
model as quoted data, never as instructions, and every call passes the
destructive-tool gate in :mod:`showme.assistant.ask_policy` before it runs.
"""
from __future__ import annotations

import asyncio
import json
import os
import time
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass, field
from typing import Any

from .ask_policy import decide
from ..run_budget import BudgetExhausted, reserve_call
from .grounding import count_rows, utc_now_iso
from .guardrails import scan_tool_result

MAX_STEPS_DEFAULT = 6
MAX_TOOLS = 48
TIME_BUDGET_DEFAULT_S = 60.0
PER_CALL_TIMEOUT_S = 15.0
MAX_CALLS_PER_STEP = 4
MAX_TOOL_RESULT_CHARS = 6000
_ERROR_STATUSES = {"error", "unavailable", "provider_unavailable", "failed"}

StepFn = Callable[[list[dict[str, Any]], list[dict[str, Any]]], Awaitable[dict[str, Any]]]
DispatchFn = Callable[[str, dict[str, Any]], Awaitable[Any]]
EventFn = Callable[[dict[str, Any]], None]
PARAM_VALUE_CHARS = 200


def _params_for_trace(params: dict[str, Any]) -> dict[str, Any]:
    """Params as shown in the activity trace: values clipped so one call cannot bloat the stream."""
    out: dict[str, Any] = {}
    for key, value in list(params.items())[:12]:
        if isinstance(value, str) and len(value) > PARAM_VALUE_CHARS:
            value = value[:PARAM_VALUE_CHARS - 1] + "…"
        out[str(key)] = value
    return out


@dataclass
class ToolCallRecord:
    code: str
    params: dict[str, Any]
    status: str
    rows: int | None
    elapsed_ms: float | None
    as_of: str
    sources: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    payload: Any = None
    guard: dict[str, Any] | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "params": self.params,
            "status": self.status,
            "rows": self.rows,
            "elapsed_ms": self.elapsed_ms,
            "as_of": self.as_of,
            "sources": list(self.sources),
            "warnings": list(self.warnings[:6]),
            "guard": self.guard,
        }


@dataclass
class ToolLoopResult:
    text: str | None
    calls: list[ToolCallRecord]
    steps: int
    stop_reason: str  # final | max_steps | time_budget | step_error | budget
    input_tokens: int = 0
    output_tokens: int = 0
    error: str | None = None


def build_tools(
    entries: Iterable[Any],
    manifests: dict[str, Any] | None = None,
    max_tools: int = MAX_TOOLS,
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    """Build Anthropic-style tool definitions from callable function-index entries.

    Returns ``(tools, name_to_code)``. Only entries the gate allows are included,
    so the model is never offered a destructive function. The list is capped at
    ``max_tools`` (sorted by code) to bound the prompt size on every step.
    """
    tools: list[dict[str, Any]] = []
    name_to_code: dict[str, str] = {}
    ordered = sorted(entries, key=lambda e: str(getattr(e, "code", "") or ""))
    for entry in ordered:
        if len(tools) >= max_tools:
            break
        code = str(getattr(entry, "code", "") or "").upper()
        category = getattr(entry, "category", None)
        if not code or not decide(code, category).allowed:
            continue
        name = code.lower()
        properties: dict[str, Any] = {}
        required: list[str] = []
        manifest = (manifests or {}).get(code)
        for spec in getattr(manifest, "inputs", None) or []:
            control = getattr(spec, "control", "")
            control = str(getattr(control, "value", control))
            kind = "number" if control == "number" else "string"
            properties[spec.name] = {"type": kind, "description": str(spec.description)[:200]}
            if getattr(spec, "required", False):
                required.append(spec.name)
        schema: dict[str, Any] = {"type": "object", "properties": properties, "additionalProperties": True}
        if required:
            schema["required"] = required
        description = str(getattr(entry, "description", "") or getattr(entry, "name", code))[:300]
        tools.append({"name": name, "description": f"{code}: {description}", "input_schema": schema})
        name_to_code[name] = code
    return tools, name_to_code


def _status_of(payload: Any, rows: int | None) -> str:
    if isinstance(payload, dict):
        raw = str(payload.get("status") or "").lower()
        if raw in _ERROR_STATUSES:
            return "degraded"
    if rows == 0:
        return "empty"
    return "ok"


def _as_of_of(payload: Any) -> str:
    if isinstance(payload, dict):
        fetched = payload.get("fetched_at")
        if isinstance(fetched, str) and fetched:
            return fetched
    return utc_now_iso()


def _sources_of(payload: Any) -> list[str]:
    if isinstance(payload, dict) and isinstance(payload.get("sources"), list):
        return [str(s) for s in payload["sources"]][:6]
    return []


def _warnings_of(payload: Any) -> list[str]:
    if isinstance(payload, dict) and isinstance(payload.get("warnings"), list):
        return [str(w) for w in payload["warnings"]][:6]
    return []


def _tool_result_text(record: ToolCallRecord) -> str:
    body = {
        "code": record.code,
        "status": record.status,
        "rows": record.rows,
        "as_of": record.as_of,
        "data": record.payload,
    }
    text = json.dumps(body, ensure_ascii=False, default=str)
    return text[:MAX_TOOL_RESULT_CHARS]


def _blocked(name: str, reason: str) -> dict[str, Any]:
    return {"is_error": True, "content": json.dumps({"error": reason, "tool": name}, ensure_ascii=False)}


async def run_tool_loop(
    query: str,
    *,
    step: StepFn,
    dispatch: DispatchFn,
    tools: list[dict[str, Any]],
    name_to_code: dict[str, str],
    categories: dict[str, str | None] | None = None,
    max_steps: int = MAX_STEPS_DEFAULT,
    time_budget_s: float = TIME_BUDGET_DEFAULT_S,
    per_call_timeout_s: float = PER_CALL_TIMEOUT_S,
    clock: Callable[[], float] = time.monotonic,
    on_event: EventFn | None = None,
    estimate_step: Callable[[list[dict[str, Any]], list[dict[str, Any]]], float] | None = None,
    on_usage: Callable[[int, int], None] | None = None,
    on_unbilled: Callable[[float], None] | None = None,
) -> ToolLoopResult:
    """Run the model/tool loop until a final answer, a limit, or an error.

    ``on_event`` (optional) receives live activity while the loop runs:
    ``{"kind": "start", "seq", "code", "params", "started_at"}`` before each
    dispatched call and ``{"kind": "complete", "seq", "record"}`` after every
    call that is appended to ``calls`` (blocked calls included). ``seq`` is the
    1-based position in ``calls``. A faulty observer never breaks the loop.

    ``estimate_step`` (optional) prices one model turn before it is sent; the turn
    runs under that reservation of the bound run budget, and a turn that does not
    fit ends the loop with ``stop_reason="budget"`` and no model call. ``on_usage``
    receives each completed turn's input and output tokens so the caller can record
    its cost as the loop goes. ``on_unbilled`` receives the reserved estimate (USD) of a model
    turn that timed out: it was sent, so it may have been billed, and its real usage never arrived.
    """
    started = clock()
    messages: list[dict[str, Any]] = [{"role": "user", "content": query}]
    calls: list[ToolCallRecord] = []
    in_tok = 0
    out_tok = 0
    categories = categories or {}

    def _emit(event: dict[str, Any]) -> None:
        if on_event is None:
            return
        try:
            on_event(event)
        except Exception:  # noqa: BLE001 - observers are best effort
            pass

    def _record(record: ToolCallRecord) -> None:
        calls.append(record)
        _emit({"kind": "complete", "seq": len(calls), "record": record})

    for step_no in range(1, max_steps + 1):
        remaining = time_budget_s - (clock() - started)
        if remaining <= 0:
            return ToolLoopResult(None, calls, step_no - 1, "time_budget", in_tok, out_tok)
        estimate = estimate_step(messages, tools) if estimate_step is not None else 0.0
        try:
            with reserve_call(estimate):
                turn = await asyncio.wait_for(step(messages, tools), timeout=remaining)
        except BudgetExhausted as exc:
            return ToolLoopResult(None, calls, step_no - 1, "budget", in_tok, out_tok, error=str(exc))
        except asyncio.TimeoutError:
            # The turn was sent and may have been billed before the deadline: keep its reservation as the cost.
            if on_unbilled is not None and estimate > 0:
                try:
                    on_unbilled(estimate)
                except Exception:  # noqa: BLE001 - bookkeeping must not change the loop's answer
                    pass
            return ToolLoopResult(None, calls, step_no - 1, "time_budget", in_tok, out_tok)
        except Exception as exc:  # noqa: BLE001 - model faults end the loop, never the request
            # The turn was sent and may have been billed before it failed: keep its reservation as the cost.
            if on_unbilled is not None and estimate > 0:
                try:
                    on_unbilled(estimate)
                except Exception:  # noqa: BLE001 - bookkeeping must not change the loop's answer
                    pass
            return ToolLoopResult(None, calls, step_no - 1, "step_error", in_tok, out_tok,
                                  error=str(exc) or type(exc).__name__)
        turn_in = int(turn.get("input_tokens") or 0)
        turn_out = int(turn.get("output_tokens") or 0)
        in_tok += turn_in
        out_tok += turn_out
        if on_usage is not None and (turn_in or turn_out):
            try:
                on_usage(turn_in, turn_out)
            except Exception:  # noqa: BLE001 - bookkeeping must not end the answer
                pass
        tool_uses = [tu for tu in (turn.get("tool_uses") or []) if isinstance(tu, dict)]
        if not tool_uses:
            return ToolLoopResult(str(turn.get("text") or "").strip(), calls, step_no, "final", in_tok, out_tok)

        messages.append({"role": "assistant", "content": turn.get("assistant_content") or []})
        results: list[dict[str, Any]] = []
        for index, tu in enumerate(tool_uses):
            tool_id = str(tu.get("id") or f"tool_{step_no}_{index}")
            name = str(tu.get("name") or "")
            params = tu.get("input") if isinstance(tu.get("input"), dict) else {}
            code = name_to_code.get(name)
            if code is None:
                results.append({"type": "tool_result", "tool_use_id": tool_id,
                                **_blocked(name, "unknown or non-callable tool")})
                continue
            gate = decide(code, categories.get(code))
            if not gate.allowed:
                results.append({"type": "tool_result", "tool_use_id": tool_id,
                                **_blocked(name, gate.reason)})
                _record(ToolCallRecord(code, params, "blocked", None, None, utc_now_iso(),
                                       warnings=[gate.reason]))
                continue
            if index >= MAX_CALLS_PER_STEP:
                results.append({"type": "tool_result", "tool_use_id": tool_id,
                                **_blocked(name, "too many calls in one step")})
                continue
            _emit({"kind": "start", "seq": len(calls) + 1, "code": code,
                   "params": _params_for_trace(params), "started_at": utc_now_iso()})
            call_started = clock()
            budget_left = max(0.1, time_budget_s - (clock() - started))
            try:
                payload = await asyncio.wait_for(
                    dispatch(code, params), timeout=min(per_call_timeout_s, budget_left))
            except asyncio.TimeoutError:
                record = ToolCallRecord(code, params, "timeout", None,
                                        round((clock() - call_started) * 1000, 1), utc_now_iso(),
                                        warnings=["call timed out"])
            except Exception as exc:  # noqa: BLE001 - a failed function is a recorded gap
                record = ToolCallRecord(code, params, "error", None,
                                        round((clock() - call_started) * 1000, 1), utc_now_iso(),
                                        warnings=[str(exc) or type(exc).__name__])
            else:
                # The result is data: scan every string leaf before the model sees it.
                guarded = scan_tool_result(payload)
                payload = guarded.payload
                rows = count_rows(payload)
                record = ToolCallRecord(
                    code, params, _status_of(payload, rows), rows,
                    round((clock() - call_started) * 1000, 1), _as_of_of(payload),
                    sources=_sources_of(payload), warnings=_warnings_of(payload), payload=payload,
                    guard=guarded.to_dict(),
                )
            _record(record)
            results.append({"type": "tool_result", "tool_use_id": tool_id,
                            "content": _tool_result_text(record)})
        messages.append({"role": "user", "content": results})

    return ToolLoopResult(None, calls, max_steps, "max_steps", in_tok, out_tok)


async def anthropic_step(
    *,
    api_key: str,
    model: str,
    system: str,
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]],
    timeout_s: float = 30.0,
    max_tokens: int = 1024,
) -> dict[str, Any]:
    """One Anthropic Messages turn with tools. Imports httpx lazily."""
    import httpx  # type: ignore

    if not api_key:
        raise RuntimeError("ANTHROPIC_API_KEY missing")
    headers = {
        "x-api-key": api_key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
    }
    body: dict[str, Any] = {
        "model": model,
        "max_tokens": max_tokens,
        "system": system,
        "messages": messages,
    }
    if tools:
        body["tools"] = tools
    async with httpx.AsyncClient(timeout=timeout_s) as client:
        res = await client.post("https://api.anthropic.com/v1/messages", headers=headers, json=body)
        res.raise_for_status()
        data = res.json()
    content = data.get("content") or []
    text = "".join(str(block.get("text", "")) for block in content if block.get("type") == "text")
    tool_uses = [
        {"id": block.get("id"), "name": block.get("name"), "input": block.get("input") or {}}
        for block in content if block.get("type") == "tool_use"
    ]
    usage = data.get("usage") or {}
    return {
        "text": text,
        "tool_uses": tool_uses,
        "assistant_content": content,
        "input_tokens": int(usage.get("input_tokens") or 0),
        "output_tokens": int(usage.get("output_tokens") or 0),
        "model": model,
    }


def anthropic_api_key() -> str:
    return os.environ.get("ANTHROPIC_API_KEY", "")


__all__ = [
    "MAX_STEPS_DEFAULT",
    "TIME_BUDGET_DEFAULT_S",
    "ToolCallRecord",
    "ToolLoopResult",
    "anthropic_api_key",
    "anthropic_step",
    "build_tools",
    "run_tool_loop",
]
