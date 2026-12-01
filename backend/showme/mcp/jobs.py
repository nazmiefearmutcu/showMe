"""Job registry for long MCP tool calls.

A submitted call becomes a job that a worker thread runs through
``McpManager.call`` (same gate, same timeout, same result store). The job
moves ``queued`` -> ``running`` -> ``done`` | ``failed`` | ``timeout``.

Jobs live in memory for live polling and are written through to a small
sqlite file (``mcp_jobs.sqlite``, the same file pattern as the engine job
runner) so a finished job survives a sidecar restart. Without a path the
registry is memory-only, which is what the unit tests use.

Honesty: a job row never carries a value that the server did not return. A
``done`` job holds the inline output (or the ``result_id`` of a stored large
result); a ``timeout`` or ``failed`` job holds only the error text.
"""
from __future__ import annotations

import contextlib
import json
import sqlite3
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

JOB_STATES = ("queued", "running", "done", "failed", "timeout")
TERMINAL_STATES = frozenset({"done", "failed", "timeout"})
MAX_JOBS = 500
ABANDONED_ERROR = "the sidecar restarted before this job finished"

_SCHEMA = """
CREATE TABLE IF NOT EXISTS mcp_jobs (
    job_id TEXT PRIMARY KEY,
    server_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    state TEXT NOT NULL,
    result_id TEXT,
    output TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
)
"""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _row_to_job(row: tuple[Any, ...]) -> dict[str, Any]:
    job_id, server_id, tool, state, result_id, output, error, created_at, updated_at = row
    return {
        "job_id": job_id,
        "server_id": server_id,
        "tool": tool,
        "state": state,
        "result_id": result_id,
        "output": json.loads(output) if output else None,
        "error": error,
        "created_at": created_at,
        "updated_at": updated_at,
        "terminal": state in TERMINAL_STATES,
    }


class JobRegistry:
    def __init__(self, path: Path | None = None) -> None:
        self._path = Path(path) if path is not None else None
        self._lock = threading.RLock()
        self._jobs: dict[str, dict[str, Any]] = {}
        self._order: list[str] = []
        if self._path is not None:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            with contextlib.closing(self._connect()) as con:
                con.execute(_SCHEMA)
                # A worker thread dies with the sidecar. A job still queued or running
                # in the file was therefore abandoned: settle it honestly as failed.
                stamp = _now()
                con.execute(
                    "UPDATE mcp_jobs SET state='failed', error=?, updated_at=? "
                    "WHERE state IN ('queued', 'running')",
                    [ABANDONED_ERROR, stamp],
                )
                con.commit()

    def _connect(self) -> sqlite3.Connection:
        assert self._path is not None
        return sqlite3.connect(str(self._path))

    def _persist(self, job: dict[str, Any]) -> None:
        if self._path is None:
            return
        with contextlib.closing(self._connect()) as con:
            con.execute(
                "INSERT INTO mcp_jobs(job_id, server_id, tool, state, result_id, output, error, created_at, updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET "
                "state=excluded.state, result_id=excluded.result_id, output=excluded.output, "
                "error=excluded.error, updated_at=excluded.updated_at",
                [
                    job["job_id"], job["server_id"], job["tool"], job["state"], job["result_id"],
                    json.dumps(job["output"]) if job["output"] is not None else None,
                    job["error"], job["created_at"], job["updated_at"],
                ],
            )
            con.commit()

    def create(self, *, server_id: str, tool: str) -> dict[str, Any]:
        stamp = _now()
        job = {
            "job_id": uuid.uuid4().hex,
            "server_id": server_id,
            "tool": tool,
            "state": "queued",
            "result_id": None,
            "output": None,
            "error": None,
            "created_at": stamp,
            "updated_at": stamp,
        }
        with self._lock:
            self._jobs[job["job_id"]] = job
            self._order.append(job["job_id"])
            self._prune()
            self._persist(job)
        return self._public(job)

    def update(
        self,
        job_id: str,
        *,
        state: str,
        result_id: str | None = None,
        output: dict[str, Any] | None = None,
        error: str | None = None,
    ) -> dict[str, Any] | None:
        if state not in JOB_STATES:
            raise ValueError(f"unknown job state: {state}")
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                job = self._load(job_id)
                if job is None:
                    return None
                self._jobs[job_id] = job
            job["state"] = state
            if result_id is not None:
                job["result_id"] = result_id
            if output is not None:
                job["output"] = output
            if error is not None:
                job["error"] = error
            job["updated_at"] = _now()
            self._persist(job)
            return self._public(job)

    def get(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                job = self._load(job_id)
                if job is None:
                    return None
                self._jobs[job_id] = job
            return self._public(job)

    def _load(self, job_id: str) -> dict[str, Any] | None:
        if self._path is None:
            return None
        with contextlib.closing(self._connect()) as con:
            row = con.execute(
                "SELECT job_id, server_id, tool, state, result_id, output, error, created_at, updated_at "
                "FROM mcp_jobs WHERE job_id = ?",
                [job_id],
            ).fetchone()
        if row is None:
            return None
        return _row_to_job(row)

    def _prune(self) -> None:
        # Only settled jobs are dropped from memory; a running job is never forgotten.
        while len(self._order) > MAX_JOBS:
            oldest = self._order[0]
            job = self._jobs.get(oldest)
            if job is not None and job["state"] not in TERMINAL_STATES:
                break
            self._order.pop(0)
            self._jobs.pop(oldest, None)

    @staticmethod
    def _public(job: dict[str, Any]) -> dict[str, Any]:
        return {**job, "output": job["output"], "terminal": job["state"] in TERMINAL_STATES}


__all__ = ["JOB_STATES", "TERMINAL_STATES", "JobRegistry"]
