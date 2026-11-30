/**
 * Scheduled queries: the schedule form, each schedule's next and last run and
 * run count, its notify toggle, and its run history.
 *
 * Shown in AGENT (Schedules tab) and in ASK (Schedules tab). Schedules run in
 * the backend while the app is open, whether or not a pane is visible. The view
 * only re-reads what it shows, every 30 s; there is no manual refresh.
 *
 * HONESTY: a functions-only run shows the function trace. An LLM summary run
 * shows the model's text only when the model wrote it; a run the model did not
 * write says why (ungrounded, failed). A blocked LLM run states why it did not
 * run (no key, or the daily cap). Model readiness comes from GET /api/llm/cost
 * and says when that could not be read.
 */
import { type CSSProperties, useCallback, useEffect, useMemo, useState } from "react";
import { DataGrid, type DataGridColumn, Empty } from "@/design-system";
import { sidecarFetch } from "@/lib/sidecar";
import { useScheduleDoneNotices } from "@/lib/schedule-notices";
import {
  SCHEDULE_MODE_LABELS,
  SCHEDULE_PRESETS,
  type ScheduleMode,
  type StudioAgent,
  type StudioRun,
  type StudioSchedule,
  createStudioSchedule,
  deleteStudioSchedule,
  describeSchedule,
  listStudioAgents,
  listStudioScheduleRuns,
  listStudioSchedules,
  nextRunAt,
  setStudioScheduleEnabled,
  setStudioScheduleNotify,
} from "@/lib/agent-studio";

export const SCHEDULE_REFRESH_MS = 30_000;
const DEFAULT_CRON = "0 9 * * 1-5";

const BLOCK_REASON_LABELS: Record<string, string> = {
  no_llm_key: "no model key",
  cost_cap: "daily LLM cap reached",
  llm_unavailable: "model settings unreadable",
};

/** Local, readable form of an ISO stamp; anything else (for example "now") is shown as it is. */
function formatStamp(value: string | null | undefined): string {
  if (!value) return "never";
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? value : new Date(parsed).toLocaleString();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The slice of GET /api/llm/cost this view reads. */
interface LlmCostResponse {
  today_usd: number;
  cap_usd: number;
  exhausted: boolean;
  providers: Array<{ name: string; model: string }>;
}

export interface LlmReadiness {
  keyed: boolean;
  todayUsd: number;
  capUsd: number;
  exhausted: boolean;
}

/** Whether an LLM schedule can run now, read from the cost endpoint's answer. */
export function llmReadiness(cost: LlmCostResponse): LlmReadiness {
  const keyed = cost.providers.some((p) => p.name === "anthropic" || p.name === "openai");
  return {
    keyed,
    todayUsd: cost.today_usd,
    capUsd: cost.cap_usd,
    exhausted: Boolean(cost.exhausted),
  };
}

/** One sentence on whether LLM schedules can run. Missing numbers are never shown as zero. */
export function describeReadiness(readiness: LlmReadiness): {
  tone: "ok" | "warn";
  text: string;
} {
  if (!readiness.keyed) {
    return {
      tone: "warn",
      text: "No Anthropic or OpenAI key is set. LLM schedules are blocked until one is added in Preferences.",
    };
  }
  const spend = `$${readiness.todayUsd.toFixed(4)} of $${readiness.capUsd.toFixed(2)} spent today`;
  if (readiness.exhausted) {
    return {
      tone: "warn",
      text: `Daily LLM cap reached (${spend}). LLM schedules are blocked until the cap is raised or the day rolls over.`,
    };
  }
  return {
    tone: "ok",
    text: `Model key set · ${spend}. LLM schedules run when they are due.`,
  };
}

/** Model readiness line. Reads GET /api/llm/cost on mount and every 30 s. */
function LlmReadinessLine() {
  const [state, setState] = useState<{
    readiness: LlmReadiness | null;
    error: string | null;
    asOf: string | null;
  }>({
    readiness: null,
    error: null,
    asOf: null,
  });

  useEffect(() => {
    let alive = true;
    const load = () => {
      Promise.resolve()
        .then(() => sidecarFetch<LlmCostResponse>("/api/llm/cost"))
        .then(
          (res) => {
            if (alive)
              setState({
                readiness: llmReadiness(res),
                error: null,
                asOf: new Date().toLocaleTimeString(),
              });
          },
          (err: unknown) => {
            if (alive) setState((prev) => ({ ...prev, error: errorText(err) }));
          },
        );
    };
    load();
    const handle = window.setInterval(load, SCHEDULE_REFRESH_MS);
    return () => {
      alive = false;
      window.clearInterval(handle);
    };
  }, []);

  if (state.error) {
    return (
      <div role="status" aria-label="Model status" className="u-text-mute u-text-11">
        Model status unavailable: {state.error}. LLM schedules cannot be checked right now.
      </div>
    );
  }
  if (!state.readiness) {
    return (
      <div role="status" aria-label="Model status" className="u-text-mute u-text-11">
        Checking the model key and daily cap…
      </div>
    );
  }
  const line = describeReadiness(state.readiness);
  return (
    <div
      role="status"
      aria-label="Model status"
      className={
        line.tone === "warn" ? "u-text-11 u-text-negative" : "u-text-11 u-text-mute"
      }
    >
      {line.text}
      <span className="u-mono"> · source /api/llm/cost, as of {state.asOf}</span>
    </div>
  );
}

function blockedText(reason: string | null | undefined): string {
  return reason ? (BLOCK_REASON_LABELS[reason] ?? reason) : "held back";
}

function methodLabel(run: StudioRun): string {
  if (run.method === "llm") return "LLM summary";
  if (run.method === "deterministic") return "functions";
  return "—";
}

export function SchedulesView({
  agents,
  schedules,
  onChanged,
  onNotice,
}: {
  agents: StudioAgent[];
  schedules: StudioSchedule[];
  onChanged: () => Promise<void>;
  onNotice: (text: string | null) => void;
}) {
  const [agentId, setAgentId] = useState("");
  const [query, setQuery] = useState("");
  const [minutes, setMinutes] = useState(60);
  const [cronMode, setCronMode] = useState(false);
  const [cronText, setCronText] = useState(DEFAULT_CRON);
  const [answerMode, setAnswerMode] = useState<ScheduleMode>("deterministic");
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [runs, setRuns] = useState<StudioRun[]>([]);

  const effectiveAgent = agentId || agents[0]?.id || "";

  const create = async () => {
    setError(null);
    try {
      const base = cronMode
        ? { agent_id: effectiveAgent, query, cron: cronText.trim() }
        : { agent_id: effectiveAgent, query, interval_minutes: minutes };
      // Functions-only is the default and is not sent: the backend reads a missing mode as functions only.
      await createStudioSchedule(answerMode === "llm" ? { ...base, mode: "llm" } : base);
      onNotice("Schedule added. The app runs it on time while it is open.");
      await onChanged();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const toggle = async (s: StudioSchedule) => {
    try {
      await setStudioScheduleEnabled(s.id, !s.enabled);
      await onChanged();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const toggleNotify = async (s: StudioSchedule) => {
    try {
      await setStudioScheduleNotify(s.id, !s.notify_on_done);
      await onChanged();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const remove = async (s: StudioSchedule) => {
    try {
      await deleteStudioSchedule(s.id);
      if (selected === s.id) setSelected(null);
      await onChanged();
    } catch (err) {
      setError(errorText(err));
    }
  };

  useEffect(() => {
    if (!selected) {
      setRuns([]);
      return;
    }
    let alive = true;
    void listStudioScheduleRuns(selected)
      .then((rows) => {
        if (alive) setRuns(rows);
      })
      .catch((err: unknown) => {
        if (alive) setError(errorText(err));
      });
    return () => {
      alive = false;
    };
  }, [selected, schedules]);

  const runColumns = useMemo<DataGridColumn<StudioRun>[]>(
    () => [
      { key: "started_at", header: "started", width: "180px" },
      {
        key: "status",
        header: "status",
        width: "84px",
        render: (row) =>
          row.status === "blocked"
            ? `blocked: ${blockedText(row.block_reason)}`
            : row.status,
      },
      {
        key: "method",
        header: "answer",
        width: "110px",
        render: (row) => methodLabel(row),
      },
      { key: "answered", header: "answered", width: "80px", numeric: true },
      { key: "failed", header: "failed", width: "72px", numeric: true },
      {
        key: "summary",
        header: "summary",
        render: (row) => row.narrative || row.summary,
      },
      {
        key: "notified",
        header: "notice",
        width: "160px",
        render: (row) =>
          row.notified === undefined || row.notified === null
            ? "—"
            : row.notified.length > 0
              ? `sent: ${row.notified.join(", ")}`
              : "no channel configured",
      },
    ],
    [],
  );

  return (
    <div style={{ display: "grid", gap: 10 }}>
      <LlmReadinessLine />
      {agents.length === 0 ? (
        <Empty
          title="Create an agent first"
          body="A schedule runs an agent's functions on an interval or cron. The agent supplies the evidence."
        />
      ) : (
        <form
          aria-label="New schedule"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
          className="u-flex u-gap-6 u-items-end"
          style={{ flexWrap: "wrap" }}
        >
          <label style={fieldStyle}>
            <span>Agent</span>
            <select value={effectiveAgent} onChange={(e) => setAgentId(e.target.value)}>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
          <label style={{ ...fieldStyle, flex: "1 1 200px" }}>
            <span>Query (optional)</span>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              maxLength={500}
            />
          </label>
          <label style={fieldStyle}>
            <span>Interval</span>
            <select
              value={cronMode ? "cron" : String(minutes)}
              onChange={(e) => {
                if (e.target.value === "cron") {
                  setCronMode(true);
                } else {
                  setCronMode(false);
                  setMinutes(Number(e.target.value));
                }
              }}
            >
              {SCHEDULE_PRESETS.map((p) => (
                <option key={p.minutes} value={p.minutes}>
                  {p.label}
                </option>
              ))}
              <option value="cron">Cron expression</option>
            </select>
          </label>
          {cronMode && (
            <label style={{ ...fieldStyle, flex: "1 1 180px" }}>
              <span>Cron (minute hour day month weekday)</span>
              <input
                value={cronText}
                onChange={(e) => setCronText(e.target.value)}
                maxLength={100}
                className="u-mono"
                aria-describedby="cron-help"
              />
              <span id="cron-help" className="u-text-mute u-text-11">
                Local time. Example: 0 9 * * 1-5 is 09:00 on weekdays.
              </span>
            </label>
          )}
          <label style={{ ...fieldStyle, flex: "1 1 220px" }}>
            <span>Answer</span>
            <select
              aria-label="Answer mode"
              value={answerMode}
              onChange={(e) =>
                setAnswerMode(e.target.value === "llm" ? "llm" : "deterministic")
              }
            >
              {(Object.keys(SCHEDULE_MODE_LABELS) as ScheduleMode[]).map((m) => (
                <option key={m} value={m}>
                  {SCHEDULE_MODE_LABELS[m]}
                </option>
              ))}
            </select>
          </label>
          <button
            type="submit"
            className="btn btn--accent u-btn-26"
            disabled={!effectiveAgent}
          >
            Add schedule
          </button>
        </form>
      )}
      {answerMode === "llm" && agents.length > 0 && (
        <div className="u-text-mute u-text-11">
          The agent&apos;s functions run first, then your key writes a short answer that
          cites them. A run is blocked, and says so, when no key is set or the daily cap is
          reached.
        </div>
      )}
      {error && (
        <div role="status" aria-live="polite" className="u-text-negative">
          {error}
        </div>
      )}
      {schedules.length === 0 ? (
        <Empty
          title="No schedules"
          body="Scheduled queries run the chosen agent on an interval and keep a run history."
        />
      ) : (
        <ul
          aria-label="Schedules"
          style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 6 }}
        >
          {schedules.map((s) => {
            const next = nextRunAt(s);
            const nextLabel = !s.enabled
              ? "paused"
              : next === null
                ? "no upcoming run"
                : next === "now"
                  ? "now"
                  : formatStamp(next);
            const isLlm = s.mode === "llm";
            return (
              <li
                key={s.id}
                className="u-flex u-items-center u-gap-8"
                style={{ flexWrap: "wrap" }}
              >
                <strong>{s.agent_name}</strong>
                <span className="u-text-mute u-text-11">
                  {describeSchedule(s)} · {isLlm ? "LLM summary" : "functions only"}
                </span>
                <span className="u-text-mute u-text-11 u-mono">
                  next {nextLabel} · last {formatStamp(s.last_run_at)} · runs {s.run_count}
                </span>
                {s.last_status === "blocked" && (
                  <span className="u-text-11 u-text-negative">
                    last run blocked: {blockedText(s.last_block_reason)}
                  </span>
                )}
                <label className="u-flex u-items-center u-gap-4">
                  <input
                    type="checkbox"
                    checked={Boolean(s.notify_on_done)}
                    onChange={() => void toggleNotify(s)}
                    aria-label={`Notify when a run finishes for ${s.agent_name}`}
                  />
                  <span>notify on done</span>
                </label>
                {s.conversation_id ? (
                  <span className="u-text-mute u-text-11">saved in ASK history</span>
                ) : null}
                <label className="u-flex u-items-center u-gap-4">
                  <input
                    type="checkbox"
                    checked={s.enabled}
                    onChange={() => void toggle(s)}
                    aria-label={`Enable schedule for ${s.agent_name}`}
                  />
                  <span>{s.enabled ? "on" : "off"}</span>
                </label>
                <button
                  type="button"
                  className="btn u-btn-26"
                  aria-pressed={selected === s.id}
                  onClick={() => setSelected(s.id)}
                >
                  History
                </button>
                <button
                  type="button"
                  className="btn u-btn-26"
                  onClick={() => void remove(s)}
                >
                  Delete
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {selected && (
        <DataGrid
          rows={runs}
          columns={runColumns}
          rowKey={(row) => row.id}
          density="compact"
          empty="no runs yet"
          ariaLabel="Schedule run history"
        />
      )}
    </div>
  );
}

const fieldStyle: CSSProperties = {
  display: "grid",
  gap: 3,
  fontSize: 12,
  color: "var(--text-mute)",
};

/**
 * Schedules as an ASK view. Loads the agents and schedules it needs itself and
 * re-reads them every 30 s; desktop notices for finished schedules are announced
 * from here too while ASK is open.
 */
export function ScheduledQueriesPanel({
  onNotice,
}: {
  onNotice: (text: string | null) => void;
}) {
  const [agents, setAgents] = useState<StudioAgent[]>([]);
  const [schedules, setSchedules] = useState<StudioSchedule[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(async () => {
    const [nextAgents, nextSchedules] = await Promise.all([
      listStudioAgents(),
      listStudioSchedules(),
    ]);
    setAgents(nextAgents);
    setSchedules(nextSchedules);
    setLoaded(true);
    setLoadError(null);
  }, []);

  useEffect(() => {
    let alive = true;
    refresh().catch((err: unknown) => {
      if (alive) setLoadError(`Schedules unavailable: ${errorText(err)}`);
    });
    const handle = window.setInterval(() => {
      refresh().catch(() => undefined);
    }, SCHEDULE_REFRESH_MS);
    return () => {
      alive = false;
      window.clearInterval(handle);
    };
  }, [refresh]);

  useScheduleDoneNotices(schedules);

  return (
    <section
      aria-label="Scheduled queries"
      style={{ display: "grid", gap: 10, padding: 12 }}
    >
      {loadError && (
        <div role="status" className="u-text-negative">
          {loadError}
        </div>
      )}
      {!loaded && !loadError ? (
        <div className="u-text-mute u-text-11">Loading schedules…</div>
      ) : null}
      {loaded && (
        <SchedulesView
          agents={agents}
          schedules={schedules}
          onChanged={refresh}
          onNotice={onNotice}
        />
      )}
    </section>
  );
}
