"""MCP server registry, tool enable matrix and gated tool-call routes.

Routes (all behind the sidecar auth token like every /api route):

  GET    /api/mcp/servers                     list servers with runtime status
  POST   /api/mcp/servers                     create (stdio command or http url)
  GET    /api/mcp/servers/{id}                one server (secrets masked)
  PUT    /api/mcp/servers/{id}                partial update
  DELETE /api/mcp/servers/{id}                stop and remove
  POST   /api/mcp/servers/{id}/start|stop|restart
  GET    /api/mcp/servers/{id}/logs           captured stdio and protocol log
  GET    /api/mcp/tools?server_id=            tools/list for a running server
  PUT    /api/mcp/tools/{id}/{tool}           enable or disable one tool
  POST   /api/mcp/tools/{id}/bulk             enable or disable many tools
  POST   /api/mcp/call                        call an enabled tool
  POST   /api/mcp/jobs                        queue a call as a job (202, poll below)
  GET    /api/mcp/jobs/{job_id}               job state; output once done
  GET    /api/mcp/results/{result_id}         page through a stored large result
"""
from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException, Query, Path as PathParam
from pydantic import BaseModel, ConfigDict, Field

from showme.mcp.jsonrpc import McpError
from showme.mcp.manager import ManagerError, get_manager

from . import AppDeps

_ID_PATTERN = r"^[A-Za-z0-9_-]{1,64}$"


class McpServerBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str = Field(..., min_length=1, max_length=64)
    transport: str = Field("stdio", pattern=r"^(stdio|http)$")
    command: str = Field("", max_length=1024)
    args: list[str] = Field(default_factory=list, max_length=64)
    env: dict[str, str] = Field(default_factory=dict, max_length=64)
    url: str = Field("", max_length=2048)
    headers: dict[str, str] = Field(default_factory=dict, max_length=32)
    auto_start: bool = False
    enabled: bool = True


class McpServerPatch(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str | None = Field(None, min_length=1, max_length=64)
    transport: str | None = Field(None, pattern=r"^(stdio|http)$")
    command: str | None = Field(None, max_length=1024)
    args: list[str] | None = Field(None, max_length=64)
    env: dict[str, str] | None = Field(None, max_length=64)
    url: str | None = Field(None, max_length=2048)
    headers: dict[str, str] | None = Field(None, max_length=32)
    auto_start: bool | None = None
    enabled: bool | None = None


class ToolToggleBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    enabled: bool


class ToolBulkBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    enabled: bool
    names: list[str] | None = Field(None, max_length=1000)


class McpCallBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    server_id: str = Field(..., pattern=_ID_PATTERN)
    tool: str = Field(..., min_length=1, max_length=256)
    arguments: dict[str, Any] = Field(default_factory=dict)


class McpJobBody(McpCallBody):
    pass


def _raise(exc: Exception) -> HTTPException:
    if isinstance(exc, ManagerError):
        return HTTPException(status_code=exc.status, detail=exc.detail or str(exc))
    if isinstance(exc, McpError):
        return HTTPException(status_code=502, detail=str(exc))
    if isinstance(exc, KeyError):
        return HTTPException(status_code=404, detail="not found")
    if isinstance(exc, ValueError):
        return HTTPException(status_code=400, detail=str(exc))
    return HTTPException(status_code=500, detail=str(exc))


def register(app: FastAPI, deps: AppDeps) -> None:  # noqa: ARG001 - deps unused by MCP routes
    router = APIRouter()

    @router.get("/api/mcp/servers")
    async def list_servers() -> dict[str, Any]:
        mgr = get_manager()
        try:
            await asyncio.to_thread(mgr.autostart)
            servers = await asyncio.to_thread(mgr.list_servers)
        except Exception as exc:  # noqa: BLE001
            raise _raise(exc) from exc
        return {"servers": servers, "count": len(servers)}

    @router.post("/api/mcp/servers", status_code=201)
    async def create_server(body: McpServerBody) -> dict[str, Any]:
        mgr = get_manager()
        try:
            return await asyncio.to_thread(mgr.create_server, body.model_dump())
        except Exception as exc:  # noqa: BLE001
            raise _raise(exc) from exc

    @router.get("/api/mcp/servers/{sid}")
    async def get_server(sid: str = PathParam(..., pattern=_ID_PATTERN)) -> dict[str, Any]:
        try:
            return await asyncio.to_thread(get_manager().get_server, sid)
        except Exception as exc:  # noqa: BLE001
            raise _raise(exc) from exc

    @router.put("/api/mcp/servers/{sid}")
    async def update_server(body: McpServerPatch, sid: str = PathParam(..., pattern=_ID_PATTERN)) -> dict[str, Any]:
        patch = body.model_dump(exclude_unset=True)
        try:
            return await asyncio.to_thread(get_manager().update_server, sid, patch)
        except Exception as exc:  # noqa: BLE001
            raise _raise(exc) from exc

    @router.delete("/api/mcp/servers/{sid}")
    async def delete_server(sid: str = PathParam(..., pattern=_ID_PATTERN)) -> dict[str, Any]:
        try:
            deleted = await asyncio.to_thread(get_manager().delete_server, sid)
        except Exception as exc:  # noqa: BLE001
            raise _raise(exc) from exc
        if not deleted:
            raise HTTPException(status_code=404, detail="server not found")
        return {"server_id": sid, "deleted": True}

    @router.post("/api/mcp/servers/{sid}/start")
    async def start_server(sid: str = PathParam(..., pattern=_ID_PATTERN)) -> dict[str, Any]:
        try:
            return await asyncio.to_thread(get_manager().start, sid)
        except Exception as exc:  # noqa: BLE001
            raise _raise(exc) from exc

    @router.post("/api/mcp/servers/{sid}/stop")
    async def stop_server(sid: str = PathParam(..., pattern=_ID_PATTERN)) -> dict[str, Any]:
        try:
            return await asyncio.to_thread(get_manager().stop, sid)
        except Exception as exc:  # noqa: BLE001
            raise _raise(exc) from exc

    @router.post("/api/mcp/servers/{sid}/restart")
    async def restart_server(sid: str = PathParam(..., pattern=_ID_PATTERN)) -> dict[str, Any]:
        try:
            return await asyncio.to_thread(get_manager().restart, sid)
        except Exception as exc:  # noqa: BLE001
            raise _raise(exc) from exc

    @router.get("/api/mcp/servers/{sid}/logs")
    async def server_logs(
        sid: str = PathParam(..., pattern=_ID_PATTERN),
        limit: int = Query(200, ge=1, le=500),
        after: int = Query(0, ge=0),
    ) -> dict[str, Any]:
        try:
            return await asyncio.to_thread(get_manager().logs, sid, limit=limit, after=after)
        except Exception as exc:  # noqa: BLE001
            raise _raise(exc) from exc

    @router.get("/api/mcp/tools")
    async def list_tools(
        server_id: str = Query(..., pattern=_ID_PATTERN),
        refresh: bool = Query(False),
    ) -> dict[str, Any]:
        try:
            return await asyncio.to_thread(get_manager().list_tools, server_id, refresh=refresh)
        except Exception as exc:  # noqa: BLE001
            raise _raise(exc) from exc

    @router.put("/api/mcp/tools/{sid}/{tool_name:path}")
    async def set_tool(body: ToolToggleBody, sid: str = PathParam(..., pattern=_ID_PATTERN), tool_name: str = PathParam(..., min_length=1, max_length=256)) -> dict[str, Any]:
        try:
            return await asyncio.to_thread(get_manager().set_tool_enabled, sid, [tool_name], body.enabled)
        except Exception as exc:  # noqa: BLE001
            raise _raise(exc) from exc

    @router.post("/api/mcp/tools/{sid}/bulk")
    async def bulk_tools(body: ToolBulkBody, sid: str = PathParam(..., pattern=_ID_PATTERN)) -> dict[str, Any]:
        mgr = get_manager()
        try:
            if body.names is None:
                return await asyncio.to_thread(mgr.bulk_set_tools, sid, body.enabled, None)
            return await asyncio.to_thread(mgr.set_tool_enabled, sid, body.names, body.enabled)
        except Exception as exc:  # noqa: BLE001
            raise _raise(exc) from exc

    @router.post("/api/mcp/call")
    async def call_tool(body: McpCallBody) -> dict[str, Any]:
        try:
            return await asyncio.to_thread(get_manager().call, body.server_id, body.tool, body.arguments)
        except Exception as exc:  # noqa: BLE001
            raise _raise(exc) from exc

    @router.post("/api/mcp/jobs", status_code=202)
    async def submit_job(body: McpJobBody) -> dict[str, Any]:
        """Queue a gated tool call. The same checks as ``/api/mcp/call`` run first."""
        try:
            return await asyncio.to_thread(get_manager().submit_job, body.server_id, body.tool, body.arguments)
        except Exception as exc:  # noqa: BLE001
            raise _raise(exc) from exc

    @router.get("/api/mcp/jobs/{job_id}")
    async def get_job(job_id: str = PathParam(..., pattern=r"^[0-9a-f]{32}$")) -> dict[str, Any]:
        job = await asyncio.to_thread(get_manager().jobs.get, job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")
        return job

    @router.get("/api/mcp/results/{result_id}")
    async def read_result(
        result_id: str = PathParam(..., pattern=r"^[0-9a-f]{32}$"),
        offset: int = Query(0, ge=0),
        limit: int = Query(20000, ge=1, le=100000),
    ) -> dict[str, Any]:
        page = await asyncio.to_thread(get_manager().results.read, result_id, offset=offset, limit=limit)
        if page is None:
            raise HTTPException(status_code=404, detail="result not found")
        return page

    app.include_router(router)
