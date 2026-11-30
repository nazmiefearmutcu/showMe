"""Natural-language `/api/ask` routes.

* POST /api/ask                          stateless one-shot answer (unchanged)
* POST /api/ask/stream                   Server-Sent Events answer with phases,
                                         function trace, provisional deltas and a
                                         final ``done`` envelope
* GET  /api/ask/sessions                 list conversations (``?q=`` searches titles and messages)
* POST /api/ask/sessions                 create a conversation
* GET/PATCH/DELETE /api/ask/sessions/{id}  read, rename, delete
* GET  /api/ask/sessions/{id}/export     Markdown (default) or JSON export
* POST /api/ask/tasks                    start a background task (queued, runs in the server)
* GET  /api/ask/tasks[/{id}]             list tasks, or one task with progress and result
* POST /api/ask/tasks/{id}/pause|resume|cancel|reply   task controls (409 on an invalid state)
* DELETE /api/ask/tasks/{id}             delete a finished task
* PUT  /api/ask/sessions/{id}/turns/{turn_id}/plan
                                         save the edited plan steps and run history of one answer
* GET  /api/ask/tools/usage              calls per function code across saved conversations (limit, offset)
* GET  /api/ask/tools/{code}             one function's manifest parameters, provider and read-only flag
"""
from __future__ import annotations

import asyncio
import logging
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException, Query, Request
from fastapi.responses import PlainTextResponse, StreamingResponse

from . import AppDeps

LOG = logging.getLogger("showme.server.ask")
MAX_QUERY_CHARS = 2_000
MAX_GATE_CODES = 50


def _engine_deps(deps: AppDeps, _safe_import: Any) -> Any:
    if not deps.boot_state.get("engine_attached"):
        raise HTTPException(status_code=503, detail="ShowMe engine not attached")
    factory_mod = _safe_import("showme.engine.services.function_factory")
    if factory_mod is None:
        raise HTTPException(status_code=503, detail="ShowMe modules unavailable")
    try:
        factory = factory_mod.get_factory()
    except Exception as exc:  # noqa: BLE001
        LOG.exception("get_factory failed")
        raise HTTPException(status_code=500, detail=f"factory: {str(exc) or type(exc).__name__}") from exc
    return getattr(factory, "deps", None)


def register(app: FastAPI, deps: AppDeps) -> None:
    from showme.server import _safe_import

    router = APIRouter()

    @router.post("/api/ask")
    async def ask_endpoint(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        from showme.agents import AskRequest, ask
        from showme.agents.orchestrator import normalize_history
        engine_deps = _engine_deps(deps, _safe_import)
        body = payload or {}
        # Optional multi-turn history (G4 OPP wave): sanitized here so a
        # malformed body is dropped, never trusted. The pane persists its
        # thread per session and sends the trailing Q/A pairs.
        req = AskRequest(
            query=str(body.get("query") or ""),
            history=normalize_history(body.get("history")),
        )
        result = await ask(req, engine_deps)
        return result.to_dict()

    @router.post("/api/ask/stream")
    async def ask_stream(request: Request, payload: dict[str, Any] | None = None) -> StreamingResponse:
        from showme.agents.orchestrator import ask, normalize_history
        from showme.assistant.conversations import default_store
        from showme.assistant.service import AskStreamDeps, stream_answer
        from showme.assistant.streaming import sse_frame

        body = payload or {}
        query = str(body.get("query") or "").strip()[:MAX_QUERY_CHARS]
        if not query:
            raise HTTPException(status_code=400, detail="query is required")
        mode = str(body.get("mode") or "lite").lower()
        if mode not in ("lite", "deep"):
            raise HTTPException(status_code=400, detail="mode must be 'lite' or 'deep'")
        store = default_store()
        session_id = body.get("session_id")
        if session_id is not None:
            session_id = str(session_id)
            found = await asyncio.to_thread(store.get_session, session_id)
            if found is None:
                raise HTTPException(status_code=404, detail="session not found")
        engine_deps = _engine_deps(deps, _safe_import)
        history = normalize_history(body.get("history"))
        # The compliance preset is on unless the client explicitly turns it off.
        compliance = body.get("compliance") is not False
        sdeps = AskStreamDeps(ask_fn=ask, store=store)

        async def frames():
            async for event, data in stream_answer(
                query,
                engine_deps=engine_deps,
                sdeps=sdeps,
                history=history,
                mode=mode,
                session_id=session_id,
                compliance=compliance,
            ):
                if await request.is_disconnected():
                    LOG.info("ask stream client disconnected; stopping")
                    return
                yield sse_frame(event, data)

        return StreamingResponse(
            frames(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    @router.get("/api/ask/sessions")
    async def list_sessions(q: str | None = Query(default=None, max_length=200),
                            limit: int = Query(default=100, ge=1, le=500)) -> dict[str, Any]:
        from showme.assistant.conversations import default_store

        rows = await asyncio.to_thread(default_store().list_sessions, q, limit)
        return {"sessions": rows, "count": len(rows), "query": q or ""}

    @router.post("/api/ask/sessions", status_code=201)
    async def create_session(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        from showme.assistant.conversations import default_store

        title = (payload or {}).get("title")
        if title is not None and not isinstance(title, str):
            raise HTTPException(status_code=400, detail="title must be a string")
        return await asyncio.to_thread(default_store().create_session, title)

    @router.get("/api/ask/sessions/{session_id}")
    async def get_session(session_id: str) -> dict[str, Any]:
        from showme.assistant.conversations import default_store

        found = await asyncio.to_thread(default_store().get_session, session_id)
        if found is None:
            raise HTTPException(status_code=404, detail="session not found")
        return found

    @router.patch("/api/ask/sessions/{session_id}")
    async def rename_session(session_id: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        from showme.assistant.conversations import default_store

        title = (payload or {}).get("title")
        if not isinstance(title, str) or not title.strip():
            raise HTTPException(status_code=400, detail="title is required")
        found = await asyncio.to_thread(default_store().rename_session, session_id, title)
        if found is None:
            raise HTTPException(status_code=404, detail="session not found")
        return found

    @router.delete("/api/ask/sessions/{session_id}")
    async def delete_session(session_id: str) -> dict[str, Any]:
        from showme.assistant.conversations import default_store

        deleted = await asyncio.to_thread(default_store().delete_session, session_id)
        if not deleted:
            raise HTTPException(status_code=404, detail="session not found")
        return {"deleted": True, "id": session_id}

    @router.delete("/api/ask/sessions/{session_id}/turns/last")
    async def delete_last_turn(session_id: str) -> dict[str, Any]:
        """Drop the newest stored question/answer pair (Regenerate replaces it instead of appending)."""
        from showme.assistant.conversations import default_store

        found = await asyncio.to_thread(default_store().delete_last_turn, session_id)
        if found is None:
            raise HTTPException(status_code=404, detail="session not found")
        return found

    @router.get("/api/ask/gate")
    async def ask_gate(codes: str = Query(default="", max_length=1024)) -> dict[str, Any]:
        """Backend category gate verdict for plan steps: one decision per requested code.

        Plan execution in the Ask pane asks this before a step may run, so the UI
        never relies on its own copy of the deny list alone. Unknown codes are denied.
        """
        from showme.assistant.ask_policy import decide
        from showme.server import _load_function_index

        wanted: list[str] = []
        for raw in codes.split(","):
            code = raw.strip().upper()
            if code and code not in wanted:
                wanted.append(code)
        wanted = wanted[:MAX_GATE_CODES]
        if not wanted:
            return {"decisions": {}, "count": 0}
        entries = await asyncio.to_thread(_load_function_index)
        categories = {
            str(getattr(entry, "code", "") or "").upper(): getattr(entry, "category", None)
            for entry in (entries or [])
        }
        decisions = {code: decide(code, categories.get(code)).to_dict() for code in wanted}
        return {"decisions": decisions, "count": len(decisions)}

    @router.put("/api/ask/sessions/{session_id}/turns/{turn_id}/plan")
    async def save_turn_plan(session_id: str, turn_id: int, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """Persist the edited plan steps and run history of a saved answer (survives reload)."""
        from showme.assistant.conversations import default_store

        body = payload or {}
        try:
            saved = await asyncio.to_thread(
                default_store().update_turn_plan,
                session_id,
                turn_id,
                body.get("steps"),
                body.get("runs"),
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if saved is None:
            raise HTTPException(status_code=404, detail="answer not found in this conversation")
        return {
            "turn_id": saved["turn_id"],
            "steps": len(saved["steps"]),
            "runs": len(saved["runs"]),
            "updated_at": saved["updated_at"],
        }

    @router.delete("/api/ask/sessions/{session_id}/turns")
    async def clear_turns(session_id: str) -> dict[str, Any]:
        """Remove every stored turn so Clear in the pane matches the saved conversation."""
        from showme.assistant.conversations import default_store

        found = await asyncio.to_thread(default_store().clear_turns, session_id)
        if found is None:
            raise HTTPException(status_code=404, detail="session not found")
        return found

    @router.get("/api/ask/sessions/{session_id}/export", response_model=None)
    async def export_session(session_id: str, format: str = Query(default="md", pattern="^(md|json)$")):
        from showme.assistant.conversations import default_store

        store = default_store()
        if format == "json":
            found = await asyncio.to_thread(store.get_session, session_id)
            if found is None:
                raise HTTPException(status_code=404, detail="session not found")
            return found
        text = await asyncio.to_thread(store.export_markdown, session_id)
        if text is None:
            raise HTTPException(status_code=404, detail="session not found")
        return PlainTextResponse(text, media_type="text/markdown; charset=utf-8")

    # -- Background tasks (assistant/tasks.py) --------------------------------

    def _task_error(exc: Exception) -> HTTPException:
        from showme.assistant.tasks import InvalidTransition, TaskError, TaskNotFound

        if isinstance(exc, TaskNotFound):
            return HTTPException(status_code=404, detail="task not found")
        if isinstance(exc, InvalidTransition):
            return HTTPException(status_code=409, detail=str(exc))
        if isinstance(exc, TaskError):
            return HTTPException(status_code=400, detail=str(exc))
        return HTTPException(status_code=500, detail=str(exc) or type(exc).__name__)

    @router.post("/api/ask/tasks", status_code=201)
    async def create_task(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        from showme.assistant.conversations import default_store
        from showme.assistant.tasks import MODES, TaskError, get_runner

        body = payload or {}
        query = str(body.get("query") or "").strip()[:MAX_QUERY_CHARS]
        if not query:
            raise HTTPException(status_code=400, detail="query is required")
        mode = str(body.get("mode") or "lite").lower()
        if mode not in MODES:
            raise HTTPException(status_code=400, detail="mode must be 'lite' or 'deep'")
        session_id = body.get("session_id")
        if session_id is not None:
            session_id = str(session_id)
            found = await asyncio.to_thread(default_store().get_session, session_id)
            if found is None:
                raise HTTPException(status_code=404, detail="session not found")
        engine_deps = _engine_deps(deps, _safe_import)
        runner = get_runner()
        try:
            task = await asyncio.to_thread(runner.submit, query, session_id=session_id, mode=mode)
        except TaskError as exc:
            raise _task_error(exc) from exc
        await runner.start(task["id"], engine_deps)
        return task

    @router.get("/api/ask/tasks")
    async def list_tasks(state: str | None = Query(default=None, max_length=20),
                         limit: int = Query(default=50, ge=1, le=200)) -> dict[str, Any]:
        from showme.assistant.tasks import STATES, get_runner

        if state is not None and state not in STATES:
            raise HTTPException(status_code=400, detail="unknown state")
        rows = await asyncio.to_thread(get_runner().store.list, state=state, limit=limit)
        return {"tasks": rows, "count": len(rows)}

    @router.get("/api/ask/tasks/{task_id}")
    async def get_task(task_id: str) -> dict[str, Any]:
        from showme.assistant.tasks import get_runner

        found = await asyncio.to_thread(get_runner().store.get, task_id)
        if found is None:
            raise HTTPException(status_code=404, detail="task not found")
        return found

    @router.post("/api/ask/tasks/{task_id}/pause")
    async def pause_task(task_id: str) -> dict[str, Any]:
        from showme.assistant.tasks import TaskError, get_runner

        try:
            return await asyncio.to_thread(get_runner().pause, task_id)
        except TaskError as exc:
            raise _task_error(exc) from exc

    @router.post("/api/ask/tasks/{task_id}/resume")
    async def resume_task(task_id: str) -> dict[str, Any]:
        from showme.assistant.tasks import TaskError, get_runner

        engine_deps = _engine_deps(deps, _safe_import)
        try:
            return await get_runner().resume(task_id, engine_deps)
        except TaskError as exc:
            raise _task_error(exc) from exc

    @router.post("/api/ask/tasks/{task_id}/cancel")
    async def cancel_task(task_id: str) -> dict[str, Any]:
        from showme.assistant.tasks import TaskError, get_runner

        # Runs on the event loop: cancel() touches the asyncio task and its wake event,
        # which are not thread-safe. The store write is one short SQLite statement.
        try:
            return get_runner().cancel(task_id)
        except TaskError as exc:
            raise _task_error(exc) from exc

    @router.post("/api/ask/tasks/{task_id}/reply")
    async def reply_task(task_id: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        from showme.assistant.tasks import TaskError, get_runner

        text = (payload or {}).get("reply")
        if not isinstance(text, str):
            raise HTTPException(status_code=400, detail="reply must be a string")
        engine_deps = _engine_deps(deps, _safe_import)
        try:
            return await get_runner().reply(task_id, text, engine_deps)
        except TaskError as exc:
            raise _task_error(exc) from exc

    @router.delete("/api/ask/tasks/{task_id}")
    async def delete_task(task_id: str) -> dict[str, Any]:
        from showme.assistant.tasks import TaskError, get_runner

        try:
            deleted = await asyncio.to_thread(get_runner().store.delete, task_id)
        except TaskError as exc:
            raise _task_error(exc) from exc
        if not deleted:
            raise HTTPException(status_code=404, detail="task not found")
        return {"deleted": True, "id": task_id}

    @router.get("/api/ask/tools/usage")
    async def tool_usage(limit: int = Query(default=100, ge=1, le=500),
                         offset: int = Query(default=0, ge=0, le=100000)) -> dict[str, Any]:
        """Calls per function code, counted from saved answers' traces only. Paged; cached until answers change."""
        from datetime import datetime, timezone

        from showme.assistant.conversations import default_store
        from showme.assistant.tool_catalog import usage_payload

        rows, cached = await asyncio.to_thread(default_store().usage_rows)
        as_of = datetime.now(tz=timezone.utc).isoformat(timespec="seconds")
        return usage_payload(rows, as_of, limit=limit, offset=offset, cached=cached)

    @router.get("/api/ask/tools/{code}")
    async def tool_detail(code: str) -> dict[str, Any]:
        """Parameters, provider chain, read-only status and saved usage for one function code. No provider call."""
        from datetime import datetime, timezone

        from showme.assistant.conversations import default_store
        from showme.assistant.tool_catalog import normalise_code, tool_detail as build_detail

        try:
            normalise_code(code)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        def build() -> dict[str, Any]:
            try:
                rows, _cached = default_store().usage_rows()
            except Exception:  # noqa: BLE001 - a broken store means usage is unknown, not zero
                rows = None
            as_of = datetime.now(tz=timezone.utc).isoformat(timespec="seconds")
            return build_detail(code, rows, as_of)

        return await asyncio.to_thread(build)

    app.include_router(router)
