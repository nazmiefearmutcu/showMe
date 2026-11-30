"""Background ASK tasks: a stored question that runs while the user does other things.

A task is one ASK question with a state, a progress log, a result and an
optional reply. States:

    queued       accepted, not started yet
    running      the ask pipeline is working (per-function progress is appended)
    paused       the run holds after its current step; resume continues it
    needs_input  the pipeline needs a missing parameter (for example a symbol);
                 a reply supplies it and the task runs again
    done         final answer saved in ``result``
    failed       the pipeline raised or produced no answer; ``error`` says why
    cancelled    stopped by the user; no answer is produced

``TRANSITIONS`` is the only place the rules live. Every write goes through
:meth:`TaskStore.transition`, which re-reads the state inside an immediate
SQLite transaction, so two requests cannot both move the same task.

Budget: a task asks for ``lite`` or ``deep``. A ``deep`` task falls back to
``lite`` once the task has spent ``TASK_LLM_CAP_USD`` or the daily LLM cap
(``showme.llm.daily_cap_usd`` against the ``CostLedger``) is reached. Lite runs
make no model call. Inside a run, every model call (planner, tool turns,
narration, router) reserves an estimate of its cost from the task ceiling before
it is sent (``showme.run_budget.reserve_call``); a call that would pass the
ceiling is not sent, and spend is written to the task as it is recorded, even
after a cancel.

Safety: tasks run the same ASK pipeline as an interactive question, so the
destructive-function gate (``ask_policy``) and the planner step guard apply.
Nothing here can place an order or change an account.

Storage: ``<app_home>/state/assistant_tasks.sqlite``, next to the conversation
store. A task interrupted by an app restart while queued or running is marked
failed on startup; paused and needs-input tasks wait for the user.
"""
from __future__ import annotations

import asyncio
import json
import logging
import sqlite3
import threading
import uuid
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from ..run_budget import RunBudget, bound_budget

LOG = logging.getLogger("showme.assistant.tasks")

STATES: tuple[str, ...] = ("queued", "running", "paused", "needs_input", "done", "failed", "cancelled")
TERMINAL_STATES = frozenset({"done", "failed", "cancelled"})
ACTIVE_STATES = frozenset({"queued", "running", "paused", "needs_input"})

TRANSITIONS: dict[str, frozenset[str]] = {
    "queued": frozenset({"running", "cancelled"}),
    "running": frozenset({"paused", "needs_input", "done", "failed", "cancelled"}),
    "paused": frozenset({"running", "cancelled"}),
    "needs_input": frozenset({"running", "cancelled"}),
    "done": frozenset(),
    "failed": frozenset(),
    "cancelled": frozenset(),
}

MODES = ("lite", "deep")
QUERY_MAX = 2_000
REPLY_MAX = 1_000
PROGRESS_MAX = 300
PROGRESS_LIST_TAIL = 20
LIST_LIMIT_MAX = 200
TASK_LLM_CAP_USD = 0.25
INTERRUPTED_ERROR = "interrupted: the app restarted while this task was running"
MISSING_SYMBOL_QUESTION = "Which symbol should showMe look up? Reply with a ticker, for example AAPL."

_SCHEMA = """
CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    query TEXT NOT NULL,
    mode TEXT NOT NULL,
    state TEXT NOT NULL,
    progress_json TEXT NOT NULL DEFAULT '[]',
    result_json TEXT,
    question TEXT,
    reply TEXT,
    error TEXT,
    cost_usd REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_state_idx ON tasks(state, updated_at);
"""


class TaskError(Exception):
    """A request the task store or runner cannot honour (bad input)."""


class InvalidTransition(TaskError):
    """A state change the transition table does not allow."""


class TaskNotFound(TaskError):
    """No task has this id."""


def can_transition(src: str, dst: str) -> bool:
    return dst in TRANSITIONS.get(src, frozenset())


def allowed_actions(state: str) -> list[str]:
    """Controls the UI may show for a task in this state."""
    actions: list[str] = []
    if state == "running":
        actions.append("pause")
    if state == "paused":
        actions.append("resume")
    if state == "needs_input":
        actions.append("reply")
    if state in ACTIVE_STATES:
        actions.append("cancel")
    if state in TERMINAL_STATES:
        actions.append("delete")
    return actions


def _now() -> str:
    return datetime.now(tz=timezone.utc).isoformat(timespec="microseconds")


def _dumps(value: Any) -> str | None:
    return None if value is None else json.dumps(value, ensure_ascii=False, default=str)


def _loads(raw: str | None) -> Any:
    if raw is None:
        return None
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return None


def _row_to_record(row: sqlite3.Row, *, progress_tail: int | None = None) -> dict[str, Any]:
    progress = _loads(row["progress_json"]) or []
    total = len(progress)
    if progress_tail is not None:
        progress = progress[-progress_tail:]
    state = row["state"]
    return {
        "id": row["id"],
        "session_id": row["session_id"],
        "query": row["query"],
        "mode": row["mode"],
        "state": state,
        "terminal": state in TERMINAL_STATES,
        "actions": allowed_actions(state),
        "progress": progress,
        "progress_count": total,
        "result": _loads(row["result_json"]),
        "question": row["question"],
        "reply": row["reply"],
        "error": row["error"],
        "cost_usd": round(float(row["cost_usd"] or 0.0), 6),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


class TaskStore:
    """SQLite-backed task records. Each operation opens its own short connection."""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as conn:
            conn.executescript(_SCHEMA)

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.path, timeout=5)
        conn.row_factory = sqlite3.Row
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def create(self, query: str, *, session_id: str | None = None, mode: str = "lite") -> dict[str, Any]:
        text = (query or "").strip()[:QUERY_MAX]
        if not text:
            raise TaskError("query is required")
        if mode not in MODES:
            raise TaskError("mode must be 'lite' or 'deep'")
        task_id = uuid.uuid4().hex
        now = _now()
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO tasks (id, session_id, query, mode, state, progress_json, cost_usd, "
                "created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', '[]', 0, ?, ?)",
                (task_id, session_id, text, mode, now, now),
            )
        found = self.get(task_id)
        if found is None:  # pragma: no cover - the row was just inserted
            raise TaskNotFound(task_id)
        return found

    def get(self, task_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
        return _row_to_record(row) if row is not None else None

    def list(self, *, state: str | None = None, limit: int = 50) -> list[dict[str, Any]]:
        sql = "SELECT * FROM tasks"
        params: list[Any] = []
        if state:
            sql += " WHERE state = ?"
            params.append(state)
        sql += " ORDER BY updated_at DESC, rowid DESC LIMIT ?"
        params.append(max(1, min(int(limit), LIST_LIMIT_MAX)))
        with self._connect() as conn:
            rows = conn.execute(sql, params).fetchall()
        return [_row_to_record(row, progress_tail=PROGRESS_LIST_TAIL) for row in rows]

    def transition(
        self,
        task_id: str,
        to_state: str,
        *,
        reply: str | None = None,
        question: str | None = None,
        clear_question: bool = False,
        result: dict[str, Any] | None = None,
        error: str | None = None,
        cost_usd: float | None = None,
    ) -> dict[str, Any]:
        """Move a task to ``to_state`` if the table allows it, checked inside one transaction."""
        if to_state not in STATES:
            raise InvalidTransition(f"unknown state {to_state}")
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT state FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if row is None:
                raise TaskNotFound(task_id)
            current = row["state"]
            if not can_transition(current, to_state):
                raise InvalidTransition(f"a {current} task cannot move to {to_state}")
            sets = ["state = ?", "updated_at = ?"]
            params: list[Any] = [to_state, _now()]
            if reply is not None:
                sets.append("reply = ?")
                params.append(reply)
            if question is not None or clear_question:
                sets.append("question = ?")
                params.append(question)
            if result is not None:
                sets.append("result_json = ?")
                params.append(_dumps(result))
            if error is not None:
                sets.append("error = ?")
                params.append(error)
            if cost_usd is not None:
                sets.append("cost_usd = ?")
                params.append(float(cost_usd))
            params.append(task_id)
            conn.execute(f"UPDATE tasks SET {', '.join(sets)} WHERE id = ?", params)
        found = self.get(task_id)
        if found is None:  # pragma: no cover - the row was just updated
            raise TaskNotFound(task_id)
        return found

    def append_progress(self, task_id: str, event: dict[str, Any]) -> None:
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT progress_json FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if row is None:
                raise TaskNotFound(task_id)
            items = _loads(row["progress_json"]) or []
            items.append({**event, "at": _now()})
            items = items[-PROGRESS_MAX:]
            conn.execute(
                "UPDATE tasks SET progress_json = ?, updated_at = ? WHERE id = ?",
                (json.dumps(items, ensure_ascii=False, default=str), _now(), task_id),
            )

    def delete(self, task_id: str) -> bool:
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT state FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if row is None:
                return False
            if row["state"] not in TERMINAL_STATES:
                raise InvalidTransition("only a finished task can be deleted; cancel it first")
            conn.execute("DELETE FROM tasks WHERE id = ?", (task_id,))
        return True

    def raise_cost(self, task_id: str, total_usd: float) -> None:
        """Record spend that a finished or stopped run incurred. Never lowers the stored total."""
        with self._connect() as conn:
            conn.execute(
                "UPDATE tasks SET cost_usd = MAX(cost_usd, ?) WHERE id = ?",
                (float(total_usd), task_id),
            )

    def reconcile_interrupted(self) -> int:
        """Mark tasks that were queued or running when the process stopped as failed."""
        with self._connect() as conn:
            cur = conn.execute(
                "UPDATE tasks SET state = 'failed', error = ?, updated_at = ? "
                "WHERE state IN ('queued', 'running')",
                (INTERRUPTED_ERROR, _now()),
            )
            return int(cur.rowcount or 0)


# ---------------------------------------------------------------------------
# Input requirements, budget and result shape
# ---------------------------------------------------------------------------

def missing_input_question(plan: Any) -> str | None:
    """Question to ask when a plan cannot run without a parameter the user has not given."""
    intent = str(getattr(plan, "intent", "") or "")
    args = getattr(plan, "args", None) or {}
    if intent in ("lookup", "compare") and not args.get("symbols"):
        return MISSING_SYMBOL_QUESTION
    return None


def default_missing_input(query: str) -> str | None:
    from ..agents.planner import plan_for

    return missing_input_question(plan_for(query))


def llm_mode_for(requested: str, spent_usd: float, *, task_cap: float = TASK_LLM_CAP_USD) -> tuple[str, str | None]:
    """Return ``(effective_mode, note)``. ``deep`` is downgraded to ``lite`` once a cap is reached."""
    if requested != "deep":
        return "lite", None
    if spent_usd >= task_cap:
        return "lite", f"task LLM cap of ${task_cap:.2f} reached; continuing without a model"
    try:
        from showme.llm import CostLedger, daily_cap_usd

        spent_today = CostLedger.load().today_spend()
        cap = daily_cap_usd()
    except Exception as exc:  # noqa: BLE001 - an unreadable ledger must not allow unbounded spend
        LOG.warning("cost ledger unavailable for task budget: %s", exc)
        return "lite", "LLM cost ledger unavailable; continuing without a model"
    if spent_today >= cap:
        return "lite", "daily LLM cap reached; continuing without a model"
    return "deep", None


def summarize_envelope(envelope: dict[str, Any]) -> dict[str, Any]:
    """The part of an ASK ``done`` envelope a task keeps (answer, method, cost, trace)."""
    return {
        "answer": envelope.get("answer"),
        "method": envelope.get("method"),
        "method_label": envelope.get("method_label"),
        "method_reason": envelope.get("method_reason"),
        "provider": envelope.get("provider"),
        "model_used": envelope.get("model_used"),
        "cost_usd": round(float(envelope.get("cost_usd") or 0.0), 6),
        "warnings": [str(w) for w in (envelope.get("warnings") or [])][:10],
        "trace": envelope.get("trace") or {},
        "generated_at": envelope.get("generated_at"),
        "elapsed_ms": envelope.get("elapsed_ms"),
    }


_PROGRESS_KEYS = ("n", "code", "origin", "status", "rows", "elapsed_ms", "as_of", "data_mode")


def _progress_from_function(data: dict[str, Any]) -> dict[str, Any]:
    return {"kind": "function", **{k: data.get(k) for k in _PROGRESS_KEYS}}


PipelineFn = Callable[[str, str, str | None, Any], AsyncIterator[tuple[str, dict[str, Any]]]]
MissingInputFn = Callable[[str], str | None]
ModeFn = Callable[[str, float], tuple[str, str | None]]


def default_pipeline(
    query: str, mode: str, session_id: str | None, context: Any
) -> AsyncIterator[tuple[str, dict[str, Any]]]:
    """Production pipeline: the same ASK answer stream the interactive pane uses."""
    from showme.agents.orchestrator import ask
    from showme.assistant.conversations import default_store
    from showme.assistant.service import AskStreamDeps, stream_answer

    sdeps = AskStreamDeps(ask_fn=ask, store=default_store())
    return stream_answer(query, engine_deps=context, sdeps=sdeps, mode=mode, session_id=session_id)


class TaskRunner:
    """Runs tasks as asyncio tasks inside the server's event loop."""

    def __init__(
        self,
        store: TaskStore,
        *,
        pipeline: PipelineFn = default_pipeline,
        missing_input: MissingInputFn = default_missing_input,
        mode_for: ModeFn = llm_mode_for,
        task_cap_usd: float = TASK_LLM_CAP_USD,
    ) -> None:
        self.store = store
        self.task_cap_usd = float(task_cap_usd)
        self.pipeline = pipeline
        self.missing_input = missing_input
        self.mode_for = mode_for
        self._runs: dict[str, asyncio.Task[None]] = {}
        self._wake: dict[str, asyncio.Event] = {}

    # -- public controls -------------------------------------------------
    def submit(self, query: str, *, session_id: str | None = None, mode: str = "lite") -> dict[str, Any]:
        return self.store.create(query, session_id=session_id, mode=mode)

    async def start(self, task_id: str, context: Any = None) -> None:
        current = self._runs.get(task_id)
        if current is not None and not current.done():
            return
        self._runs[task_id] = asyncio.get_running_loop().create_task(
            self._run(task_id, context), name=f"ask-task-{task_id}")

    def pause(self, task_id: str) -> dict[str, Any]:
        """Pause after the current step finishes (a step already in flight is not interrupted)."""
        return self.store.transition(task_id, "paused")

    async def resume(self, task_id: str, context: Any = None) -> dict[str, Any]:
        rec = self._require(task_id)
        if rec["state"] != "paused":
            raise InvalidTransition(f"only a paused task can be resumed (this one is {rec['state']})")
        found = self.store.transition(task_id, "running")
        self._event(task_id).set()
        await self.start(task_id, context)
        return found

    def cancel(self, task_id: str) -> dict[str, Any]:
        found = self.store.transition(task_id, "cancelled")
        self._event(task_id).set()
        run = self._runs.get(task_id)
        if run is not None and not run.done():
            run.cancel()
        return found

    async def reply(self, task_id: str, text: str, context: Any = None) -> dict[str, Any]:
        rec = self._require(task_id)
        if rec["state"] != "needs_input":
            raise InvalidTransition(f"only a task that needs input accepts a reply (this one is {rec['state']})")
        clean = (text or "").strip()[:REPLY_MAX]
        if not clean:
            raise TaskError("reply is required")
        found = self.store.transition(task_id, "running", reply=clean, clear_question=True)
        await self.start(task_id, context)
        return found

    async def wait_idle(self, task_id: str) -> None:
        """Wait until the asyncio run for a task has finished (used by tests)."""
        run = self._runs.get(task_id)
        if run is not None:
            try:
                await run
            except asyncio.CancelledError:
                pass

    # -- internals ---------------------------------------------------------
    def _require(self, task_id: str) -> dict[str, Any]:
        rec = self.store.get(task_id)
        if rec is None:
            raise TaskNotFound(task_id)
        return rec

    def _event(self, task_id: str) -> asyncio.Event:
        return self._wake.setdefault(task_id, asyncio.Event())

    def _append(self, task_id: str, event: dict[str, Any]) -> None:
        try:
            self.store.append_progress(task_id, event)
        except TaskNotFound:
            pass

    def _fail(self, task_id: str, message: str) -> None:
        try:
            self.store.transition(task_id, "failed", error=message)
        except (InvalidTransition, TaskNotFound):
            pass

    async def _gate(self, task_id: str) -> str:
        """Hold while paused; return the state to continue with (or ``cancelled``)."""
        while True:
            event = self._event(task_id)
            event.clear()
            rec = self.store.get(task_id)
            if rec is None:
                return "cancelled"
            if rec["state"] != "paused":
                return str(rec["state"])
            await event.wait()

    def _budget_for(self, task_id: str) -> RunBudget:
        """The task ceiling, counting what it already spent in earlier runs (pause, reply, resume).

        Every addition is written to the store as it happens, so spend that arrives after the
        run was cancelled (a worker thread still finishing a model call) is kept on the task too.
        """
        rec = self.store.get(task_id)
        spent = float(rec["cost_usd"] or 0.0) if rec is not None else 0.0
        return RunBudget(self.task_cap_usd, spent=spent,
                         on_change=lambda total: self._persist_spend(task_id, total))

    def _persist_spend(self, task_id: str, total: float) -> None:
        try:
            self.store.raise_cost(task_id, total)
        except Exception as exc:  # noqa: BLE001 - a failed write is logged; the model call itself is unaffected
            LOG.warning("task %s spend not saved: %s", task_id, exc)

    def _settle(self, task_id: str, budget: RunBudget) -> None:
        """Keep the spend of a run that ended by pause, cancel, failure or completion (also see _persist_spend)."""
        try:
            self.store.raise_cost(task_id, budget.spent)
        except TaskNotFound:
            pass

    async def _run(self, task_id: str, context: Any) -> None:
        me = asyncio.current_task()
        budget = self._budget_for(task_id)
        try:
            with bound_budget(budget):
                await self._execute(task_id, context, budget)
        except asyncio.CancelledError:
            LOG.info("task %s cancelled", task_id)
            raise
        except Exception as exc:  # noqa: BLE001 - a crashing task is a failed task, never a dead server
            LOG.exception("task %s crashed", task_id)
            self._fail(task_id, str(exc) or type(exc).__name__)
        finally:
            self._settle(task_id, budget)
            if self._runs.get(task_id) is me:
                self._runs.pop(task_id, None)

    def _input_question(self, query: str) -> str | None:
        try:
            return self.missing_input(query)
        except Exception as exc:  # noqa: BLE001 - the check is advisory; run the question as asked
            LOG.warning("input check failed: %s", exc)
            return None

    async def _execute(self, task_id: str, context: Any, budget: RunBudget | None = None) -> None:
        budget = budget or self._budget_for(task_id)
        rec = self._require(task_id)
        if rec["state"] == "queued":
            rec = self.store.transition(task_id, "running")
        elif rec["state"] != "running":
            return
        query = rec["query"]
        if rec["reply"]:
            query = f"{query}\n\nUser reply: {rec['reply']}"
        # The check runs on the reply too: a reply that still names no symbol asks again.
        question = self._input_question(query)
        if question:
            self.store.transition(task_id, "needs_input", question=question)
            self._append(task_id, {"kind": "input", "question": question})
            return

        mode, note = self.mode_for(rec["mode"], float(rec["cost_usd"] or 0.0))
        if note:
            self._append(task_id, {"kind": "budget", "mode": mode, "note": note})
        self._append(task_id, {"kind": "start", "mode": mode})

        envelope: dict[str, Any] | None = None
        error: str | None = None
        events = self.pipeline(query, mode, rec["session_id"], context)
        try:
            async for event, data in events:
                state = await self._gate(task_id)
                if state != "running":
                    return
                if event == "function":
                    self._append(task_id, _progress_from_function(data))
                elif event == "phase":
                    self._append(task_id, {"kind": "phase", "name": data.get("name"), "status": data.get("status")})
                elif event == "error":
                    error = str(data.get("message") or data.get("code") or "ask failed")
                elif event == "done":
                    envelope = data
        finally:
            aclose = getattr(events, "aclose", None)
            if aclose is not None:
                await aclose()

        # A pause or cancel can land after the last event was read: hold or stop before finishing.
        if await self._gate(task_id) != "running":
            return
        if error is not None or envelope is None:
            self._fail(task_id, error or "the ask pipeline produced no answer")
            return
        summary = summarize_envelope(envelope)
        current = self._require(task_id)
        if current["state"] != "running":
            return
        # The run budget already counts every model call the run made (ledger and reservations), so the
        # stored total is not summed again; the answer's own cost is only a floor for the record.
        self.store.transition(
            task_id, "done", result=summary,
            cost_usd=max(float(current["cost_usd"] or 0.0), budget.spent, float(summary["cost_usd"])),
        )


_RUNNER: TaskRunner | None = None
_RUNNER_LOCK = threading.Lock()


def get_runner() -> TaskRunner:
    """Process-wide runner over the app data store (re-created if the data folder changes)."""
    global _RUNNER
    from showme.app_paths import state_path

    target = state_path("assistant_tasks.sqlite")
    with _RUNNER_LOCK:
        if _RUNNER is None or _RUNNER.store.path != target:
            store = TaskStore(target)
            store.reconcile_interrupted()
            _RUNNER = TaskRunner(store)
        return _RUNNER


__all__ = [
    "ACTIVE_STATES",
    "InvalidTransition",
    "MISSING_SYMBOL_QUESTION",
    "MODES",
    "STATES",
    "TASK_LLM_CAP_USD",
    "TERMINAL_STATES",
    "TRANSITIONS",
    "TaskError",
    "TaskNotFound",
    "TaskRunner",
    "TaskStore",
    "allowed_actions",
    "can_transition",
    "get_runner",
    "llm_mode_for",
    "missing_input_question",
    "summarize_envelope",
]
