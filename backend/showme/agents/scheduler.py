"""Background scheduler for agent schedules, owned by the backend process.

Every finished run is also written to a saved conversation that belongs to its
schedule (``conversation_id``), so scheduled results are searchable in ASK. A
schedule with ``notify_on_done`` sends a successful run through the configured
notifier channels (Slack, Discord, Telegram, PagerDuty env settings); no channel
configured means nothing is sent and the run says so (``notified: []``).

The loop starts with the sidecar (see ``showme.server`` lifespan), so due
schedules run whether or not the Agents pane is open. Each tick runs every
enabled schedule that is due. A schedule run never calls a language model:
it runs the agent's allowed read-only functions, so no daily LLM cap applies.

A run is always recorded, including failures: a missing agent, a function
that did not answer, or an unexpected error becomes an ``error`` run with
its reason. The query text is shown in the run, and when it names exactly
one ticker-like symbol that symbol is passed to the functions (``symbol_source``
says so). Otherwise the functions run without a symbol.
"""
from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import time
from datetime import datetime, timezone
from typing import Any

from .studio import NotFound, StudioStore, get_store, now_iso
from .studio_run import Executor, run_agent

LOG = logging.getLogger("showme.agents.scheduler")
DEFAULT_TICK_SECONDS = 30.0
SCHEDULE_CONVERSATION_TITLE = "Schedule"

_TICKER_RE = re.compile(r"(?<![A-Za-z])\$?([A-Z]{1,5})(?![A-Za-z])")
_NOT_TICKERS = frozenset({
    "A", "I", "AND", "THE", "FOR", "ALL", "NEWS", "DAILY", "WEEKLY", "NOW", "RUN",
    "CHECK", "SHOW", "GIVE", "WHAT", "HOW", "WHY", "ON", "IN", "OF", "TO", "IS",
    "IT", "AT", "BY", "OR", "ME", "MY", "US", "UP", "DOWN", "PRICE",
    # Common words and macro or fund acronyms that are not a stock ticker in a query.
    "ETF", "IPO", "CPI", "GDP", "FED", "EPS", "CEO", "USD", "EUR", "FX", "API",
    "SEC", "YTD", "OPEC", "FOMC", "ETFS", "MTD",
})


def log_run_to_conversation(
    store: StudioStore,
    conversations: Any,
    sched: dict[str, Any],
    run: dict[str, Any],
) -> str | None:
    """Append a finished run as an answer in the schedule's own saved conversation.

    A scheduled run never calls a language model, so it is stored as a rule-based
    answer with zero cost. When the schedule's conversation was deleted, a new one
    is created and remembered on the schedule. Returns the conversation id, or
    None when the conversation store could not be written (the run is still kept).
    """
    query = str(run.get("query") or sched.get("query") or "Scheduled run")
    answer = f"[{run.get('status', 'error')}] {run.get('summary') or 'No summary.'}"
    meta = {
        "method": "deterministic",
        "method_reason": "scheduled run",
        "model": None,
        "provider": None,
        "cost_usd": 0.0,
        "mode": "schedule",
        "schedule_id": sched.get("id"),
        "run_id": run.get("id"),
        "run_status": run.get("status"),
        "started_at": run.get("started_at"),
    }
    try:
        conversation_id = sched.get("conversation_id")
        saved = conversations.append_turn(conversation_id, query, answer, meta=meta) if conversation_id else None
        if saved is None:
            title = f"{SCHEDULE_CONVERSATION_TITLE}: {sched.get('agent_name') or 'agent'} · {query}"
            created = conversations.create_session(title[:120])
            conversation_id = created["id"]
            store.set_schedule_conversation(sched["id"], conversation_id)
            conversations.append_turn(conversation_id, query, answer, meta=meta)
        return conversation_id
    except Exception as exc:  # noqa: BLE001 - history logging must never fail the run
        LOG.warning("schedule %s: could not log the run to a conversation: %s", sched.get("id"), exc)
        return None


def notify_run(sched: dict[str, Any], run: dict[str, Any]) -> list[str]:
    """Send one finished run through every configured notifier channel.

    Returns the names of the channels that accepted the message (empty when
    none is configured or every post failed). Blocking: call it in a thread.
    """
    from showme.engine.services import notifiers

    event = {
        "condition": f"Scheduled query finished: {sched.get('agent_name') or 'agent'}",
        "context": {
            "symbol": str(sched.get("agent_name") or "agent")[:40],
            "field": "schedule",
            "op": "status",
            "value": str(run.get("status") or "")[:20],
            "threshold": f"{int(run.get('answered') or 0)} answered, {int(run.get('failed') or 0)} failed",
        },
        "actions": ["schedule"],
        "ts": run.get("started_at") or now_iso(),
    }
    sent: list[str] = []
    for channel in notifiers.all_configured_notifiers():
        # PagerDuty pages on-call as a warning; a finished run is news, not an incident.
        if channel is notifiers.pagerduty_notifier:
            continue
        try:
            if channel(event):
                sent.append(getattr(channel, "__name__", "notifier"))
        except Exception as exc:  # noqa: BLE001 - a broken channel must not break the run
            LOG.warning("notifier failed for schedule %s: %s", sched.get("id"), exc)
    return sent


def symbol_from_query(query: str) -> str | None:
    """The single ticker-like word in ``query``, or None when there is none or several."""
    found: list[str] = []
    for match in _TICKER_RE.finditer(query or ""):
        token = match.group(1)
        if token in _NOT_TICKERS or token in found:
            continue
        found.append(token)
    return found[0] if len(found) == 1 else None


class StudioScheduler:
    def __init__(
        self,
        *,
        store: StudioStore | None = None,
        executor: Executor | None = None,
        tick_seconds: float = DEFAULT_TICK_SECONDS,
        conversations: Any | None = None,
    ) -> None:
        self._store = store
        self._executor = executor
        self._conversations = conversations
        self._tick_seconds = tick_seconds
        self._running: set[str] = set()
        self._task: asyncio.Task[None] | None = None

    def bind_executor(self, executor: Executor) -> None:
        self._executor = executor

    def _get_store(self) -> StudioStore:
        return self._store or get_store()

    def _get_conversations(self) -> Any:
        if self._conversations is not None:
            return self._conversations
        from showme.assistant.conversations import default_store

        return default_store()

    async def run_due(self, now: datetime | None = None) -> list[dict[str, Any]]:
        """Run every enabled schedule that is due at ``now``. Returns the recorded runs."""
        if self._executor is None:
            raise RuntimeError("studio scheduler has no function executor")
        store = self._get_store()
        moment = now or datetime.now(timezone.utc)
        recorded: list[dict[str, Any]] = []
        for sched in store.due_schedules(moment):
            sid = sched["id"]
            if sid in self._running:
                continue
            self._running.add(sid)
            try:
                recorded.append(await self._run_one(store, sched))
            finally:
                self._running.discard(sid)
        return recorded

    async def _run_one(self, store: StudioStore, sched: dict[str, Any]) -> dict[str, Any]:
        started = now_iso()
        t0 = time.perf_counter()
        query = str(sched.get("query") or "")
        base = {
            "schedule_id": sched["id"],
            "agent_id": sched.get("agent_id"),
            "agent_name": sched.get("agent_name"),
            "query": query,
            "trigger": "scheduler",
            "started_at": started,
        }
        try:
            agent = store.get_agent(str(sched.get("agent_id") or ""))
            symbol = symbol_from_query(query)
            memory = store.injected_memory(query)
            trace = await run_agent(
                agent,
                query=query,
                symbol=symbol,
                memory=memory,
                executor=self._executor,  # type: ignore[arg-type]
            )
            failed = int(trace["failed"])
            reasons = [
                f"{row['code']}: {row['reason']}"
                for row in trace["trace"]
                if row["status"] in ("error", "unavailable") and row.get("reason")
            ]
            summary = (
                f"{trace['narrative']} Memory used: "
                + ("; ".join(m["text"] for m in trace["injected_memory"]) or "none")
                + "."
                + (f" Failures: {'; '.join(reasons)}." if reasons else "")
            )
            answered = int(trace["answered"])
            # "ok" needs at least one live answer and no failures. A run that
            # answered nothing (no allowed functions, or the budget was spent)
            # is an error, never a silent success.
            if answered == 0 and failed == 0:
                summary = "No allowed function answered: the schedule ran nothing." + (
                    " " + summary if summary else ""
                )
            run = {
                **base,
                "status": "ok" if failed == 0 and answered > 0 else "error",
                "answered": answered,
                "failed": failed,
                "summary": summary[:300],
                "symbol": symbol,
                "symbol_source": "query" if symbol else "none",
            }
        except NotFound:
            run = {**base, "status": "error", "answered": 0, "failed": 0,
                   "summary": "The agent for this schedule no longer exists.",
                   "symbol": None, "symbol_source": "none"}
        except Exception as exc:  # noqa: BLE001 - a broken schedule is a visible error run
            LOG.warning("schedule %s failed: %s", sched.get("id"), exc)
            run = {**base, "status": "error", "answered": 0, "failed": 0,
                   "summary": f"Run failed: {(str(exc) or type(exc).__name__)[:200]}",
                   "symbol": None, "symbol_source": "none"}
        run["elapsed_ms"] = round((time.perf_counter() - t0) * 1000, 1)
        notified: list[str] | None = None
        if sched.get("notify_on_done") and run.get("status") == "ok":
            notified = await asyncio.to_thread(notify_run, sched, run)
        run["notified"] = notified
        entry = store.record_run(run)
        await asyncio.to_thread(
            log_run_to_conversation, store, self._get_conversations(), sched, entry
        )
        return entry

    def start(self) -> None:
        """Start the loop on the running event loop. Safe to call twice."""
        if self._task is None or self._task.done():
            self._task = asyncio.get_running_loop().create_task(self._loop())

    async def _loop(self) -> None:
        while True:
            try:
                await self.run_due()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - one bad tick must not stop the loop
                LOG.exception("studio scheduler tick failed")
            await asyncio.sleep(self._tick_seconds)

    async def stop(self) -> None:
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task


_scheduler: StudioScheduler | None = None


def get_scheduler() -> StudioScheduler:
    global _scheduler
    if _scheduler is None:
        _scheduler = StudioScheduler()
    return _scheduler


__all__ = [
    "StudioScheduler",
    "get_scheduler",
    "log_run_to_conversation",
    "notify_run",
    "symbol_from_query",
]
