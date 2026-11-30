"""Runtime lifecycle and gated tool calls for registered MCP servers.

``McpManager`` owns one ``_Runtime`` per server: the live transport and
client, a status (``stopped`` | ``starting`` | ``running`` | ``error``), the
last error and a bounded log buffer fed by the transport. Tool calls go
through ``call``, which refuses disabled tools, validates arguments against
the cached ``inputSchema`` and stores oversized results in ``ResultStore``.

Tool enable state lives in the registry. The default for a tool is *off*
when its name looks write-like (write, delete, send, order, set, ...), and
on otherwise.
"""
from __future__ import annotations

import atexit
import logging
import re
import threading
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from showme.mcp.client import McpClient
from showme.mcp.jobs import JobRegistry
from showme.mcp.jsonrpc import McpError
from showme.mcp.registry import ServerRecord, ServerRegistry, resolve_secret_values
from showme.secret_store import SecretStoreError
from showme.mcp.results import ResultStore
from showme.mcp.schema import validate_arguments
from showme.mcp.transport import HttpTransport, StdioTransport

STATUSES = ("stopped", "starting", "running", "error")
MAX_LOG_LINES = 500
START_TIMEOUT = 30.0
CALL_TIMEOUT = 120.0
REGISTRY_FILE = "mcp_servers.json"

_WRITE_WORDS = frozenset({
    "write", "delete", "remove", "rm", "send", "order", "set", "create", "update",
    "post", "put", "cancel", "place", "transfer", "exec", "execute", "drop", "trade",
    "buy", "sell", "submit", "modify", "kill", "deploy", "publish", "upload", "pay",
    "withdraw", "close", "move", "rename", "append", "insert", "reset",
})
_TOKEN_SPLIT = re.compile(r"[_\-./\s]+|(?<=[a-z0-9])(?=[A-Z])")


def is_write_like(tool_name: str) -> bool:
    """True when any word token of the tool name is a write or trade verb."""
    tokens = [t.lower() for t in _TOKEN_SPLIT.split(tool_name) if t]
    return any(t in _WRITE_WORDS for t in tokens)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class ManagerError(Exception):
    """Client-facing failure with an HTTP-style status code."""

    def __init__(self, message: str, status: int = 400, detail: Any = None) -> None:
        super().__init__(message)
        self.status = status
        self.detail = detail


@dataclass
class _Runtime:
    server_id: str
    status: str = "stopped"
    transport: Any = None
    client: McpClient | None = None
    started_at: str | None = None
    last_error: str | None = None
    server_info: dict[str, Any] | None = None
    tools: list[dict[str, Any]] | None = None
    logs: deque[dict[str, str]] = field(default_factory=lambda: deque(maxlen=MAX_LOG_LINES))
    seq: int = 0


TransportFactory = Callable[[ServerRecord, Callable[[str, str], None]], Any]


def default_transport_factory(rec: ServerRecord, on_log: Callable[[str, str], None]) -> Any:
    """Build the real transport. Env and header values come from the OS keychain at this moment."""
    env, headers, _missing = resolve_secret_values(rec)
    if rec.transport == "http":
        return HttpTransport(rec.url, headers, on_log=on_log)
    return StdioTransport(rec.command, rec.args, env=env, on_log=on_log)


class McpManager:
    def __init__(
        self,
        registry: ServerRegistry,
        *,
        results: ResultStore,
        transport_factory: TransportFactory | None = None,
        start_timeout: float = START_TIMEOUT,
        call_timeout: float = CALL_TIMEOUT,
        jobs: JobRegistry | None = None,
    ) -> None:
        self.registry = registry
        self.results = results
        self.jobs = jobs if jobs is not None else JobRegistry()
        self.transport_factory: TransportFactory = transport_factory or default_transport_factory
        self.start_timeout = float(start_timeout)
        self.call_timeout = float(call_timeout)
        self._runtimes: dict[str, _Runtime] = {}
        self._lock = threading.RLock()
        self._autostarted = False

    # -- helpers -------------------------------------------------------
    def _record(self, server_id: str) -> ServerRecord:
        rec = self.registry.get(server_id)
        if rec is None:
            raise ManagerError("server not found", 404)
        return rec

    def _runtime(self, server_id: str) -> _Runtime:
        with self._lock:
            rt = self._runtimes.get(server_id)
            if rt is None:
                rt = _Runtime(server_id=server_id)
                self._runtimes[server_id] = rt
            return rt

    def _log(self, rt: _Runtime, stream: str, line: str) -> None:
        with self._lock:
            rt.seq += 1
            rt.logs.append({"seq": rt.seq, "at": _now(), "stream": stream, "line": line[:4000]})

    def _refresh_liveness(self, rt: _Runtime) -> None:
        if rt.status == "running" and rt.transport is not None and not rt.transport.alive():
            code = getattr(rt.transport, "_proc", None)
            exit_code = code.poll() if code is not None else None
            rt.status = "error"
            rt.last_error = f"server process exited (code {exit_code})"
            self._log(rt, "system", rt.last_error)

    # -- lifecycle -----------------------------------------------------
    def start(self, server_id: str) -> dict[str, Any]:
        rec = self._record(server_id)
        rt = self._runtime(server_id)
        with self._lock:
            self._refresh_liveness(rt)
            if rt.status in ("running", "starting"):
                return self.status(server_id)
            if not rec.enabled:
                raise ManagerError("server is disabled", 409)
            rt.status = "starting"
            rt.last_error = None

        # Secrets are checked before any process starts, so a missing or locked value is a clear error state.
        try:
            _env, _headers, missing = resolve_secret_values(rec)
        except SecretStoreError as exc:
            return self._fail_start(rt, server_id, f"OS keychain unavailable: {exc}")
        if missing:
            names = ", ".join(sorted(missing))
            return self._fail_start(
                rt, server_id,
                f"missing stored value for {names}; open the server and enter the value again",
            )

        transport = self.transport_factory(rec, lambda stream, line: self._log(rt, stream, line))
        client = McpClient(transport, timeout=self.start_timeout)
        try:
            transport.start()
            info = client.initialize()
        except Exception as exc:  # noqa: BLE001 - any launch failure becomes an error state
            try:
                transport.close()
            except Exception:  # noqa: BLE001
                pass
            with self._lock:
                rt.status = "error"
                rt.last_error = str(exc)
                rt.transport = None
                rt.client = None
            self._log(rt, "system", f"start failed: {exc}")
            return self.status(server_id)

        with self._lock:
            rt.transport = transport
            rt.client = client
            rt.server_info = {
                "name": (client.server_info or {}).get("name"),
                "version": (client.server_info or {}).get("version"),
                "protocol_version": client.protocol_version,
                "capabilities": sorted(client.capabilities),
            }
            rt.status = "running"
            rt.started_at = _now()
            rt.tools = None
        self._log(rt, "system", f"initialized: {info.get('serverInfo', {}).get('name', 'server')}")
        return self.status(server_id)

    def _fail_start(self, rt: _Runtime, server_id: str, message: str) -> dict[str, Any]:
        with self._lock:
            rt.status = "error"
            rt.last_error = message
            rt.transport = None
            rt.client = None
        self._log(rt, "system", f"start failed: {message}")
        return self.status(server_id)

    def stop(self, server_id: str) -> dict[str, Any]:
        self._record(server_id)
        rt = self._runtime(server_id)
        with self._lock:
            transport = rt.transport
            rt.transport = None
            rt.client = None
            rt.status = "stopped"
            rt.started_at = None
            rt.tools = None
        if transport is not None:
            try:
                transport.close()
            except (McpError, OSError) as exc:
                self._log(rt, "error", f"close failed: {exc}")
        self._log(rt, "system", "stopped by user")
        return self.status(server_id)

    def restart(self, server_id: str) -> dict[str, Any]:
        self.stop(server_id)
        return self.start(server_id)

    def autostart(self) -> list[str]:
        """Start every enabled server marked ``auto_start``. Runs once per manager."""
        with self._lock:
            if self._autostarted:
                return []
        # Read the registry before latching the flag: a transient read failure
        # must leave autostart retryable, not silently disabled for this manager.
        records = self.registry.list()
        with self._lock:
            if self._autostarted:
                return []
            self._autostarted = True
        started: list[str] = []
        for rec in records:
            if rec.auto_start and rec.enabled:
                self.start(rec.id)
                started.append(rec.id)
        return started

    def shutdown(self) -> None:
        for rec in self.registry.list():
            with self._lock:
                has = rec.id in self._runtimes
            if has:
                self.stop(rec.id)

    # -- reads ---------------------------------------------------------
    def status(self, server_id: str) -> dict[str, Any]:
        rec = self._record(server_id)
        rt = self._runtime(server_id)
        with self._lock:
            self._refresh_liveness(rt)
            tool_count = len(rt.tools) if rt.tools is not None else None
            return {
                "server_id": server_id,
                "name": rec.name,
                "status": rt.status,
                "started_at": rt.started_at,
                "last_error": rt.last_error,
                "server_info": rt.server_info,
                "tool_count": tool_count,
                "log_lines": len(rt.logs),
                "as_of": _now(),
            }

    def list_servers(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for rec in self.registry.list():
            item = rec.to_public()
            item["runtime"] = self.status(rec.id)
            out.append(item)
        return out

    def logs(self, server_id: str, *, limit: int = 200, after: int = 0) -> dict[str, Any]:
        self._record(server_id)
        rt = self._runtime(server_id)
        with self._lock:
            rows = [row for row in rt.logs if row["seq"] > after]
        rows = rows[-max(1, min(int(limit), MAX_LOG_LINES)):]
        return {"server_id": server_id, "lines": rows, "last_seq": rt.seq, "as_of": _now()}

    def _enabled_for(self, rec: ServerRecord, tool_name: str) -> bool:
        if tool_name in rec.tool_enabled:
            return rec.tool_enabled[tool_name]
        return not is_write_like(tool_name)

    def list_tools(self, server_id: str, *, refresh: bool = False) -> dict[str, Any]:
        rec = self._record(server_id)
        rt = self._runtime(server_id)
        with self._lock:
            self._refresh_liveness(rt)
            if rt.status != "running" or rt.client is None:
                raise ManagerError("server is not running; start it to list tools", 409)
            client = rt.client
            tools = rt.tools if (rt.tools is not None and not refresh) else None
        if tools is None:
            try:
                tools = client.list_tools()
            except McpError as exc:
                raise ManagerError(f"tools/list failed: {exc}", 502) from exc
            with self._lock:
                rt.tools = tools
        rows = []
        for tool in tools:
            name = tool["name"]
            rows.append({
                "name": name,
                "description": tool["description"],
                "input_schema": tool["input_schema"],
                "write_like": is_write_like(name),
                "enabled": self._enabled_for(rec, name),
            })
        return {
            "server_id": server_id,
            "server_name": rec.name,
            "tools": rows,
            "count": len(rows),
            "enabled_count": sum(1 for r in rows if r["enabled"]),
            "as_of": _now(),
        }

    def list_all_tools(self) -> list[dict[str, Any]]:
        """Cached tool rows across running servers (no network round trip for stopped ones)."""
        out: list[dict[str, Any]] = []
        for rec in self.registry.list():
            with self._lock:
                rt = self._runtimes.get(rec.id)
                cached = rt.tools if rt is not None and rt.status == "running" else None
            if cached is None:
                continue
            for tool in cached:
                out.append({
                    "server_id": rec.id,
                    "server_name": rec.name,
                    "name": tool["name"],
                    "enabled": self._enabled_for(rec, tool["name"]),
                    "write_like": is_write_like(tool["name"]),
                })
        return out

    # -- writes --------------------------------------------------------
    def create_server(self, data: dict[str, Any]) -> dict[str, Any]:
        rec = self.registry.create(data)
        return rec.to_public()

    def update_server(self, server_id: str, patch: dict[str, Any]) -> dict[str, Any]:
        try:
            rec = self.registry.update(server_id, patch)
        except KeyError as exc:
            raise ManagerError("server not found", 404) from exc
        return rec.to_public()

    def delete_server(self, server_id: str) -> bool:
        if self.registry.get(server_id) is None:
            return False
        self.stop(server_id)
        with self._lock:
            self._runtimes.pop(server_id, None)
        return self.registry.delete(server_id)

    def get_server(self, server_id: str) -> dict[str, Any]:
        return self._record(server_id).to_public()

    def set_tool_enabled(self, server_id: str, tool_names: list[str], enabled: bool) -> dict[str, Any]:
        self._record(server_id)
        try:
            self.registry.set_tool_enabled(server_id, tool_names, enabled)
        except ValueError as exc:
            raise ManagerError(str(exc), 422) from exc
        return {"server_id": server_id, "updated": len(tool_names), "enabled": enabled}

    def bulk_set_tools(self, server_id: str, enabled: bool, names: list[str] | None = None) -> dict[str, Any]:
        """Enable or disable ``names``; ``None`` means every tool in the cached list."""
        self._record(server_id)
        if names is None:
            rt = self._runtime(server_id)
            with self._lock:
                cached = rt.tools
            if cached is None:
                raise ManagerError("tool list not loaded; list the tools first", 409)
            names = [t["name"] for t in cached]
        return self.set_tool_enabled(server_id, names, enabled)

    # -- calls ---------------------------------------------------------
    def _prepare_call(
        self, server_id: str, tool: str, arguments: dict[str, Any] | None
    ) -> tuple[ServerRecord, _Runtime, McpClient, dict[str, Any]]:
        """Gate one tool call: server running, tool enabled, arguments valid.

        Returns what the call needs to be sent. Raises ``ManagerError`` for
        every refusal, so a job is never queued for a call that would fail
        the gate.
        """
        rec = self._record(server_id)
        rt = self._runtime(server_id)
        if not tool or not isinstance(tool, str):
            raise ManagerError("tool name is required", 422)
        with self._lock:
            self._refresh_liveness(rt)
            if rt.status != "running" or rt.client is None:
                raise ManagerError("server is not running", 409)
            client = rt.client
            cached = rt.tools
        if not self._enabled_for(rec, tool):
            raise ManagerError(f"tool '{tool}' is disabled for this server", 403)
        if cached is None:
            cached = self._load_tools(server_id, rt, client)
        match = next((t for t in cached if t["name"] == tool), None)
        if match is None:
            raise ManagerError(f"unknown tool '{tool}'", 404)

        args = arguments or {}
        if not isinstance(args, dict):
            raise ManagerError("arguments must be an object", 422)
        errors = validate_arguments(match["input_schema"], args)
        if errors:
            raise ManagerError("arguments do not match the tool schema", 422, detail=errors[:20])
        return rec, rt, client, args

    def call(self, server_id: str, tool: str, arguments: dict[str, Any] | None = None) -> dict[str, Any]:
        rec, rt, client, args = self._prepare_call(server_id, tool, arguments)
        try:
            raw = client.call_tool(tool, args, timeout=self.call_timeout)
        except McpError as exc:
            self._log(rt, "error", f"tools/call {tool} failed: {exc}")
            raise ManagerError(f"tool call failed: {exc}", 502) from exc
        return self._finish_call(server_id, rec, tool, raw)

    # -- jobs ----------------------------------------------------------
    def submit_job(self, server_id: str, tool: str, arguments: dict[str, Any] | None = None) -> dict[str, Any]:
        """Queue one gated tool call to run in a worker thread; returns the job row.

        The gate runs before the job exists, so a refused call answers at once
        with its status instead of becoming a failed job.
        """
        self._prepare_call(server_id, tool, arguments)
        job = self.jobs.create(server_id=server_id, tool=tool)
        worker = threading.Thread(
            target=self._run_job,
            args=(job["job_id"], server_id, tool, dict(arguments or {})),
            name=f"mcp-job-{job['job_id'][:8]}",
            daemon=True,
        )
        worker.start()
        return job

    def _run_job(self, job_id: str, server_id: str, tool: str, arguments: dict[str, Any]) -> None:
        self.jobs.update(job_id, state="running")
        try:
            out = self.call(server_id, tool, arguments)
        except ManagerError as exc:
            cause = exc.__cause__
            timed_out = isinstance(cause, McpError) and cause.kind == "timeout"
            self.jobs.update(job_id, state="timeout" if timed_out else "failed", error=str(exc)[:500])
            return
        except Exception as exc:  # noqa: BLE001 - a worker must always settle its job
            self.jobs.update(job_id, state="failed", error=(str(exc) or type(exc).__name__)[:500])
            return
        # A tool that answered with isError is a failed job, not a done one; its
        # own error content is still kept so the caller can read what it said.
        failed = bool(out.get("is_error"))
        self.jobs.update(
            job_id,
            state="failed" if failed else "done",
            result_id=out.get("result_id"),
            error="the tool returned an error result" if failed else None,
            # Only inline results are kept on the job row; a truncated result is
            # read page by page through the results store with its result_id.
            output=None if out.get("truncated") else out,
        )

    def _finish_call(self, server_id: str, rec: ServerRecord, tool: str, raw: dict[str, Any]) -> dict[str, Any]:
        stored = self.results.put(raw)
        is_error = bool(raw.get("isError"))
        out: dict[str, Any] = {
            "server_id": server_id,
            "tool": tool,
            "ok": not is_error,
            "is_error": is_error,
            "data_mode": "external",
            "source": f"mcp:{rec.name}",
            "as_of": _now(),
            "truncated": stored["truncated"],
            "bytes": stored["bytes"],
            "result_id": stored["result_id"],
            "result": None if stored["truncated"] else raw,
        }
        if stored["truncated"]:
            out["preview"] = stored.get("preview", "")
        return out

    def _load_tools(self, server_id: str, rt: _Runtime, client: McpClient) -> list[dict[str, Any]]:
        try:
            tools = client.list_tools()
        except McpError as exc:
            raise ManagerError(f"tools/list failed: {exc}", 502) from exc
        with self._lock:
            rt.tools = tools
        return tools


# -- process-wide singleton ------------------------------------------------
_SINGLETON_LOCK = threading.Lock()
_SINGLETON: McpManager | None = None
_SINGLETON_KEY: str | None = None


def _state_root() -> tuple[Path, Path]:
    from showme.app_paths import app_home

    home = app_home()
    return home / "state" / REGISTRY_FILE, home / "cache" / "mcp_results"


def autostart_at_launch() -> list[str]:
    """Boot hook: start every enabled server marked ``auto_start``.

    Called once from the app lifespan so auto-start servers launch with the app,
    not on the first server listing. It never raises: a registry or start
    failure is logged, and a failed server reports its error on its own status.
    """
    try:
        return get_manager().autostart()
    except Exception as exc:  # noqa: BLE001 - boot must not fail on MCP
        logging.getLogger("showme.mcp.manager").warning("mcp autostart failed: %r", exc)
        return []


def get_manager() -> McpManager:
    """Return the manager bound to the current ``SHOWME_HOME``.

    A new manager is created (and the old one stopped) when the registry
    path changes, which keeps tests with separate homes isolated.
    """
    global _SINGLETON, _SINGLETON_KEY
    registry_path, results_root = _state_root()
    key = str(registry_path)
    with _SINGLETON_LOCK:
        if _SINGLETON is None or _SINGLETON_KEY != key:
            if _SINGLETON is not None:
                _SINGLETON.shutdown()
            _SINGLETON = McpManager(
                ServerRegistry(registry_path),
                results=ResultStore(results_root),
                jobs=JobRegistry(registry_path.parent / "mcp_jobs.sqlite"),
            )
            _SINGLETON_KEY = key
        return _SINGLETON


@atexit.register
def _shutdown_at_exit() -> None:
    manager = _SINGLETON
    if manager is not None:
        try:
            manager.shutdown()
        except Exception:  # noqa: BLE001 - never block interpreter exit
            pass


__all__ = [
    "CALL_TIMEOUT",
    "JobRegistry",
    "ManagerError",
    "McpManager",
    "STATUSES",
    "get_manager",
    "is_write_like",
]
