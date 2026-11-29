"""Orchestrator — glue between planner, search, summarizer, viz.

Single entry point `ask(req, deps)` runs:

    plan ← planner.plan_for(query)
    search_result ← search.search(plan, deps)         (if "search" in agents)
    narrative ← summarizer.summarize(plan, search_result)  (if "summarizer")
    viz ← viz.pick_viz(plan, search_result)           (if "viz")

The result is a wrapped envelope with phase timings so the UI can show
the same per-phase pills the SCAN pane already uses.
"""
from __future__ import annotations

import asyncio
import importlib
import inspect
import logging
import time
from collections.abc import Callable
from contextvars import ContextVar, Token
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from typing import Any

from .planner import Plan, plan_for
from .search import search as run_search
from .summarizer import summarize
from .viz import pick_viz
from ..llm import CostEntry, build_default_providers, plan_for_smart

LOG = logging.getLogger("showme.agents.orchestrator")

# Live activity sink for one ask. The streaming service sets it inside the task
# that runs ``ask`` so fan-out legs can report a ``start`` event before they run
# without changing ``ask``'s signature (tests and non-streaming callers pass none).
_EVENT_SINK: ContextVar[Callable[[dict[str, Any]], None] | None] = ContextVar(
    "showme_ask_event_sink", default=None
)
# Fan-out legs in their fixed order. A leg's start ``seq`` is its 1-based index here;
# it is a label for the live start row only. A leg can yield several evidence rows, so
# ``seq`` does NOT equal the evidence position: the stream settles start rows at phase end.
FANOUT_LEGS = ("portfolio", "scan", "news")


def set_event_sink(sink: Callable[[dict[str, Any]], None] | None) -> Token[Any]:
    """Install ``sink`` for the current context; returns the token for reset."""
    return _EVENT_SINK.set(sink)


def emit_event(event: dict[str, Any]) -> None:
    """Forward one live activity event to the installed sink, if any. Never raises."""
    sink = _EVENT_SINK.get()
    if sink is None:
        return
    try:
        sink(event)
    except Exception:  # noqa: BLE001 - observers are best effort
        LOG.debug("ask event sink rejected an event", exc_info=True)


def _utc_iso() -> str:
    return datetime.now(tz=timezone.utc).isoformat()

# History plumbing (G4 OPP wave): the pane may send the session's previous
# Q/A turns for multi-turn context. The wire is capped and sanitized here so
# a malformed/hostile body can never bloat the request.
MAX_HISTORY_TURNS = 12
MAX_HISTORY_CHARS = 2000
_HISTORY_ROLE_ALIASES = {"assistant": "agent"}


@dataclass
class AskRequest:
    query: str = ""
    history: list[dict[str, str]] = field(default_factory=list)


def normalize_history(raw: Any) -> list[dict[str, str]]:
    """Sanitize an incoming conversation history for the ask request.

    Accepts the wire shape the pane sends (``[{role, content}]``), keeps the
    LAST ``MAX_HISTORY_TURNS`` well-formed turns, maps ``assistant`` to
    ``agent``, and clips each turn to ``MAX_HISTORY_CHARS``. Junk entries are
    dropped rather than repaired. The LIST is carried on the request; whether
    the planner consumes it is decided in :func:`ask` (capability-gated, so
    the deterministic planner stays untouched today).
    """
    if not isinstance(raw, list):
        return []
    out: list[dict[str, str]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        role = str(item.get("role") or "").strip().lower()
        role = _HISTORY_ROLE_ALIASES.get(role, role)
        if role not in {"user", "agent"}:
            continue
        content = item.get("content")
        if not isinstance(content, str):
            continue
        content = content.strip()
        if not content:
            continue
        out.append({"role": role, "content": content[:MAX_HISTORY_CHARS]})
    return out[-MAX_HISTORY_TURNS:]


def _planner_accepts_history() -> bool:
    """True when ``plan_for_smart`` advertises a ``history`` parameter.

    Capability gate (not a hard-coded assumption): today's LLM planner has
    no conversation-context parameter, so the session history is carried on
    the request and reported as ``context_turns`` — it never silently
    changes planning. If the planner grows the parameter, the orchestrator
    threads the turns through automatically.
    """
    try:
        return "history" in inspect.signature(plan_for_smart).parameters
    except (TypeError, ValueError):
        return False


@dataclass
class AskPhase:
    name: str
    elapsed_ms: float
    output: dict[str, Any] = field(default_factory=dict)


@dataclass
class AskResponse:
    query: str
    plan: Plan
    search: dict[str, Any]
    narrative: str
    highlights: list[dict[str, Any]]
    viz: dict[str, Any]
    phases: list[AskPhase]
    elapsed_ms: float
    warnings: list[str]
    # Honest provenance — the UI surfaces these instead of guessing. The
    # ANSWER (narrative + highlights) is always a DETERMINISTIC composition
    # from real function outputs (summarizer.py); only the PLAN step may
    # call an LLM. These fields describe the PLAN step truthfully.
    plan_method: str = "deterministic"   # "llm" | "deterministic"
    model_used: str | None = None        # real model id when an LLM planned
    provider: str | None = None          # "anthropic" | "openai" | None
    cost_usd: float = 0.0                 # real CostEntry.usd for this ask
    was_llm_called: bool = False
    # Provider-reported token counts for the PLAN call (0 on the deterministic path).
    plan_input_tokens: int = 0
    plan_output_tokens: int = 0

    def to_dict(self) -> dict[str, Any]:
        return {
            **asdict(self),
            "plan": self.plan.to_dict(),
            "phases": [asdict(p) for p in self.phases],
        }


async def ask(req: AskRequest, deps: Any, *, use_llm_planner: bool = True) -> AskResponse:
    started = time.perf_counter()
    function_codes = _function_codes()
    # History plumbing (G4): sanitize once, thread only where it is consumed.
    history = normalize_history(req.history)

    # Phase 1 — Planner. LLM-augmented when API keys are configured AND
    # the daily cost cap hasn't been reached; otherwise the deterministic
    # planner handles every query.
    #
    # HONESTY: provenance is read straight off the CostEntry that the
    # provider which ACTUALLY succeeded recorded — it carries the real
    # provider/model/usd. This names the right model even when the primary
    # provider failed and a fallback (e.g. GPT-4o-mini) actually planned,
    # and it can't absorb a concurrent request's spend the way a
    # before/after ledger delta could. A deterministic plan (no providers,
    # cap hit, or any LLM fallback) yields ``None`` ⇒ $0 / no model.
    p_started = time.perf_counter()
    # Lite mode (use_llm_planner=False) never spends on the planner.
    providers = build_default_providers() if use_llm_planner else []
    cost_entry: CostEntry | None = None
    if providers:
        try:
            plan_kwargs: dict[str, Any] = {}
            if history and _planner_accepts_history():
                plan_kwargs["history"] = history
            plan, cost_entry = await plan_for_smart(
                req.query,
                function_codes=function_codes,
                providers=providers,
                **plan_kwargs,
            )
        except Exception:  # noqa: BLE001 — never let a planner fault break the ask
            LOG.exception("planner crashed; falling back to deterministic plan")
            plan = plan_for(req.query, function_codes=function_codes)
            cost_entry = None
    else:
        plan = plan_for(req.query, function_codes=function_codes)

    # A CostEntry exists iff a provider actually recorded a charge → the LLM
    # was used. ``None`` means deterministic (no provider, cap hit, or silent
    # fallback). Provenance comes verbatim from the succeeding entry.
    was_llm_called = cost_entry is not None
    plan_method = "llm" if was_llm_called else "deterministic"
    model_used = cost_entry.model if cost_entry else None
    provider_name = cost_entry.provider if cost_entry else None
    plan_cost_usd = float(cost_entry.usd) if cost_entry else 0.0
    plan_in_tokens = int(cost_entry.input_tokens) if cost_entry else 0
    plan_out_tokens = int(cost_entry.output_tokens) if cost_entry else 0

    plan_phase = AskPhase(
        name="plan",
        elapsed_ms=(time.perf_counter() - p_started) * 1000,
        output={"intent": plan.intent, "agents": plan.agents,
                "args": plan.args, "rationale": plan.rationale,
                "method": plan_method, "context_turns": len(history)},
    )

    phases: list[AskPhase] = [plan_phase]
    search_result: dict[str, Any] = {"kind": "noop", "warnings": []}
    if "fanout" in plan.agents:
        f_started = time.perf_counter()
        search_result = await _fanout(plan, deps)
        phases.append(AskPhase(
            name="fanout",
            elapsed_ms=(time.perf_counter() - f_started) * 1000,
            output={"kind": search_result.get("kind"),
                    "branches": search_result.get("branch_names", [])},
        ))
    elif "search" in plan.agents:
        s_started = time.perf_counter()
        emit_event({"kind": "start", "origin": "planner", "seq": 1, "code": None,
                    "params": {}, "started_at": _utc_iso()})
        search_result = await run_search(plan, deps)
        phases.append(AskPhase(
            name="search",
            elapsed_ms=(time.perf_counter() - s_started) * 1000,
            output={"kind": search_result.get("kind"),
                    "code": search_result.get("code")},
        ))

    summary: dict[str, Any] = {
        "narrative": "(no summarizer requested)",
        "highlights": [], "warnings": [],
    }
    if "summarizer" in plan.agents:
        sm_started = time.perf_counter()
        summary = summarize(plan, search_result)
        phases.append(AskPhase(
            name="summarize",
            elapsed_ms=(time.perf_counter() - sm_started) * 1000,
            output={"highlights_n": len(summary.get("highlights", []))},
        ))

    viz_block: dict[str, Any] = {"kind": "none"}
    if "viz" in plan.agents:
        v_started = time.perf_counter()
        viz_block = pick_viz(plan, search_result)
        phases.append(AskPhase(
            name="viz",
            elapsed_ms=(time.perf_counter() - v_started) * 1000,
            output={"kind": viz_block.get("kind")},
        ))

    warnings = list(search_result.get("warnings") or [])
    warnings.extend(summary.get("warnings") or [])

    return AskResponse(
        query=req.query,
        plan=plan,
        search=search_result,
        narrative=str(summary.get("narrative") or ""),
        highlights=list(summary.get("highlights") or []),
        viz=viz_block,
        phases=phases,
        elapsed_ms=(time.perf_counter() - started) * 1000,
        warnings=warnings,
        plan_method=plan_method,
        model_used=model_used,
        provider=provider_name,
        cost_usd=plan_cost_usd,
        was_llm_called=was_llm_called,
        plan_input_tokens=plan_in_tokens,
        plan_output_tokens=plan_out_tokens,
    )


def _function_codes() -> set[str]:
    """Best-effort: pull the live FunctionRegistry codes for planner hints."""
    try:
        registry_mod = importlib.import_module("showme.engine.core.base_function")
        return set(registry_mod.FunctionRegistry.codes())
    except Exception:  # noqa: BLE001
        # QA-fix: log the import failure so silent "no functions"
        # behavior is observable instead of hidden.
        LOG.exception("FunctionRegistry import failed; planner gets empty hint set")
        return set()


# ── Fan-out search ───────────────────────────────────────────────────────

async def _fanout(plan: Plan, deps: Any) -> dict[str, Any]:
    """Run portfolio + scan + news in parallel and merge into one envelope.

    Each branch is best-effort — failures are surfaced in `warnings` rather
    than aborting the whole briefing.
    """
    portfolio_plan = Plan(
        intent="portfolio_overview",
        action="briefing portfolio leg",
        agents=["search"],
    )
    scan_args = dict(plan.args)
    scan_args.setdefault("asset_class", "CRYPTO")
    scan_args["quick"] = True
    scan_args.setdefault("phases", "A")
    scan_args.setdefault("top_n", 8)
    scan_args.setdefault("fine_top_k", 4)
    scan_plan = Plan(
        intent="scan",
        action="briefing scan leg",
        args=scan_args,
        agents=["search"],
    )
    news_plan = Plan(
        intent="news",
        action="briefing news leg",
        agents=["search"],
    )

    branches: dict[str, dict[str, Any]] = {}
    branch_warnings: list[str] = []

    async def _run_branch(name: str, p: Plan) -> None:
        emit_event({"kind": "start", "origin": "planner", "seq": FANOUT_LEGS.index(name) + 1,
                    "code": name.upper(), "params": {}, "started_at": _utc_iso()})
        try:
            res = await asyncio.wait_for(run_search(p, deps), timeout=8.0)
            branches[name] = res
            for w in (res.get("warnings") or []):
                branch_warnings.append(f"{name}: {w}")
        except asyncio.TimeoutError:
            branch_warnings.append(f"{name}: timed out after 8.0s")
            branches[name] = {"kind": "error", "warnings": ["timed out after 8.0s"]}
        except Exception as exc:  # noqa: BLE001
            branch_warnings.append(f"{name}: {str(exc) or type(exc).__name__}")
            branches[name] = {"kind": "error", "warnings": [str(exc)]}

    await asyncio.gather(
        _run_branch("portfolio", portfolio_plan),
        _run_branch("scan", scan_plan),
        _run_branch("news", news_plan),
    )
    evidence: list[dict[str, Any]] = []
    # Legs are read in their fixed order (not completion order) so each leg's
    # evidence position lines up with the ``seq`` of its live start event.
    for branch_name in FANOUT_LEGS:
        if branch_name not in branches:
            continue
        for item in _branch_evidence(branch_name, branches[branch_name]):
            evidence.append(item)
    return {
        "kind": "fanout",
        "branch_names": list(branches.keys()),
        "branches": branches,
        "evidence": evidence,
        "warnings": branch_warnings,
    }


# Data-mode labels a function result may carry. Anything else is reported as
# None ("not reported") rather than guessed, so the UI never invents a mode.
KNOWN_DATA_MODES = frozenset({"live", "cached", "synthetic", "delayed", "stale", "snapshot"})


def _data_mode(*sources: Any) -> str | None:
    """First ``data_mode`` a function result reports, normalised; None when absent or unknown."""
    for src in sources:
        if not isinstance(src, dict):
            continue
        raw = src.get("data_mode")
        if isinstance(raw, str) and raw.strip().lower() in KNOWN_DATA_MODES:
            return raw.strip().lower()
    return None


def _branch_evidence(branch_name: str, branch: dict[str, Any]) -> list[dict[str, Any]]:
    if not isinstance(branch, dict):
        return []
    out: list[dict[str, Any]] = []
    for item in branch.get("evidence") or []:
        if isinstance(item, dict):
            # Keep the branch's own data mode when it supplied one.
            # A label the item carries is normalised too: an unknown one becomes None, never passed through.
            out.append({"branch": branch_name, **item, "data_mode": _data_mode(item)})
    if out:
        return out
    data = branch.get("data")
    rows = []
    code = branch.get("code") or branch_name.upper()
    sources: list[str] = []
    status = branch.get("kind") or "ok"
    elapsed_ms = None
    mode: str | None = _data_mode(branch)
    if isinstance(data, dict):
        payload = data.get("data") if isinstance(data.get("data"), (dict, list)) else data
        sources = list(data.get("sources") or [])
        elapsed_ms = data.get("elapsed_ms")
        rows = _extract_rows_for_evidence(payload)
        if isinstance(payload, dict):
            status = str(payload.get("status") or data.get("status") or status)
        mode = _data_mode(payload, data) or mode
    return [{
        "branch": branch_name,
        "code": str(code).upper(),
        "sources": sources,
        "status": status,
        "rows": len(rows),
        "top": [_evidence_row_label(row) for row in rows[:5]],
        "elapsed_ms": elapsed_ms,
        "data_mode": mode,
    }]


def _extract_rows_for_evidence(data: Any) -> list[dict[str, Any]]:
    if isinstance(data, list):
        return [row for row in data if isinstance(row, dict)]
    if isinstance(data, dict):
        for key in ("rows", "items", "news", "articles", "data"):
            value = data.get(key)
            if isinstance(value, list):
                return [row for row in value if isinstance(row, dict)]
            if isinstance(value, dict):
                rows = _extract_rows_for_evidence(value)
                if rows:
                    return rows
    return []


def _evidence_row_label(row: dict[str, Any]) -> str:
    for key in ("symbol", "title", "headline", "name", "event", "code"):
        value = row.get(key)
        if value:
            return str(value)
    return ", ".join(f"{k}={v}" for k, v in list(row.items())[:2])
