"""Agent studio routes: agents (CRUD, import, export, test run), memory and
scheduled queries with run history. Storage lives in ``showme.agents.studio``.

Routes are local-only and need no login. Validation errors map to HTTP 400
with a message the UI shows verbatim; unknown ids map to 404.
"""
from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, Body, FastAPI, HTTPException

from . import AppDeps

# Route-level budget for a studio test run (agents run at most 12 functions
# at 12 s each, so this bounds the worst case without cutting a normal run).
_STUDIO_RUN_BUDGET_S = 100.0
# Team run: parallel members share one 90 s budget; leader mode adds up to two
# model calls (plan, synthesis), so this route budget leaves room for both.
_TEAM_RUN_BUDGET_S = 150.0


async def _studio_executor(code: str, params: dict[str, Any]) -> Any:
    """Run one function for a test run and return the sanitized dict envelope.

    The runtime returns a FunctionResult; it goes through the same to_dict,
    JSON and synthetic-data sanitizer as the symbol ranker, so the trace reads
    the server's data_state and failure flags instead of guessing.
    """
    from showme.server_routes import _agent_runtime

    raw = await _agent_runtime._execute_showme_function(code, params)
    payload = raw.to_dict() if hasattr(raw, "to_dict") else raw
    return _agent_runtime.sanitize_function_payload(
        code, params, _agent_runtime.json_safe(payload)
    )


def _studio_error(exc: Exception) -> HTTPException:
    return HTTPException(status_code=400, detail=str(exc))


def _not_found(exc: Exception) -> HTTPException:
    return HTTPException(status_code=404, detail=f"not found: {exc.args[0] if exc.args else ''}")


def register(app: FastAPI, deps: AppDeps) -> None:
    from showme.agents import studio, studio_run

    router = APIRouter(prefix="/api/agents/studio")

    def store() -> studio.StudioStore:
        return studio.get_store()

    # -- agents --------------------------------------------------------------
    @router.get("/agents")
    async def list_agents() -> dict[str, Any]:
        return {"agents": store().list_agents()}

    @router.post("/agents")
    async def create_agent(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        try:
            return {"agent": store().save_agent(payload or {})}
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc

    @router.put("/agents/{agent_id}")
    async def update_agent(agent_id: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        try:
            return {"agent": store().save_agent(payload or {}, agent_id=agent_id)}
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc

    @router.delete("/agents/{agent_id}")
    async def delete_agent(agent_id: str) -> dict[str, Any]:
        try:
            store().delete_agent(agent_id)
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc
        return {"deleted": agent_id}

    @router.get("/agents/{agent_id}/export")
    async def export_agent(agent_id: str) -> dict[str, Any]:
        try:
            return store().export_agent(agent_id)
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc

    @router.post("/agents/import")
    async def import_agents(payload: Any = Body(None)) -> dict[str, Any]:
        try:
            return {"agents": store().import_agents(payload)}
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc

    @router.post("/agents/{agent_id}/test")
    async def test_agent(agent_id: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """Run the agent's allowed functions and return the trace."""
        body = payload or {}
        symbol = str(body.get("symbol") or "").strip().upper() or None
        if symbol and len(symbol) > 24:
            raise HTTPException(status_code=400, detail="symbol is too long")
        try:
            agent = store().get_agent(agent_id)
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc
        # Only enabled entries, most relevant to this query first, capped per run.
        memory = store().injected_memory(str(body.get("query") or "").strip()[:500])
        try:
            result = await asyncio.wait_for(
                studio_run.run_agent(
                    {**agent, "id": agent_id},
                    query=str(body.get("query") or "").strip()[:500],
                    symbol=symbol,
                    memory=memory,
                    executor=_studio_executor,
                ),
                timeout=_STUDIO_RUN_BUDGET_S,
            )
        except TimeoutError as exc:
            raise HTTPException(
                status_code=504,
                detail=f"agent run exceeded its {_STUDIO_RUN_BUDGET_S:.0f}s budget",
            ) from exc
        return result

    # -- memory --------------------------------------------------------------
    @router.get("/memory")
    async def list_memory(q: str | None = None) -> dict[str, Any]:
        """All entries; with ``q`` they come back most relevant to the text first (with a score)."""
        if q and q.strip():
            return {"entries": store().search_memory(q[:500]), "query": q[:500]}
        return {"entries": store().list_memory(), "query": None}

    @router.post("/memory")
    async def add_memory(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        try:
            return {"entry": store().add_memory(payload or {})}
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc

    @router.patch("/memory/{entry_id}")
    async def edit_memory(entry_id: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """Edit an entry: ``type`` and/or ``text`` rewrite it in place; ``enabled`` switches its use in runs."""
        body = payload or {}
        try:
            entry: dict[str, Any] | None = None
            if "type" in body or "text" in body:
                entry = store().update_memory(entry_id, body)
            if "enabled" in body or entry is None:
                entry = store().set_memory_enabled(entry_id, bool(body.get("enabled", True)))
            return {"entry": entry}
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc

    @router.delete("/memory/{entry_id}")
    async def delete_memory(entry_id: str) -> dict[str, Any]:
        try:
            store().delete_memory(entry_id)
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc
        return {"deleted": entry_id}

    @router.post("/memory/clear")
    async def clear_memory() -> dict[str, Any]:
        return {"cleared": store().clear_memory()}

    # -- schedules -----------------------------------------------------------
    @router.get("/schedules")
    async def list_schedules() -> dict[str, Any]:
        return {"schedules": store().list_schedules()}

    @router.post("/schedules")
    async def create_schedule(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        try:
            return {"schedule": store().save_schedule(payload or {})}
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc

    @router.patch("/schedules/{schedule_id}")
    async def toggle_schedule(schedule_id: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """Switch a schedule on or off, and/or set ``notify_on_done`` when it is in the body."""
        body = payload or {}
        try:
            if "notify_on_done" in body:
                row = store().set_schedule_notify(schedule_id, bool(body.get("notify_on_done")))
            else:
                row = None
            if "enabled" in body or row is None:
                row = store().set_schedule_enabled(schedule_id, bool(body.get("enabled", True)))
            return {"schedule": row}
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc

    @router.delete("/schedules/{schedule_id}")
    async def delete_schedule(schedule_id: str) -> dict[str, Any]:
        try:
            store().delete_schedule(schedule_id)
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc
        return {"deleted": schedule_id}

    @router.post("/schedules/{schedule_id}/runs")
    async def record_schedule_run(schedule_id: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """Store the outcome of one scheduled run (the UI runs the test path)."""
        body = payload or {}
        schedule = next((s for s in store().list_schedules() if s["id"] == schedule_id), None)
        if schedule is None:
            raise HTTPException(status_code=404, detail=f"not found: {schedule_id}")
        run = {
            "schedule_id": schedule_id,
            "agent_id": schedule["agent_id"],
            "agent_name": schedule["agent_name"],
            "status": "ok" if body.get("status") == "ok" else "error",
            "answered": int(body.get("answered") or 0),
            "failed": int(body.get("failed") or 0),
            "summary": str(body.get("summary") or "")[:300],
            "started_at": str(body.get("started_at") or "") or None,
            "elapsed_ms": float(body.get("elapsed_ms") or 0.0),
        }
        entry = store().record_run(run)
        # Same history as a scheduler run: the result is searchable in the schedule's conversation.
        from showme.agents.scheduler import log_run_to_conversation
        from showme.assistant.conversations import default_store

        await asyncio.to_thread(log_run_to_conversation, store(), default_store(), schedule, entry)
        return {"run": entry}

    @router.get("/schedules/{schedule_id}/runs")
    async def list_schedule_runs(schedule_id: str, limit: int = 50) -> dict[str, Any]:
        return {"runs": store().list_runs(schedule_id=schedule_id, limit=limit)}

    # -- teams ---------------------------------------------------------------
    @router.get("/teams")
    async def list_teams() -> dict[str, Any]:
        """Saved teams plus whether a model provider is configured (no model is called here)."""
        from showme.agents import teams

        return {"teams": store().list_teams(), "llm": await asyncio.to_thread(teams.llm_status)}

    @router.post("/teams")
    async def create_team(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        try:
            return {"team": store().save_team(payload or {})}
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc

    @router.put("/teams/{team_id}")
    async def update_team(team_id: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        try:
            return {"team": store().save_team(payload or {}, team_id=team_id)}
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc

    @router.delete("/teams/{team_id}")
    async def delete_team(team_id: str) -> dict[str, Any]:
        try:
            store().delete_team(team_id)
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc
        return {"deleted": team_id}

    @router.get("/teams/{team_id}/export")
    async def export_team(team_id: str) -> dict[str, Any]:
        try:
            return store().export_team(team_id)
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc

    @router.post("/teams/import")
    async def import_teams(payload: Any = Body(None)) -> dict[str, Any]:
        try:
            return {"teams": store().import_teams(payload)}
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc

    @router.post("/teams/{team_id}/run")
    async def run_team(team_id: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """Run a team in its mode. Members run read-only functions only; leader mode
        calls a model only when a provider key is configured."""
        from showme.agents import teams

        body = payload or {}
        symbol = str(body.get("symbol") or "").strip().upper() or None
        if symbol and len(symbol) > 24:
            raise HTTPException(status_code=400, detail="symbol is too long")
        query = str(body.get("query") or "").strip()[:500]
        try:
            team = store().get_team(team_id)
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc
        agents = {a["id"]: a for a in store().list_agents()}
        memory = store().injected_memory(query)
        llm = await asyncio.to_thread(teams.llm_router_or_none)
        try:
            return await asyncio.wait_for(
                teams.run_team(
                    team,
                    agents,
                    query=query,
                    symbol=symbol,
                    memory=memory,
                    executor=_studio_executor,
                    llm=llm,
                ),
                timeout=_TEAM_RUN_BUDGET_S,
            )
        except TimeoutError as exc:
            raise HTTPException(
                status_code=504,
                detail=f"team run exceeded its {_TEAM_RUN_BUDGET_S:.0f}s budget",
            ) from exc

    # -- workflows -----------------------------------------------------------
    @router.get("/workflows")
    async def list_workflows() -> dict[str, Any]:
        return {"workflows": store().list_workflows()}

    @router.post("/workflows")
    async def create_workflow(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        try:
            return {"workflow": store().save_workflow(payload or {})}
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc

    @router.put("/workflows/{workflow_id}")
    async def update_workflow(workflow_id: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        try:
            return {"workflow": store().save_workflow(payload or {}, workflow_id=workflow_id)}
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        except studio.StudioError as exc:
            raise _studio_error(exc) from exc

    @router.delete("/workflows/{workflow_id}")
    async def delete_workflow(workflow_id: str) -> dict[str, Any]:
        try:
            store().delete_workflow(workflow_id)
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        return {"deleted": workflow_id}

    @router.get("/portfolios")
    async def list_portfolios() -> dict[str, Any]:
        """Portfolios a workflow can run against (the local book today)."""
        from showme.agents import workflows

        try:
            _holdings, meta = await asyncio.to_thread(workflows.load_portfolio, workflows.LOCAL_PORTFOLIO_ID)
        except RuntimeError as exc:
            return {"portfolios": [{"id": workflows.LOCAL_PORTFOLIO_ID, "name": workflows.LOCAL_PORTFOLIO_NAME,
                                    "positions": None, "error": str(exc)}]}
        return {"portfolios": [meta]}

    @router.post("/workflows/{workflow_id}/run")
    async def run_workflow(workflow_id: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """Run a saved workflow once per holding of a portfolio and return the comparison table."""
        from showme.agents import workflows
        from showme.server import _safe_import
        from showme.server_routes.ask import _engine_deps

        body = payload or {}
        portfolio_id = str(body.get("portfolio_id") or workflows.LOCAL_PORTFOLIO_ID)[:40]
        try:
            template = store().get_workflow(workflow_id)
        except studio.NotFound as exc:
            raise _not_found(exc) from exc
        try:
            holdings, meta = await asyncio.to_thread(workflows.load_portfolio, portfolio_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=f"not found: portfolio {portfolio_id}") from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        try:
            prepared = workflows.expand_workflow(template["text"], holdings, meta["name"])
        except workflows.WorkflowRefused as exc:
            raise HTTPException(
                status_code=400,
                detail={"message": "run refused: the workflow cannot run against this portfolio", "problems": exc.problems},
            ) from exc
        engine_deps = _engine_deps(deps, _safe_import)
        from showme.agents import AskRequest, ask

        async def _ask(query: str, use_llm: bool) -> dict[str, Any]:
            result = await ask(AskRequest(query=query), engine_deps, use_llm_planner=use_llm)
            return result.to_dict()

        outcome = await workflows.run_workflow(prepared, _ask, use_llm=workflows.has_llm_key())
        return {
            "workflow": {"id": template["id"], "name": template["name"]},
            "portfolio": meta,
            **outcome,
        }

    app.include_router(router)
