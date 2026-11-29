/**
 * Background ASK tasks: start a question that runs in the app, watch its steps,
 * pause, resume, cancel, answer a question the task asks back, and read the result.
 *
 * Source: the local task store (/api/ask/tasks) on this machine. Each task
 * states its own as-of time. A task that needs a symbol shows the question and
 * waits for a reply; nothing is guessed. Lists refresh by themselves while a
 * task is active; there is no manual refresh control.
 */
import { useEffect, useMemo, useState } from "react";
import {
  ACTIVE_TASK_STATES,
  cancelAskTask,
  createAskTask,
  deleteAskTask,
  listAskTasks,
  pauseAskTask,
  replyAskTask,
  resumeAskTask,
  type AskTask,
  type AskTaskAction,
  type AskTaskCall,
  type AskTaskGuardEntry,
  type AskTaskMode,
  type AskTaskProgress,
  type AskTaskState,
} from "@/lib/ask-tasks";

export const TASK_POLL_ACTIVE_MS = 3_000;
export const TASK_POLL_IDLE_MS = 15_000;

const STATE_LABELS: Record<AskTaskState, string> = {
  queued: "Queued",
  running: "Running",
  paused: "Paused",
  needs_input: "Needs input",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

export function stateLabel(state: AskTaskState): string {
  return STATE_LABELS[state] ?? state;
}

/** Number of tasks the backend is still working on. */
export function activeCount(tasks: readonly Pick<AskTask, "state">[]): number {
  return tasks.filter((t) => ACTIVE_TASK_STATES.includes(t.state)).length;
}

/** One readable line per progress step. Missing values are shown as a dash, never zero. */
export function progressLine(step: AskTaskProgress): string {
  if (step.kind === "function") {
    const rows =
      typeof step.rows === "number"
        ? `${step.rows} ${step.rows === 1 ? "row" : "rows"}`
        : "rows —";
    const ms =
      typeof step.elapsed_ms === "number" ? `${Math.round(step.elapsed_ms)} ms` : "— ms";
    return `${step.code ?? "function"} · ${step.status ?? "status unknown"} · ${rows} · ${ms}`;
  }
  if (step.kind === "phase") {
    return `${step.name ?? "step"} · ${step.status ?? "—"}`;
  }
  if (step.kind === "start") {
    return `Started (${step.mode === "deep" ? "deep, LLM allowed" : "lite, no LLM"})`;
  }
  if (step.kind === "budget") {
    return step.note ?? "Budget reached";
  }
  return step.question ?? "Waiting for input";
}

/** One line per data call the answer used: code, status, rows and the as-of time it reported. */
export function callLine(call: AskTaskCall): string {
  const code = call.code ?? "function";
  const status = call.status ?? "status unknown";
  const rows = typeof call.rows === "number" ? `${call.rows} ${call.rows === 1 ? "row" : "rows"}` : "rows —";
  const asOf = call.as_of ? `as of ${formatWhen(call.as_of)}` : "as of not reported";
  return `${code} · ${status} · ${rows} · ${asOf}`;
}

/** Short text for guard decisions in a result, or null when nothing was removed. */
export function guardNotes(entries: readonly AskTaskGuardEntry[] | undefined): string[] {
  const notes: string[] = [];
  for (const entry of entries ?? []) {
    if (entry.stage === "compliance" && entry.advice_request) {
      notes.push("Advice request declined by the compliance preset");
    } else if (entry.stage === "plan" && entry.blocked) {
      notes.push(`Plan step ${entry.code ?? "step"} refused (destructive function)`);
    } else if ((entry.removed ?? 0) > 0 || (entry.flags?.length ?? 0) > 0) {
      const where =
        entry.stage === "tool_output" ? `${entry.code ?? "tool"} output` : entry.stage;
      notes.push(`Instruction-like text removed from ${where} (${entry.removed ?? 0})`);
    }
  }
  return notes;
}

/** The controls a task offers, in display order. Delete only appears for finished tasks. */
export function visibleActions(task: Pick<AskTask, "actions">): AskTaskAction[] {
  const order: AskTaskAction[] = ["reply", "pause", "resume", "cancel", "delete"];
  return order.filter((a) => task.actions.includes(a));
}

const ACTION_LABELS: Record<AskTaskAction, string> = {
  pause: "Pause",
  resume: "Resume",
  reply: "Reply",
  cancel: "Cancel",
  delete: "Delete",
};

function formatWhen(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "—";
  return new Date(parsed).toLocaleString("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

const sectionStyle = {
  display: "flex",
  flexDirection: "column" as const,
  gap: 8,
  padding: 12,
  minHeight: 0,
  flex: 1,
  overflow: "auto",
};

const mutedText = { fontSize: 11, color: "var(--text-mute)" };

export interface AskTasksProps {
  /** The conversation the pane is showing; new tasks are attached to it. */
  sessionId?: string | null;
}

export function AskTasks({ sessionId = null }: AskTasksProps) {
  const [tasks, setTasks] = useState<AskTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [mode, setMode] = useState<AskTaskMode>("lite");
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const active = activeCount(tasks);

  // Pull the list on mount, after every control, and on a timer that is shorter
  // while any task is active. The timer is owned by this pane and is always on.
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const load = () => {
      listAskTasks(controller.signal)
        .then((list) => {
          if (cancelled) return;
          setTasks(list.tasks);
          setError(null);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          if (err instanceof DOMException && err.name === "AbortError") return;
          setError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };
    load();
    const timer = window.setInterval(
      load,
      active > 0 ? TASK_POLL_ACTIVE_MS : TASK_POLL_IDLE_MS,
    );
    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(timer);
    };
  }, [active, refreshTick]);

  const selected = useMemo(
    () => tasks.find((t) => t.id === selectedId) ?? null,
    [tasks, selectedId],
  );

  const runControl = async (task: AskTask, action: AskTaskAction) => {
    setBusy(task.id);
    setStatus(null);
    try {
      if (action === "pause") await pauseAskTask(task.id);
      else if (action === "resume") await resumeAskTask(task.id);
      else if (action === "cancel") await cancelAskTask(task.id);
      else if (action === "delete") {
        await deleteAskTask(task.id);
        if (selectedId === task.id) setSelectedId(null);
      }
      setStatus(`${ACTION_LABELS[action]} done`);
    } catch (err) {
      setStatus(`Could not ${action}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(null);
      setRefreshTick((n) => n + 1);
    }
  };

  const start = async () => {
    const query = draft.trim();
    if (!query) return;
    setBusy("new");
    setStatus(null);
    try {
      const created = await createAskTask(query, mode, sessionId);
      setDraft("");
      setSelectedId(created.id);
      setStatus("Task started. It runs in the background.");
    } catch (err) {
      setStatus(
        `Could not start the task: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusy(null);
      setRefreshTick((n) => n + 1);
    }
  };

  const sendReply = async (task: AskTask) => {
    const text = reply.trim();
    if (!text) return;
    setBusy(task.id);
    setStatus(null);
    try {
      await replyAskTask(task.id, text);
      setReply("");
      setStatus("Reply sent. The task continues.");
    } catch (err) {
      setStatus(
        `Could not send the reply: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusy(null);
      setRefreshTick((n) => n + 1);
    }
  };

  return (
    <section aria-label="Background tasks" data-testid="ask-tasks" style={sectionStyle}>
      <form
        aria-label="Start a background task"
        onSubmit={(event) => {
          event.preventDefault();
          void start();
        }}
        style={{ display: "flex", flexDirection: "column", gap: 6 }}
      >
        <label htmlFor="ask-task-draft" style={{ fontSize: 12 }}>
          Question to run in the background
        </label>
        <textarea
          id="ask-task-draft"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={2}
          maxLength={2000}
          placeholder="For example: price history of AAPL over the last month"
          style={{ resize: "vertical", padding: "6px 8px", fontSize: 12 }}
        />
        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
          <div role="group" aria-label="Task budget" style={{ display: "flex", gap: 4 }}>
            <button
              type="button"
              className="btn btn--ghost"
              aria-pressed={mode === "lite"}
              onClick={() => setMode("lite")}
            >
              Lite (no LLM)
            </button>
            <button
              type="button"
              className="btn btn--ghost"
              aria-pressed={mode === "deep"}
              onClick={() => setMode("deep")}
            >
              Deep (LLM, capped)
            </button>
          </div>
          <button
            type="submit"
            className="btn"
            disabled={!draft.trim() || busy === "new"}
            style={{ marginLeft: "auto" }}
          >
            {busy === "new" ? "Starting…" : "Start in background"}
          </button>
        </div>
      </form>

      <div style={mutedText}>
        {loading
          ? "Loading tasks…"
          : `${tasks.length} task${tasks.length === 1 ? "" : "s"} · ${active} active · kept on this machine`}
      </div>

      {error ? (
        <p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--negative)" }}>
          Tasks are unavailable: {error}
        </p>
      ) : null}
      {status ? (
        <p role="status" style={{ margin: 0, fontSize: 12, color: "var(--text-primary)" }}>
          {status}
        </p>
      ) : null}

      {!loading && !error && tasks.length === 0 ? (
        <p style={{ margin: 0, fontSize: 12, color: "var(--text-mute)" }}>
          No background tasks yet. A task keeps running while you use other views.
        </p>
      ) : null}

      <ul
        aria-label="Task list"
        style={{
          listStyle: "none",
          margin: 0,
          padding: 0,
          display: "flex",
          flexDirection: "column",
          gap: 4,
        }}
      >
        {tasks.map((task) => (
          <li key={task.id}>
            <button
              type="button"
              className="btn btn--ghost"
              aria-current={selectedId === task.id ? "true" : undefined}
              onClick={() => setSelectedId(task.id)}
              style={{ width: "100%", justifyContent: "space-between", textAlign: "left" }}
            >
              <span
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {task.query}
              </span>
              <span
                style={{
                  fontVariantNumeric: "tabular-nums",
                  color: "var(--text-mute)",
                  whiteSpace: "nowrap",
                }}
              >
                {stateLabel(task.state)} · {formatWhen(task.updated_at)}
              </span>
            </button>
          </li>
        ))}
      </ul>

      {selected ? (
        <TaskDetail
          task={selected}
          busy={busy === selected.id}
          reply={reply}
          onReplyChange={setReply}
          onSendReply={() => void sendReply(selected)}
          onAction={(action) => void runControl(selected, action)}
        />
      ) : null}
    </section>
  );
}

interface TaskDetailProps {
  task: AskTask;
  busy: boolean;
  reply: string;
  onReplyChange: (value: string) => void;
  onSendReply: () => void;
  onAction: (action: AskTaskAction) => void;
}

function TaskDetail({
  task,
  busy,
  reply,
  onReplyChange,
  onSendReply,
  onAction,
}: TaskDetailProps) {
  const notes = guardNotes(task.result?.trace.guard);
  const actions = visibleActions(task);
  const hiddenSteps = Math.max(0, task.progress_count - task.progress.length);

  return (
    <article
      aria-label="Task detail"
      data-testid="ask-task-detail"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 8,
        borderTop: "1px solid var(--border-subtle)",
        paddingTop: 8,
      }}
    >
      <header style={{ display: "flex", flexDirection: "column", gap: 2 }}>
        <strong style={{ fontSize: 13 }}>{task.query}</strong>
        <span style={mutedText}>
          {stateLabel(task.state)} · updated {formatWhen(task.updated_at)} · created{" "}
          {formatWhen(task.created_at)} · mode {task.mode === "deep" ? "deep" : "lite"} ·
          LLM spend{" "}
          <span style={{ fontVariantNumeric: "tabular-nums" }}>
            {task.cost_usd > 0 ? `$${task.cost_usd.toFixed(4)}` : "none"}
          </span>
        </span>
      </header>

      {task.state === "needs_input" && task.question ? (
        <form
          aria-label="Answer the task"
          onSubmit={(event) => {
            event.preventDefault();
            onSendReply();
          }}
          style={{ display: "flex", flexDirection: "column", gap: 6 }}
        >
          <p role="note" style={{ margin: 0, fontSize: 12 }}>
            {task.question}
          </p>
          <label htmlFor="ask-task-reply" className="u-sr-only">
            Reply to the task
          </label>
          <div style={{ display: "flex", gap: 6 }}>
            <input
              id="ask-task-reply"
              value={reply}
              onChange={(e) => onReplyChange(e.target.value)}
              maxLength={1000}
              placeholder="Type the answer"
              style={{ flex: 1, minWidth: 0, padding: "4px 8px", fontSize: 12 }}
            />
            <button type="submit" className="btn" disabled={busy || !reply.trim()}>
              Send reply
            </button>
          </div>
        </form>
      ) : null}

      <div
        role="group"
        aria-label="Task controls"
        style={{ display: "flex", gap: 4, flexWrap: "wrap" }}
      >
        {actions
          .filter((a) => a !== "reply")
          .map((action) => (
            <button
              key={action}
              type="button"
              className={
                action === "cancel" || action === "delete" ? "btn btn--ghost" : "btn"
              }
              disabled={busy}
              onClick={() => onAction(action)}
            >
              {ACTION_LABELS[action]}
            </button>
          ))}
      </div>

      {task.state === "paused" ? (
        <p style={{ margin: 0, fontSize: 11, color: "var(--text-mute)" }}>
          Paused. The current step finishes first, then the task holds until you resume it.
        </p>
      ) : null}

      <section
        aria-label="Steps"
        style={{ display: "flex", flexDirection: "column", gap: 4 }}
      >
        <h3 style={{ margin: 0, fontSize: 12 }}>Steps</h3>
        {task.progress.length === 0 ? (
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-mute)" }}>
            No steps yet.
          </p>
        ) : (
          <ol
            style={{
              margin: 0,
              paddingLeft: 18,
              fontSize: 12,
              fontVariantNumeric: "tabular-nums",
            }}
          >
            {hiddenSteps > 0 ? (
              <li style={{ color: "var(--text-mute)" }}>
                {hiddenSteps} earlier steps not shown
              </li>
            ) : null}
            {task.progress.map((step, index) => (
              <li key={`${step.at ?? ""}-${index}`}>{progressLine(step)}</li>
            ))}
          </ol>
        )}
      </section>

      {task.error ? (
        <p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--negative)" }}>
          {task.error}
        </p>
      ) : null}

      {task.result ? (
        <section
          aria-label="Result"
          style={{ display: "flex", flexDirection: "column", gap: 4 }}
        >
          <h3 style={{ margin: 0, fontSize: 12 }}>Result</h3>
          <p style={{ margin: 0, fontSize: 13, whiteSpace: "pre-wrap" }}>
            {task.result.answer ?? "No answer text."}
          </p>
          <span style={mutedText}>
            {task.result.method_label ?? "Method not reported"}
            {task.result.generated_at
              ? ` · generated ${formatWhen(task.result.generated_at)}`
              : ""}
          </span>
          {(task.result.trace.calls ?? []).length > 0 ? (
            <section aria-label="Data used" style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <span style={mutedText}>Data used (each line states its own as-of time)</span>
              {(task.result.trace.calls ?? []).map((call, index) => (
                <span
                  key={`${call.code ?? "call"}-${index}`}
                  style={{ fontSize: 11, fontVariantNumeric: "tabular-nums" }}
                >
                  {callLine(call)}
                </span>
              ))}
            </section>
          ) : null}
          {task.result.warnings.map((w) => (
            <span key={w} style={{ fontSize: 11, color: "var(--warn)" }}>
              {w}
            </span>
          ))}
          {notes.map((n) => (
            <span key={n} style={{ fontSize: 11, color: "var(--text-mute)" }}>
              {n}
            </span>
          ))}
        </section>
      ) : null}
    </article>
  );
}
