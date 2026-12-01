"""Agent teams: several saved agents run together, in parallel or under a leader.

``parallel``: every member runs at once (``studio_run.run_agent`` under
``asyncio.gather``). Each member keeps its own trace, which is its evidence
block. The result also carries ``merged`` (every trace row tagged with its member)
and a deterministic ``narrative`` that restates those rows. No model is called and
no figure is added to the merge.

``leader``: a leader model reads the team and the query and delegates by calling
the ``delegate_to_member`` tool once per member that should run (a JSON plan in
the reply is accepted when the router has no tool calling). The delegated
members run in parallel, then the leader writes a synthesis that
may only cite the trace rows it was given. Without an LLM provider the run
does NOT call any model: every member runs in order under the same budget
and the result says ``llm.called = false``.

Safety: members only ever run their read-only functions (``run_agent``
filters them and ``excluded_functions`` lists what was dropped). Model output
is data: a delegation that names no team member is ignored.

The engine ``Orchestrator`` DAG is not used here: its agents (search, code,
news, ...) are not studio functions, so it cannot run a member's allowed
function codes. Leader mode uses the same ``LLMRouter`` that the orchestrator
and planner use for model calls, so keys, budget and cost accounting match.
"""
from __future__ import annotations

import asyncio
import json
import time
from typing import Any

from . import studio_run
from .studio import is_read_only_code, now_iso

# Per-team LLM profile: "fast" lets the router pick its cheapest model (the default,
# and what every team got before profiles existed); "deep" asks for the router's
# stronger model for the plan and the synthesis, when a key for it is set.
DEFAULT_LLM_PROFILE = "fast"
LLM_PROFILES = ("fast", "deep")
PROFILE_COMPLEXITY = {"fast": "low", "deep": "high"}


def _profile_of(team: dict[str, Any]) -> str:
    value = str(team.get("llm_profile") or DEFAULT_LLM_PROFILE)
    return value if value in LLM_PROFILES else DEFAULT_LLM_PROFILE


DELEGATE_TOOL_NAME = "delegate_to_member"
DELEGATION_SYSTEM = (
    "You are the leader of a small team of analysts. Each member can run only its "
    "listed read-only data functions. Choose which members should run for the query "
    "and give each one a short assignment by calling the delegate_to_member tool once "
    "per member. If tools are unavailable, reply with JSON only, shaped as "
    '{"delegations": [{"member_id": "<id>", "assignment": "<one sentence>"}]}. '
    "Use only member_id values from the list. Do not answer the query yourself."
)
SYNTHESIS_SYSTEM = (
    "You are the leader of a team. Write a short synthesis for the user from the trace "
    "rows below only. Each row is a function that answered (with its row count and data "
    "mode) or did not. Do not state any price, figure or fact that is not in the rows. "
    "Name every member that did not answer. Plain text, at most 120 words."
)
PLAN_MAX_TOKENS = 600
SYNTHESIS_MAX_TOKENS = 500
MAX_ASSIGNMENT_CHARS = 300
MAX_SYNTHESIS_CHARS = 2000


def llm_status() -> dict[str, Any]:
    """Whether a model provider is configured for leader mode (no call is made)."""
    try:
        from showme.engine.agents.llm_router import LLMRequest, LLMRouter

        model = LLMRouter().pick_model(LLMRequest(role="team"))
    except Exception as exc:  # noqa: BLE001 - a broken router means "no model", not a crash
        return {"available": False, "provider": None, "reason": (str(exc) or type(exc).__name__)[:200]}
    provider = "anthropic" if model.startswith("claude") else "openai" if model.startswith("gpt") else None
    if provider is None:
        return {"available": False, "provider": None,
                "reason": "no LLM API key configured (Anthropic or OpenAI)"}
    return {"available": True, "provider": provider, "reason": None}


def llm_router_or_none() -> Any | None:
    """A configured ``LLMRouter`` or None. Never raises."""
    try:
        from showme.engine.agents.llm_router import LLMRequest, LLMRouter

        router = LLMRouter()
        return router if router.pick_model(LLMRequest(role="team")) != "no-llm" else None
    except Exception:  # noqa: BLE001
        return None


def parse_plan(text: str, member_ids: list[str]) -> tuple[list[dict[str, str]] | None, str | None]:
    """Read the leader's delegation JSON. Returns (plan, reason-if-none)."""
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        return None, "leader reply held no JSON object"
    try:
        data = json.loads(text[start : end + 1])
    except json.JSONDecodeError:
        return None, "leader reply was not valid JSON"
    rows = data.get("delegations") if isinstance(data, dict) else None
    if not isinstance(rows, list):
        return None, "leader reply had no delegations list"
    plan: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in rows:
        if not isinstance(item, dict):
            continue
        member = str(item.get("member_id") or "")
        if member in member_ids and member not in seen:
            seen.add(member)
            plan.append({"member_id": member,
                         "assignment": str(item.get("assignment") or "")[:MAX_ASSIGNMENT_CHARS]})
    if not plan:
        return None, "leader named no team member"
    return plan, None


def _present_members(team: dict[str, Any], agents: dict[str, dict[str, Any]]) -> tuple[list[dict[str, Any]], list[str]]:
    present = [agents[m] for m in team["members"] if m in agents]
    missing = [m for m in team["members"] if m not in agents]
    return present, missing


async def _run_member(
    agent: dict[str, Any],
    *,
    query: str,
    symbol: str | None,
    memory: list[dict[str, Any]],
    executor: studio_run.Executor,
    per_function_timeout: float,
    budget: float,
) -> dict[str, Any]:
    excluded = [c for c in agent.get("functions", []) if not is_read_only_code(c)]
    run = await studio_run.run_agent(
        agent,
        query=query,
        symbol=symbol,
        memory=memory,
        executor=executor,
        per_function_timeout=per_function_timeout,
        budget=budget,
    )
    return {"agent_id": agent["id"], "agent_name": agent["name"],
            "excluded_functions": excluded, "run": run}


def _error_row(agent: dict[str, Any], exc: BaseException) -> dict[str, Any]:
    return {"agent_id": agent["id"], "agent_name": agent["name"],
            "excluded_functions": [c for c in agent.get("functions", []) if not is_read_only_code(c)],
            "run": None, "status": "error",
            "reason": (str(exc) or type(exc).__name__)[:200]}


def _member_view(row: dict[str, Any]) -> dict[str, Any]:
    run = row.get("run")
    if row.get("status") == "error":
        return row
    answered = run["answered"] if run else 0
    failed = run["failed"] if run else 0
    return {**row, "status": "ok", "answered": answered, "failed": failed}


async def run_parallel(
    team: dict[str, Any],
    agents: dict[str, dict[str, Any]],
    *,
    query: str,
    symbol: str | None,
    memory: list[dict[str, Any]],
    executor: studio_run.Executor,
    per_function_timeout: float = studio_run.DEFAULT_PER_FUNCTION_TIMEOUT_S,
    budget: float = studio_run.DEFAULT_BUDGET_S,
) -> dict[str, Any]:
    started = time.perf_counter()
    present, missing = _present_members(team, agents)
    kwargs = {"query": query, "symbol": symbol, "memory": memory, "executor": executor,
              "per_function_timeout": per_function_timeout, "budget": budget}
    results = await asyncio.gather(
        *(_run_member(a, **kwargs) for a in present), return_exceptions=True
    )
    members: list[dict[str, Any]] = []
    for agent, res in zip(present, results):
        if isinstance(res, BaseException):
            members.append(_error_row(agent, res))
        else:
            members.append(_member_view({**res, "status": "ok"}))
    answered = sum(m.get("answered", 0) for m in members)
    failed = sum(m.get("failed", 0) for m in members)
    members_failed = sum(1 for m in members if m["status"] == "error")
    narrative = merge_narrative(members, missing)
    result = _result(team, mode="parallel", query=query, symbol=symbol, members=members,
                     llm={"available": False, "called": False, "model": None, "cost_usd": 0.0, "error": None},
                     delegation=None, synthesis=None, leader=None, answered=answered,
                     failed=failed + members_failed, narrative=narrative, started=started)
    result["merged"] = merged_rows(members)
    return result


def merged_rows(members: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Every member's trace rows in one flat list, each tagged with its member.

    This is the merged result of a parallel run: the same rows the member traces
    hold, so a reader can compare members side by side without re-reading each trace.
    """
    rows: list[dict[str, Any]] = []
    for m in members:
        run = m.get("run") or {}
        for t in run.get("trace", []):
            rows.append({
                "agent_id": m.get("agent_id"),
                "agent_name": m.get("agent_name"),
                "code": t.get("code"),
                "status": t.get("status"),
                "data_mode": t.get("data_mode"),
                "rows": t.get("rows"),
                "reason": t.get("reason") or "",
            })
    return rows


def _rows_label(rows: Any) -> str:
    if rows is None:
        return "no row count"
    return f"{rows} row{'s' if rows != 1 else ''}"


def merge_narrative(members: list[dict[str, Any]], missing: list[str]) -> str:
    """Deterministic merged summary of a parallel run, built only from the member rows.

    It restates what each member answered (function, row count, data mode) and what it
    did not answer. It adds no figure and calls no model. Members that errored are named.
    """
    count = len(members)
    parts = [f"{count} member{'s' if count != 1 else ''} ran at the same time."]
    live_total = answered_total = not_answered_total = 0
    for m in members:
        name = m.get("agent_name") or m.get("agent_id") or "member"
        if m.get("status") == "error":
            parts.append(f"{name} did not run ({m.get('reason') or 'error'}).")
            continue
        trace = (m.get("run") or {}).get("trace", [])
        if not trace:
            parts.append(f"{name} has no allowed functions, so it answered nothing.")
            continue
        ok = [t for t in trace if t.get("status") == "ok"]
        answered_total += len(ok)
        not_answered_total += len(trace) - len(ok)
        live_total += sum(1 for t in ok if t.get("data_mode") == "live")
        if not ok:
            parts.append(f"{name} answered none of its {len(trace)} function(s).")
            continue
        described = ", ".join(
            f"{t.get('code')} ({_rows_label(t.get('rows'))}, {t.get('data_mode') or 'unlabelled'})"
            for t in ok
        )
        parts.append(f"{name} answered {len(ok)} of {len(trace)}: {described}.")
    if answered_total or not_answered_total:
        parts.append(
            f"Across the team {answered_total} function(s) answered and {not_answered_total} did not; "
            f"{live_total} answer(s) are live data."
        )
    if missing:
        parts.append(f"{len(missing)} member agent(s) no longer exist and were skipped.")
    parts.append("This merge only restates the member rows above. No language model was called.")
    return " ".join(parts)


async def _run_in_order(
    agents_to_run: list[dict[str, Any]],
    *,
    query: str,
    symbol: str | None,
    memory: list[dict[str, Any]],
    executor: studio_run.Executor,
    per_function_timeout: float,
    budget: float,
    started: float,
) -> list[dict[str, Any]]:
    """Members one after another, sharing one wall-clock budget."""
    rows: list[dict[str, Any]] = []
    for agent in agents_to_run:
        remaining = budget - (time.perf_counter() - started)
        if remaining <= 0:
            rows.append({"agent_id": agent["id"], "agent_name": agent["name"], "status": "skipped",
                         "run": None, "reason": "team run budget exhausted",
                         "excluded_functions": []})
            continue
        try:
            res = await _run_member(agent, query=query, symbol=symbol, memory=memory, executor=executor,
                                    per_function_timeout=per_function_timeout, budget=remaining)
            rows.append(_member_view({**res, "status": "ok"}))
        except Exception as exc:  # noqa: BLE001 - a failing member is a row, not a crash
            rows.append(_error_row(agent, exc))
    return rows


def _plan_prompt(query: str, members: list[dict[str, Any]], memory: list[dict[str, Any]]) -> str:
    roster = [
        {"member_id": a["id"], "name": a["name"], "description": a.get("description", ""),
         "functions": [c for c in a.get("functions", []) if is_read_only_code(c)]}
        for a in members
    ]
    notes = [m["text"] for m in memory if m.get("enabled", True)][:8]
    return json.dumps({"query": query, "members": roster, "user_notes": notes}, ensure_ascii=False)


def _synthesis_prompt(query: str, rows: list[dict[str, Any]]) -> str:
    evidence = []
    for row in rows:
        run = row.get("run")
        evidence.append({
            "member": row["agent_name"],
            "status": row.get("status"),
            "assignment": row.get("assignment"),
            "trace": [{"code": t["code"], "status": t["status"], "data_mode": t["data_mode"],
                       "rows": t["rows"], "reason": t["reason"]} for t in (run or {}).get("trace", [])],
        })
    return json.dumps({"query": query, "evidence": evidence}, ensure_ascii=False)


def _delegate_tool(members: list[dict[str, Any]]) -> dict[str, Any]:
    """The one tool the leader model may call, once per member it sends to work."""
    return {
        "name": DELEGATE_TOOL_NAME,
        "description": (
            "Send one team member to run its read-only data functions for the user's query. "
            "Call it once per member that should run. Members not called are not run."
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "member_id": {"type": "string", "enum": [a["id"] for a in members]},
                "assignment": {"type": "string", "maxLength": MAX_ASSIGNMENT_CHARS},
            },
            "required": ["member_id"],
        },
    }


def plan_from_tool_calls(calls: list[Any], member_ids: list[str]) -> tuple[list[dict[str, str]] | None, str | None]:
    """Turn ``delegate_to_member`` calls into a plan. Unknown members and repeats are dropped."""
    plan: list[dict[str, str]] = []
    seen: set[str] = set()
    for call in calls:
        if getattr(call, "name", None) != DELEGATE_TOOL_NAME:
            continue
        args = getattr(call, "arguments", None) or {}
        member = str(args.get("member_id") or "")
        if member in member_ids and member not in seen:
            seen.add(member)
            plan.append({"member_id": member,
                         "assignment": str(args.get("assignment") or "")[:MAX_ASSIGNMENT_CHARS]})
    if not plan:
        return None, "leader made no valid delegation"
    return plan, None


async def _request_plan(
    llm: Any,
    present: list[dict[str, Any]],
    query: str,
    memory: list[dict[str, Any]],
    profile: str = DEFAULT_LLM_PROFILE,
) -> tuple[Any, list[Any]]:
    """One leader turn. Routers with tool calling get the delegate tool; others get a JSON prompt."""
    request = _llm_request("team_plan", DELEGATION_SYSTEM, _plan_prompt(query, present, memory),
                           PLAN_MAX_TOKENS, profile)
    if hasattr(llm, "complete_tools"):
        res = await llm.complete_tools(request, [_delegate_tool(present)])
        return res, list(res.tool_calls or [])
    return await llm.complete(request), []


async def run_leader(
    team: dict[str, Any],
    agents: dict[str, dict[str, Any]],
    *,
    query: str,
    symbol: str | None,
    memory: list[dict[str, Any]],
    executor: studio_run.Executor,
    llm: Any | None,
    per_function_timeout: float = studio_run.DEFAULT_PER_FUNCTION_TIMEOUT_S,
    budget: float = studio_run.DEFAULT_BUDGET_S,
) -> dict[str, Any]:
    started = time.perf_counter()
    present, missing = _present_members(team, agents)
    leader = agents.get(team.get("leader_id") or "")
    leader_name = leader["name"] if leader else None
    common = {"query": query, "symbol": symbol, "memory": memory, "executor": executor,
              "per_function_timeout": per_function_timeout, "budget": budget, "started": started}

    if llm is None:
        rows = await _run_in_order(present, **{k: v for k, v in common.items() if k != "started"},
                                   started=started)
        answered = sum(r.get("answered", 0) for r in rows)
        failed = sum(r.get("failed", 0) for r in rows) + sum(1 for r in rows if r["status"] != "ok")
        narrative = (
            "No LLM provider is configured, so the leader did not delegate or synthesise. "
            "Members ran in order; each trace is their function output only. No language model was called."
        )
        if missing:
            narrative += f" {len(missing)} member agent(s) no longer exist and were skipped."
        return _result(team, mode="leader", query=query, symbol=symbol, members=_mark(rows, None),
                       llm={"available": False, "called": False, "model": None, "cost_usd": 0.0,
                            "error": "no LLM provider configured", "profile": _profile_of(team)},
                       delegation={"source": "fallback", "reason": "no LLM provider configured", "plan": None},
                       synthesis=None, leader=leader_name, answered=answered, failed=failed,
                       narrative=narrative, started=started)

    profile = _profile_of(team)
    plan_res, calls = await _request_plan(llm, present, query, memory, profile)
    cost = float(plan_res.cost_usd or 0.0)
    called = plan_res.error is None
    plan: list[dict[str, str]] | None = None
    reason: str | None = None
    member_ids = [a["id"] for a in present]
    if plan_res.error is not None:
        reason = f"leader call failed: {plan_res.error}"[:200]
    elif calls:
        plan, reason = plan_from_tool_calls(calls, member_ids)
    else:
        plan, reason = parse_plan(plan_res.text or "", member_ids)

    if plan is None:
        # The leader could not give a usable plan: every member runs, which is honest and bounded.
        rows = await _run_in_order(present, query=query, symbol=symbol, memory=memory, executor=executor,
                                   per_function_timeout=per_function_timeout, budget=budget, started=started)
        assignments: dict[str, str | None] = {}
        source = "fallback"
    else:
        by_id = {a["id"]: a for a in present}
        chosen = [(by_id[p["member_id"]], p["assignment"]) for p in plan]
        assignments = {p["member_id"]: p["assignment"] for p in plan}
        remaining = max(budget - (time.perf_counter() - started), 0.0)
        results = await asyncio.gather(
            *(_run_member(a, query=query, symbol=symbol, memory=memory, executor=executor,
                          per_function_timeout=per_function_timeout, budget=remaining)
              for a, _ in chosen),
            return_exceptions=True,
        )
        rows = []
        for (agent, _), res in zip(chosen, results):
            rows.append(_error_row(agent, res) if isinstance(res, BaseException)
                        else _member_view({**res, "status": "ok"}))
        delegated_ids = {agent["id"] for agent, _ in chosen}
        for agent in present:
            if agent["id"] not in delegated_ids:
                rows.append({"agent_id": agent["id"], "agent_name": agent["name"],
                             "status": "not_delegated", "run": None,
                             "reason": "the leader did not delegate this member",
                             "excluded_functions": [c for c in agent.get("functions", [])
                                                    if not is_read_only_code(c)]})
        source = "model"
    rows = _mark(rows, assignments if plan is not None else None)

    synthesis: str | None = None
    synth_error: str | None = None
    answered_rows = [r for r in rows if r["status"] == "ok"]
    if answered_rows:
        synth_res = await llm.complete(_llm_request("team_synthesis", SYNTHESIS_SYSTEM,
                                                    _synthesis_prompt(query, rows), SYNTHESIS_MAX_TOKENS,
                                                    profile))
        cost += float(synth_res.cost_usd or 0.0)
        if synth_res.error is None:
            called = True
            synthesis = (synth_res.text or "").strip()[:MAX_SYNTHESIS_CHARS] or None
        else:
            synth_error = str(synth_res.error)[:200]

    answered = sum(r.get("answered", 0) for r in rows)
    failed = sum(r.get("failed", 0) for r in rows) + sum(1 for r in rows if r["status"] in ("error", "skipped"))
    narrative = synthesis or (
        f"Synthesis unavailable: {synth_error}. The member traces below are the function output only."
        if synth_error else "No member was run, so there is nothing to synthesise."
    )
    if missing:
        narrative += f" {len(missing)} member agent(s) no longer exist and were skipped."
    return _result(team, mode="leader", query=query, symbol=symbol, members=rows,
                   llm={"available": True, "called": called, "model": plan_res.model,
                        "cost_usd": round(cost, 6), "error": plan_res.error, "profile": profile},
                   delegation={"source": source, "reason": reason, "plan": plan},
                   synthesis=synthesis, leader=leader_name, answered=answered, failed=failed,
                   narrative=narrative, started=started)


def _llm_request(role: str, system: str, user: str, max_tokens: int, profile: str = DEFAULT_LLM_PROFILE) -> Any:
    """A router request shaped by the team's LLM profile. ``deep`` asks the router for its stronger model."""
    from showme.engine.agents.llm_router import LLMRequest

    return LLMRequest(role=role, system=system, user=user, max_tokens=max_tokens, temperature=0.1,
                      expected_complexity=PROFILE_COMPLEXITY.get(profile, "low"))


def _mark(rows: list[dict[str, Any]], assignments: dict[str, str | None] | None) -> list[dict[str, Any]]:
    """Tag each member row with whether the leader delegated it and its assignment."""
    out = []
    for row in rows:
        if assignments is None:
            delegated = row.get("status") != "skipped"
            assignment = None
        else:
            delegated = row["agent_id"] in assignments
            assignment = assignments.get(row["agent_id"])
        out.append({**row, "delegated": delegated, "assignment": assignment})
    return out


def _result(
    team: dict[str, Any],
    *,
    mode: str,
    query: str,
    symbol: str | None,
    members: list[dict[str, Any]],
    llm: dict[str, Any],
    delegation: dict[str, Any] | None,
    synthesis: str | None,
    leader: str | None,
    answered: int,
    failed: int,
    narrative: str,
    started: float,
) -> dict[str, Any]:
    return {
        "team_id": team.get("id"),
        "team_name": team.get("name"),
        "mode": mode,
        "leader_id": team.get("leader_id") if mode == "leader" else None,
        "leader_name": leader,
        "query": query,
        "symbol": symbol or None,
        "members": members,
        # Destructive or write functions a member was given but never ran (see is_read_only_code).
        "excluded_functions": [
            {"agent_id": m["agent_id"], "agent_name": m.get("agent_name"), "codes": list(m["excluded_functions"])}
            for m in members
            if m.get("excluded_functions")
        ],
        "llm": llm,
        "delegation": delegation,
        "synthesis": synthesis,
        "answered": answered,
        "failed": failed,
        "narrative": narrative,
        "elapsed_ms": round((time.perf_counter() - started) * 1000, 1),
        "completed_at": now_iso(),
    }


async def run_team(
    team: dict[str, Any],
    agents: dict[str, dict[str, Any]],
    *,
    query: str,
    symbol: str | None,
    memory: list[dict[str, Any]],
    executor: studio_run.Executor,
    llm: Any | None = None,
    per_function_timeout: float = studio_run.DEFAULT_PER_FUNCTION_TIMEOUT_S,
    budget: float = studio_run.DEFAULT_BUDGET_S,
) -> dict[str, Any]:
    """Run a team in its own mode. ``agents`` maps agent id to the stored agent."""
    common = {"query": query, "symbol": symbol, "memory": memory, "executor": executor,
              "per_function_timeout": per_function_timeout, "budget": budget}
    if team.get("mode") == "leader":
        return await run_leader(team, agents, llm=llm, **common)
    return await run_parallel(team, agents, **common)


__all__ = [
    "llm_router_or_none",
    "llm_status",
    "parse_plan",
    "run_leader",
    "run_parallel",
    "run_team",
]
