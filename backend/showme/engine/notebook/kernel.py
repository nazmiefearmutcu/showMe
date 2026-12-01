"""Notebook kernel sessions: one Python subprocess per session.

Design
  * A session is a child process running ``kernel_runner.py`` with the backend
    interpreter. Variables persist across cells because the process persists.
  * Cells run as background tasks. ``submit`` returns at once with a run id and
    ``poll`` reports the result, so a long cell never hits the sidecar's
    per-request budget and the pane can show KERNEL BUSY while it runs.
  * Each cell has a time limit enforced here. Interrupt and timeout kill the
    child process itself (not a soft flag); the variables are lost and the next
    run starts a fresh process, which the result says explicitly.
  * Nothing starts until the user starts a session from the pane.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import shutil
import sys
import time
import uuid
from pathlib import Path
from typing import Any

from showme.app_paths import app_home

RUNNER_PATH = Path(__file__).with_name("kernel_runner.py")
DEFAULT_TIMEOUT_S = 60.0
MIN_TIMEOUT_S = 1.0
MAX_TIMEOUT_S = 1800.0
START_TIMEOUT_S = 60.0
MAX_SESSIONS = 4
MAX_RUN_RECORDS = 64
# A single reply can carry a PNG; asyncio's default 64 KiB line limit is far too small.
STREAM_LIMIT_BYTES = 64 * 1024 * 1024


class KernelError(RuntimeError):
    """Raised when a session cannot start or a request is invalid."""


def clamp_timeout(value: Any) -> float:
    try:
        seconds = float(value)
    except (TypeError, ValueError):
        return DEFAULT_TIMEOUT_S
    if seconds != seconds:  # NaN
        return DEFAULT_TIMEOUT_S
    return min(MAX_TIMEOUT_S, max(MIN_TIMEOUT_S, seconds))


def work_dir() -> Path:
    path = app_home() / "notebooks" / "work"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _backend_root() -> Path:
    # backend/showme/engine/notebook/kernel.py -> backend/
    return Path(__file__).resolve().parents[3]


def interpreter() -> str:
    """The interpreter that runs cells.

    In a source checkout this is the backend's own interpreter. In a frozen
    sidecar ``sys.executable`` is the sidecar binary, so the first system Python
    on PATH is used instead; when there is none, the caller gets a clear error.
    """
    if not getattr(sys, "frozen", False):
        return sys.executable
    for name in ("python3", "python", "py"):
        found = shutil.which(name)
        if found:
            return found
    raise KernelError("No Python interpreter was found on PATH, so notebook cells cannot run.")


class NotebookKernel:
    def __init__(self, session_id: str) -> None:
        self.session_id = session_id
        self._proc: asyncio.subprocess.Process | None = None
        self._task: asyncio.Task[None] | None = None
        self._runs: dict[str, dict[str, Any]] = {}
        self.state = "not_started"  # not_started | idle | busy | interrupting | dead | stopped
        self.info: dict[str, Any] = {}
        self.execution_count = 0
        self.reset_note: str | None = None
        # The interpreter chosen for this session. Restarts after a timeout or interrupt reuse it.
        self.requested_executable: str | None = None

    # ----- lifecycle -------------------------------------------------------

    @property
    def alive(self) -> bool:
        return self._proc is not None and self._proc.returncode is None

    def describe(self) -> dict[str, Any]:
        return {
            "session_id": self.session_id,
            "kernel_state": self.state,
            "python": self.info.get("python"),
            "pid": self.info.get("pid"),
            "packages": self.info.get("packages", {}),
            "interpreter": self.info.get("interpreter"),
            "execution_count": self.execution_count,
            "working_directory": str(work_dir()),
            "reset_note": self.reset_note,
        }

    async def start(self, executable: str | None = None) -> None:
        if self.alive:
            return
        executable = executable or self.requested_executable or interpreter()
        self.requested_executable = executable
        env = dict(os.environ)
        env["PYTHONPATH"] = os.pathsep.join(p for p in (str(_backend_root()), env.get("PYTHONPATH")) if p)
        env["PYTHONIOENCODING"] = "utf-8"
        env["MPLBACKEND"] = "Agg"
        try:
            self._proc = await asyncio.create_subprocess_exec(
                executable,
                "-u",
                str(RUNNER_PATH),
                cwd=str(work_dir()),
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
                env=env,
                limit=STREAM_LIMIT_BYTES,
            )
        except OSError as exc:
            self.state = "dead"
            raise KernelError(f"The Python runtime could not be started ({type(exc).__name__}).") from exc
        ready = await self._read_message(START_TIMEOUT_S)
        if not ready or ready.get("op") != "ready":
            await self._kill()
            self.state = "dead"
            raise KernelError("The Python runtime started but did not answer the handshake.")
        self.info = {
            "python": ready.get("python"),
            "pid": ready.get("pid"),
            "packages": ready.get("packages", {}),
            "interpreter": executable,
        }
        self.reset_note = None
        self.state = "idle"

    async def stop(self) -> None:
        if self.busy():
            await self.interrupt()
        await self._kill()
        self.state = "stopped"

    async def _kill(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is None or proc.returncode is not None:
            return
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
        with contextlib.suppress(Exception):
            await asyncio.wait_for(proc.wait(), 10.0)

    # ----- cells -----------------------------------------------------------

    def busy(self) -> bool:
        return self._task is not None and not self._task.done()

    def submit(self, code: str, *, timeout_s: Any = None, cell_id: str | None = None) -> dict[str, Any]:
        if self.state == "stopped":
            raise KernelError("This kernel session was stopped. Start the kernel again.")
        if self.busy():
            raise KernelError("The kernel is busy with another cell.")
        run_id = uuid.uuid4().hex
        limit = clamp_timeout(timeout_s)
        self._runs[run_id] = {"status": "running", "run_id": run_id, "cell_id": cell_id, "timeout_s": limit}
        while len(self._runs) > MAX_RUN_RECORDS:
            self._runs.pop(next(iter(self._runs)))
        self._task = asyncio.create_task(self._run(run_id, code, limit, cell_id))
        return dict(self._runs[run_id])

    def poll(self, run_id: str) -> dict[str, Any] | None:
        record = self._runs.get(run_id)
        return dict(record) if record is not None else None

    async def _run(self, run_id: str, code: str, timeout_s: float, cell_id: str | None) -> None:
        started = time.perf_counter()
        result: dict[str, Any]
        run_env: dict[str, Any] = {}
        try:
            restarting = self.state == "dead"
            if not self.alive:
                await self.start()
                if restarting:
                    self.reset_note = "The kernel restarted before this cell; earlier variables are gone."
            # Pin the interpreter this cell runs under, before it runs, so a later kernel start cannot rewrite it.
            run_env = {"python": self.info.get("python"), "packages": self.info.get("packages")}
            self.state = "busy"
            self.execution_count += 1
            request = json.dumps({"op": "exec", "id": run_id, "code": code}, ensure_ascii=True) + "\n"
            proc = self._proc
            if proc is None or proc.stdin is None:
                raise KernelError("The Python runtime is not running.")
            proc.stdin.write(request.encode("ascii"))
            await proc.stdin.drain()
            try:
                reply = await asyncio.wait_for(self._read_result(), timeout_s)
            except asyncio.TimeoutError:
                await self._kill()
                self.state = "dead"
                self.reset_note = "The cell hit its time limit; the kernel was stopped and its variables are lost."
                result = self._failure("timeout", "TimeoutError", f"The cell exceeded its {timeout_s:g} s limit.")
            else:
                if reply is None:
                    interrupted = self.state == "interrupting"
                    await self._kill()
                    self.state = "dead"
                    if interrupted:
                        self.reset_note = "Interrupted; the kernel was stopped and its variables are lost."
                        result = self._failure("interrupted", "KeyboardInterrupt", "Cell interrupted by the user.")
                    else:
                        self.reset_note = "The Python runtime exited unexpectedly; its variables are lost."
                        result = self._failure("crashed", "KernelDied", "The Python runtime exited while the cell ran.")
                else:
                    self.state = "idle"
                    result = {
                        "status": reply.get("status", "error"),
                        "outputs": reply.get("outputs", []),
                        "execution_count": self.execution_count,
                        "duration_ms": reply.get("duration_ms"),
                    }
        except KernelError as exc:
            self.state = "dead"
            result = self._failure("error", "KernelError", str(exc))
        except Exception as exc:  # noqa: BLE001 - report it; a run must never stay pending
            await self._kill()
            self.state = "dead"
            result = self._failure("error", type(exc).__name__, str(exc))
        wall_ms = round((time.perf_counter() - started) * 1000.0, 3)
        result.update(
            {
                "run_id": run_id,
                "cell_id": cell_id,
                "kernel_state": self.state,
                "python": run_env.get("python"),
                # None means the handshake did not report versions; an empty dict would read as "no packages".
                "packages": dict(run_env["packages"]) if isinstance(run_env.get("packages"), dict) else None,
                "wall_ms": wall_ms,
                "reset_note": self.reset_note,
                "timeout_s": timeout_s,
            }
        )
        if result.get("duration_ms") is None:
            result["duration_ms"] = wall_ms
        self._runs[run_id] = result

    def _failure(self, status: str, ename: str, evalue: str) -> dict[str, Any]:
        return {
            "status": status,
            "outputs": [{"type": "error", "ename": ename, "evalue": evalue, "traceback": ""}],
            "execution_count": self.execution_count,
            "duration_ms": None,
        }

    async def interrupt(self) -> bool:
        """Kill the running cell's process. Returns True when a cell was running."""
        if not self.busy():
            return False
        self.state = "interrupting"
        await self._kill()
        return True

    # ----- protocol --------------------------------------------------------

    async def _read_message(self, timeout_s: float) -> dict[str, Any] | None:
        deadline = time.monotonic() + timeout_s
        while True:
            remaining = deadline - time.monotonic()
            proc = self._proc
            if remaining <= 0 or proc is None or proc.stdout is None:
                return None
            try:
                line = await asyncio.wait_for(proc.stdout.readline(), remaining)
            except asyncio.TimeoutError:
                return None
            if not line:
                return None
            try:
                message = json.loads(line)
            except ValueError:
                continue
            if isinstance(message, dict):
                return message

    async def _read_result(self) -> dict[str, Any] | None:
        while True:
            message = await self._read_message(MAX_TIMEOUT_S * 2)
            if message is None:
                return None
            if message.get("op") == "result":
                return message


_SESSIONS: dict[str, NotebookKernel] = {}


def create_session() -> NotebookKernel:
    if len(_SESSIONS) >= MAX_SESSIONS:
        raise KernelError(f"At most {MAX_SESSIONS} kernel sessions can run at once; stop one first.")
    session = NotebookKernel(uuid.uuid4().hex)
    _SESSIONS[session.session_id] = session
    return session


def get_session(session_id: str | None) -> NotebookKernel | None:
    if not session_id:
        return None
    return _SESSIONS.get(str(session_id))


def drop_session(session_id: str | None) -> NotebookKernel | None:
    if not session_id:
        return None
    return _SESSIONS.pop(str(session_id), None)


__all__ = [
    "DEFAULT_TIMEOUT_S",
    "KernelError",
    "MAX_TIMEOUT_S",
    "MIN_TIMEOUT_S",
    "NotebookKernel",
    "clamp_timeout",
    "create_session",
    "drop_session",
    "get_session",
    "interpreter",
    "work_dir",
]
