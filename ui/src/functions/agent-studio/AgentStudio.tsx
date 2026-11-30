/**
 * Agent studio panel for AGENT: author, test, import and export custom
 * agents; keep agent memory; run scheduled queries with run history.
 *
 * HONESTY: a test run shows the function-by-function trace the server
 * returned (ok, error, unavailable, skipped). Every panel states where its
 * data comes from and when it was produced. No LLM is called by a test run.
 *
 * Schedules run in the backend (interval or cron) while the app is open, even
 * when this pane is closed. The pane only refreshes what it shows, every 30 s.
 */
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { DataGrid, type DataGridColumn, Empty, Pill, Tabs } from "@/design-system";
import { useScheduleDoneNotices } from "@/lib/schedule-notices";
import { WorkflowsView } from "./WorkflowsView";
import { ToolCatalog, appendAgentFunction } from "../ask-extras/ToolCatalog";
import {
  AGENT_MODELS,
  MEMORY_TYPES,
  SCHEDULE_PRESETS,
  addStudioMemory,
  agentExportFilename,
  clearStudioMemory,
  createStudioSchedule,
  deleteStudioAgent,
  deleteStudioMemory,
  deleteStudioSchedule,
  describeSchedule,
  exportStudioAgent,
  findPlaceholders,
  fillTemplate,
  importStudioAgents,
  listStudioAgents,
  listStudioMemory,
  listStudioScheduleRuns,
  listStudioSchedules,
  nextRunAt,
  setStudioScheduleNotify,
  parseFunctionList,
  parseImportText,
  saveStudioAgent,
  setStudioMemoryEnabled,
  setStudioScheduleEnabled,
  updateStudioMemory,
  testStudioAgent,
  type AgentModel,
  type AgentTestResult,
  type AgentTraceRow,
  type MemoryType,
  type StudioAgent,
  type StudioMemoryEntry,
  type StudioRun,
  type StudioSchedule,
} from "@/lib/agent-studio";
import { TeamsView } from "./TeamsView";

const SCHEDULE_REFRESH_MS = 30_000;
const DEFAULT_CRON = "0 9 * * 1-5";

/** Local, readable form of an ISO stamp; anything else (for example "now") is shown as it is. */
function formatStamp(value: string | null): string {
  if (!value) return "never";
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? value : new Date(parsed).toLocaleString();
}

type StudioView = "agents" | "teams" | "workflows" | "memory" | "schedules";

const VIEWS: Array<{ id: StudioView; label: string }> = [
  { id: "agents", label: "Agents" },
  { id: "teams", label: "Teams" },
  { id: "workflows", label: "Workflows" },
  { id: "memory", label: "Memory" },
  { id: "schedules", label: "Schedules" },
];

interface StudioFormState {
  id: string | null;
  name: string;
  description: string;
  instructions: string;
  functions: string;
  model: AgentModel;
}

const EMPTY_FORM: StudioFormState = {
  id: null,
  name: "",
  description: "",
  instructions: "",
  functions: "",
  model: "none",
};

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formFromAgent(agent: StudioAgent): StudioFormState {
  return {
    id: agent.id,
    name: agent.name,
    description: agent.description,
    instructions: agent.instructions,
    functions: agent.functions.join(", "),
    model: agent.model,
  };
}

export function AgentStudio({ hidden }: { hidden: boolean }) {
  const [view, setView] = useState<StudioView>("agents");
  const [agents, setAgents] = useState<StudioAgent[]>([]);
  const [memory, setMemory] = useState<StudioMemoryEntry[]>([]);
  const [schedules, setSchedules] = useState<StudioSchedule[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useScheduleDoneNotices(schedules);

  const refreshAgents = useCallback(async () => {
    setAgents(await listStudioAgents());
  }, []);
  const refreshMemory = useCallback(async () => {
    setMemory(await listStudioMemory());
  }, []);
  const refreshSchedules = useCallback(async () => {
    setSchedules(await listStudioSchedules());
  }, []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        await Promise.all([refreshAgents(), refreshMemory(), refreshSchedules()]);
        if (alive) setLoadError(null);
      } catch (err) {
        if (alive) setLoadError(`Agent store unavailable: ${errorText(err)}`);
      }
    })();
    return () => {
      alive = false;
    };
  }, [refreshAgents, refreshMemory, refreshSchedules]);

  // The backend scheduler runs due schedules. This refresh only keeps the list
  // (next run, last run, run count) current; it is on by default.
  useEffect(() => {
    const handle = window.setInterval(
      () => void refreshSchedules().catch(() => undefined),
      SCHEDULE_REFRESH_MS,
    );
    return () => window.clearInterval(handle);
  }, [refreshSchedules]);

  return (
    <section
      className="agent-studio"
      aria-label="Agent studio"
      hidden={hidden}
      style={{
        padding: 12,
        display: hidden ? undefined : "flex",
        flexDirection: "column",
        gap: 12,
      }}
    >
      <div
        className="u-flex u-items-center u-justify-between u-gap-8"
        style={{ flexWrap: "wrap" }}
      >
        <Tabs
          items={VIEWS}
          active={view}
          onChange={(id) => setView(id as StudioView)}
          variant="segmented"
          ariaLabel="Agent studio sections"
        />
        <span className="u-text-mute u-text-10">
          local store · no login · {agents.length} agents · {memory.length} memory ·{" "}
          {schedules.length} schedules
        </span>
      </div>

      {loadError && (
        <div role="status" aria-live="polite" className="u-text-negative">
          {loadError}
        </div>
      )}
      {notice && (
        <div role="status" aria-live="polite" className="u-text-mute u-text-11">
          {notice}
        </div>
      )}

      {view === "agents" && (
        <AgentsView agents={agents} onChanged={refreshAgents} onNotice={setNotice} />
      )}
      {view === "teams" && <TeamsView agents={agents} onNotice={setNotice} />}
      {view === "workflows" && <WorkflowsView onNotice={setNotice} />}
      {view === "memory" && (
        <MemoryView memory={memory} onChanged={refreshMemory} onNotice={setNotice} />
      )}
      {view === "schedules" && (
        <SchedulesView
          agents={agents}
          schedules={schedules}
          onChanged={refreshSchedules}
          onNotice={setNotice}
        />
      )}
    </section>
  );
}

// ── Agents ──────────────────────────────────────────────────────────────

function AgentsView({
  agents,
  onChanged,
  onNotice,
}: {
  agents: StudioAgent[];
  onChanged: () => Promise<void>;
  onNotice: (text: string | null) => void;
}) {
  const [form, setForm] = useState<StudioFormState>(EMPTY_FORM);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [testQuery, setTestQuery] = useState("");
  const [testSymbol, setTestSymbol] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AgentTestResult | null>(null);
  const [browseTools, setBrowseTools] = useState(false);
  const [toolNotice, setToolNotice] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  // Adds a catalogue function to the allowed list. The studio backend still
  // validates read-only status on save, so this is a convenience, not the gate.
  const addToolToForm = (code: string) => {
    const next = appendAgentFunction(form.functions, code);
    if (next.error) {
      setToolNotice(next.error);
      return;
    }
    if (!next.added) {
      setToolNotice(`${code} is already allowed for this agent.`);
      return;
    }
    setForm({ ...form, functions: next.value });
    setToolNotice(`${code} added. Save the agent to keep it.`);
  };

  const selectAgent = (agent: StudioAgent) => {
    setForm(formFromAgent(agent));
    setError(null);
    setConfirmDelete(false);
  };

  const newAgent = () => {
    setForm(EMPTY_FORM);
    setError(null);
    setConfirmDelete(false);
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const saved = await saveStudioAgent(
        {
          name: form.name,
          description: form.description,
          instructions: form.instructions,
          functions: parseFunctionList(form.functions),
          model: form.model,
        },
        form.id ?? undefined,
      );
      setForm(formFromAgent(saved));
      onNotice(`Saved "${saved.name}".`);
      await onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!form.id) return;
    try {
      await deleteStudioAgent(form.id);
      onNotice(`Deleted "${form.name}" and its schedules.`);
      setForm(EMPTY_FORM);
      setTestResult(null);
      await onChanged();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const exportAgent = async (agent: StudioAgent) => {
    try {
      const payload = await exportStudioAgent(agent.id);
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = agentExportFilename(agent.name);
      a.click();
      URL.revokeObjectURL(url);
      onNotice(`Exported "${agent.name}".`);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const importFile = async (file: File) => {
    try {
      const payload = parseImportText(await file.text());
      const imported = await importStudioAgents(payload);
      onNotice(`Imported ${imported.length} agent${imported.length === 1 ? "" : "s"}.`);
      await onChanged();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const runTest = async () => {
    if (!form.id) return;
    setTesting(true);
    setError(null);
    try {
      const res = await testStudioAgent(form.id, {
        query: testQuery,
        symbol: testSymbol.trim() || undefined,
      });
      setTestResult(res);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setTesting(false);
    }
  };

  return (
    <div
      style={{ display: "grid", gridTemplateColumns: "minmax(180px, 240px) 1fr", gap: 12 }}
    >
      <aside
        aria-label="Saved agents"
        style={{ display: "flex", flexDirection: "column", gap: 8 }}
      >
        <div className="u-flex u-gap-6" style={{ flexWrap: "wrap" }}>
          <button type="button" className="btn u-btn-26" onClick={newAgent}>
            New agent
          </button>
          <button
            type="button"
            className="btn u-btn-26"
            onClick={() => fileRef.current?.click()}
          >
            Import JSON
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            aria-label="Import agent JSON file"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void importFile(file);
            }}
          />
        </div>
        {agents.length === 0 ? (
          <Empty
            title="No agents yet"
            body="Create an agent, or import a JSON file exported from another showMe install."
          />
        ) : (
          <ul
            style={{
              listStyle: "none",
              padding: 0,
              margin: 0,
              display: "flex",
              flexDirection: "column",
              gap: 4,
            }}
          >
            {agents.map((agent) => (
              <li key={agent.id}>
                <button
                  type="button"
                  className="btn u-btn-26"
                  aria-pressed={form.id === agent.id}
                  onClick={() => selectAgent(agent)}
                  style={{ width: "100%", justifyContent: "flex-start" }}
                >
                  {agent.name}
                </button>
              </li>
            ))}
          </ul>
        )}
      </aside>

      <div style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
        <form
          aria-label="Agent definition"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
          style={{ display: "grid", gap: 8 }}
        >
          <label style={fieldStyle}>
            <span>Name</span>
            <input
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              maxLength={80}
              required
            />
          </label>
          <label style={fieldStyle}>
            <span>Description</span>
            <input
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              maxLength={300}
            />
          </label>
          <label style={fieldStyle}>
            <span>Instructions</span>
            <textarea
              value={form.instructions}
              onChange={(e) => setForm({ ...form, instructions: e.target.value })}
              rows={4}
              maxLength={4000}
              spellCheck={false}
            />
          </label>
          <label style={fieldStyle}>
            <span>Allowed functions (read-only, up to 12)</span>
            <input
              value={form.functions}
              onChange={(e) => setForm({ ...form, functions: e.target.value })}
              placeholder="DES, FA, ECO"
              className="u-mono"
            />
          </label>
          <div style={{ display: "grid", gap: 6 }}>
            <div className="u-flex u-gap-6" style={{ flexWrap: "wrap", alignItems: "center" }}>
              <button
                type="button"
                className="btn u-btn-26"
                aria-expanded={browseTools}
                onClick={() => setBrowseTools((open) => !open)}
              >
                {browseTools ? "Hide tool catalogue" : "Browse tools"}
              </button>
              {toolNotice ? (
                <span role="status" className="u-text-mute u-text-11">
                  {toolNotice}
                </span>
              ) : null}
            </div>
            {browseTools ? (
              <div style={{ minHeight: 240, maxHeight: 380, display: "flex", minWidth: 0 }}>
                <ToolCatalog onAddToAgent={addToolToForm} />
              </div>
            ) : null}
          </div>
          <label style={fieldStyle}>
            <span>Model</span>
            <select
              value={form.model}
              onChange={(e) => setForm({ ...form, model: e.target.value as AgentModel })}
            >
              {AGENT_MODELS.map((m) => (
                <option key={m} value={m}>
                  {m === "none" ? "none (function trace only)" : `${m} (saved only, not called by test runs)`}
                </option>
              ))}
            </select>
          </label>
          <div className="u-flex u-gap-6" style={{ flexWrap: "wrap" }}>
            <button type="submit" className="btn btn--accent u-btn-26" disabled={saving}>
              {form.id ? "Save changes" : "Create agent"}
            </button>
            {form.id && (
              <>
                <button
                  type="button"
                  className="btn u-btn-26"
                  onClick={() => {
                    const current = agents.find((a) => a.id === form.id);
                    if (current) void exportAgent(current);
                  }}
                >
                  Export JSON
                </button>
                {confirmDelete ? (
                  <button
                    type="button"
                    className="btn u-btn-26 u-text-negative"
                    onClick={() => void remove()}
                  >
                    Confirm delete
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn u-btn-26"
                    onClick={() => setConfirmDelete(true)}
                  >
                    Delete
                  </button>
                )}
              </>
            )}
          </div>
          {error && (
            <div
              role="status"
              aria-live="polite"
              className="u-text-negative"
              data-testid="studio-error"
            >
              {error}
            </div>
          )}
        </form>

        {form.id && (
          <section aria-label="Test run" style={{ display: "grid", gap: 8 }}>
            <div className="u-flex u-gap-6 u-items-end" style={{ flexWrap: "wrap" }}>
              <label style={{ ...fieldStyle, flex: "1 1 180px" }}>
                <span>Test query (optional)</span>
                <input
                  value={testQuery}
                  onChange={(e) => setTestQuery(e.target.value)}
                  maxLength={500}
                />
              </label>
              <label style={{ ...fieldStyle, width: 110 }}>
                <span>Symbol</span>
                <input
                  value={testSymbol}
                  onChange={(e) => setTestSymbol(e.target.value)}
                  maxLength={24}
                  className="u-mono"
                />
              </label>
              <button
                type="button"
                className="btn btn--accent u-btn-26"
                onClick={() => void runTest()}
                disabled={testing}
              >
                {testing ? "Running..." : "Run test"}
              </button>
            </div>
            {testResult && (
              <div style={{ display: "grid", gap: 6 }}>
                <div className="u-text-mute u-text-11" data-testid="studio-test-summary">
                  {testResult.narrative} As of {testResult.completed_at} ·{" "}
                  {testResult.elapsed_ms.toFixed(0)} ms
                  {testResult.injected_memory.length > 0
                    ? ` · memory used: ${testResult.injected_memory.length}`
                    : " · no memory used"}
                </div>
                {testResult.injected_memory.length > 0 && (
                  <ul
                    aria-label="Memory entries used in this run"
                    className="u-text-mute u-text-11"
                    style={{ margin: 0, paddingLeft: 16 }}
                  >
                    {testResult.injected_memory.map((m) => (
                      <li key={m.id}>
                        [{m.type}] {m.text}
                      </li>
                    ))}
                  </ul>
                )}
                <DataGrid
                  rows={testResult.trace}
                  columns={TRACE_COLUMNS}
                  rowKey={(row) => row.code}
                  density="compact"
                  empty="this agent has no allowed functions"
                  ariaLabel="Agent test trace"
                />
              </div>
            )}
            <PlaceholderHint instructions={form.instructions} />
          </section>
        )}
      </div>
    </div>
  );
}

/**
 * Workflow placeholders (e.g. {{TICKER}}) inside instructions are shown with
 * the values they would need. A run is refused while any is unfilled.
 */
function PlaceholderHint({ instructions }: { instructions: string }) {
  const names = findPlaceholders(instructions);
  if (names.length === 0) return null;
  const { missing } = fillTemplate(instructions, {});
  return (
    <p className="u-text-mute u-text-11" role="note">
      Placeholders in instructions: {names.join(", ")}.{" "}
      {missing.length > 0
        ? "Test runs do not fill placeholders. Saved workflows (Workflows tab) fill {TICKER}, {WEIGHT} and {PORTFOLIO} per holding."
        : ""}
    </p>
  );
}

const TRACE_COLUMNS: DataGridColumn<AgentTraceRow>[] = [
  {
    key: "code",
    header: "fn",
    width: "72px",
    render: (row) => <span className="u-mono">{row.code}</span>,
  },
  {
    key: "status",
    header: "status",
    width: "100px",
    render: (row) => (
      <Pill
        tone={
          row.status === "ok" ? "positive" : row.status === "skipped" ? "muted" : "negative"
        }
        variant="soft"
        withDot={false}
      >
        {row.status}
      </Pill>
    ),
  },
  { key: "data_mode", header: "data mode", width: "140px" },
  {
    key: "rows",
    header: "rows",
    width: "64px",
    numeric: true,
    render: (row) => (row.rows === null ? "—" : row.rows),
  },
  {
    key: "elapsed_ms",
    header: "ms",
    width: "72px",
    numeric: true,
    render: (row) => row.elapsed_ms.toFixed(0),
  },
  { key: "reason", header: "note" },
];

// ── Memory ──────────────────────────────────────────────────────────────

const MEMORY_SOURCE_LABEL: Record<string, string> = {
  manual: "typed",
  ask: "from an answer",
  agent_run: "from an agent run",
};

function MemoryView({
  memory,
  onChanged,
  onNotice,
}: {
  memory: StudioMemoryEntry[];
  onChanged: () => Promise<void>;
  onNotice: (text: string | null) => void;
}) {
  const [type, setType] = useState<MemoryType>("note");
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [query, setQuery] = useState("");
  // Null means "no search": the list is the full memory from the parent.
  const [matches, setMatches] = useState<StudioMemoryEntry[] | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  // Inline edit of one entry (type and text), one at a time.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editType, setEditType] = useState<MemoryType>("note");
  const [editText, setEditText] = useState("");

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setMatches(null);
      setSearchError(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      listStudioMemory(q)
        .then((rows) => {
          if (!cancelled) {
            setMatches(rows);
            setSearchError(null);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) setSearchError(errorText(err));
        });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, memory]);

  const shown = matches ?? memory;

  const add = async () => {
    setError(null);
    try {
      await addStudioMemory(type, text);
      setText("");
      await onChanged();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const toggle = async (entry: StudioMemoryEntry) => {
    try {
      await setStudioMemoryEnabled(entry.id, !entry.enabled);
      await onChanged();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const startEdit = (entry: StudioMemoryEntry) => {
    setError(null);
    setEditingId(entry.id);
    setEditType(entry.type);
    setEditText(entry.text);
  };

  const saveEdit = async (entry: StudioMemoryEntry) => {
    try {
      await updateStudioMemory(entry.id, { type: editType, text: editText.trim() });
      setEditingId(null);
      await onChanged();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const remove = async (entry: StudioMemoryEntry) => {
    try {
      await deleteStudioMemory(entry.id);
      await onChanged();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const clear = async () => {
    try {
      const count = await clearStudioMemory();
      setConfirmClear(false);
      onNotice(`Cleared ${count} memory entr${count === 1 ? "y" : "ies"}.`);
      await onChanged();
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <div style={{ display: "grid", gap: 10 }}>
      <p className="u-text-mute u-text-11" style={{ margin: 0 }}>
        Entries you enable are added as context to agent test runs and scheduled runs. Each
        run lists the entries it used.
      </p>
      <form
        aria-label="Add memory entry"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
        className="u-flex u-gap-6 u-items-end"
        style={{ flexWrap: "wrap" }}
      >
        <label style={fieldStyle}>
          <span>Type</span>
          <select value={type} onChange={(e) => setType(e.target.value as MemoryType)}>
            {MEMORY_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <label style={{ ...fieldStyle, flex: "1 1 260px" }}>
          <span>Text</span>
          <input value={text} onChange={(e) => setText(e.target.value)} maxLength={500} />
        </label>
        <button type="submit" className="btn btn--accent u-btn-26" disabled={!text.trim()}>
          Add entry
        </button>
      </form>
      {error && (
        <div role="status" aria-live="polite" className="u-text-negative">
          {error}
        </div>
      )}
      {memory.length === 0 ? (
        <Empty
          title="No memory entries"
          body="Add a preference, fact or note the agents should know about."
        />
      ) : (
        <>
          <label style={{ ...fieldStyle, maxWidth: 360 }}>
            <span>Search memory</span>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              maxLength={500}
              placeholder="Words from your question"
              aria-label="Search memory"
            />
          </label>
          {searchError && (
            <div role="status" aria-live="polite" className="u-text-negative">
              {searchError}
            </div>
          )}
          {query.trim() && matches && (
            <p className="u-text-mute u-text-11" style={{ margin: 0 }}>
              Ranked by shared words with your search (keyword match, no embeddings). Score 0 means
              no shared words.
            </p>
          )}
          <ul
            aria-label="Memory entries"
            style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 4 }}
          >
            {shown.map((entry) => (
              <li
                key={entry.id}
                className="u-flex u-items-center u-gap-8"
                style={{ flexWrap: "wrap" }}
              >
                <Pill tone="muted" variant="ghost" withDot={false}>
                  {entry.type}
                </Pill>
                {matches && typeof entry.score === "number" && (
                  <span
                    className="u-text-11 u-text-mute"
                    style={{ fontVariantNumeric: "tabular-nums", minWidth: 56 }}
                    aria-label={`Score ${entry.score}`}
                  >
                    score {entry.score}
                  </span>
                )}
                <label className="u-flex u-items-center u-gap-4">
                  <input
                    type="checkbox"
                    checked={entry.enabled}
                    onChange={() => void toggle(entry)}
                    aria-label={`Use memory: ${entry.text}`}
                  />
                  <span style={{ opacity: entry.enabled ? 1 : 0.5 }}>{entry.text}</span>
                </label>
                <span className="u-text-11 u-text-mute" title="Where this entry came from">
                  {MEMORY_SOURCE_LABEL[entry.source] ?? entry.source}
                </span>
                {editingId === entry.id ? (
                  <form
                    aria-label={`Edit memory ${entry.text}`}
                    className="u-flex u-gap-6 u-items-center"
                    style={{ flexWrap: "wrap", flex: "1 1 260px" }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      void saveEdit(entry);
                    }}
                  >
                    <select
                      aria-label="Entry type"
                      value={editType}
                      onChange={(e) => setEditType(e.target.value as MemoryType)}
                    >
                      {MEMORY_TYPES.map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </select>
                    <input
                      aria-label="Entry text"
                      value={editText}
                      maxLength={500}
                      onChange={(e) => setEditText(e.target.value)}
                      style={{ flex: "1 1 200px" }}
                    />
                    <button type="submit" className="btn btn--accent u-btn-26" disabled={!editText.trim()}>
                      Save
                    </button>
                    <button type="button" className="btn u-btn-26" onClick={() => setEditingId(null)}>
                      Cancel
                    </button>
                  </form>
                ) : (
                  <button
                    type="button"
                    className="btn u-btn-26"
                    aria-label={`Edit memory: ${entry.text}`}
                    onClick={() => startEdit(entry)}
                  >
                    Edit
                  </button>
                )}
                <button
                  type="button"
                  className="btn u-btn-26"
                  onClick={() => void remove(entry)}
                >
                  Delete
                </button>
              </li>
            ))}
          </ul>
          <div>
            {confirmClear ? (
              <button
                type="button"
                className="btn u-btn-26 u-text-negative"
                onClick={() => void clear()}
              >
                Confirm clear all ({memory.length})
              </button>
            ) : (
              <button
                type="button"
                className="btn u-btn-26"
                onClick={() => setConfirmClear(true)}
              >
                Clear all
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// ── Schedules ───────────────────────────────────────────────────────────

function SchedulesView({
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
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [runs, setRuns] = useState<StudioRun[]>([]);

  const effectiveAgent = agentId || agents[0]?.id || "";

  const create = async () => {
    setError(null);
    try {
      await createStudioSchedule(
        cronMode
          ? { agent_id: effectiveAgent, query, cron: cronText.trim() }
          : { agent_id: effectiveAgent, query, interval_minutes: minutes },
      );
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
      { key: "status", header: "status", width: "72px" },
      { key: "answered", header: "answered", width: "80px", numeric: true },
      { key: "failed", header: "failed", width: "72px", numeric: true },
      { key: "summary", header: "summary" },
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
      {agents.length === 0 ? (
        <Empty
          title="Create an agent first"
          body="A schedule runs an agent on an interval."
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
          <button
            type="submit"
            className="btn btn--accent u-btn-26"
            disabled={!effectiveAgent}
          >
            Add schedule
          </button>
        </form>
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
            return (
              <li
                key={s.id}
                className="u-flex u-items-center u-gap-8"
                style={{ flexWrap: "wrap" }}
              >
                <strong>{s.agent_name}</strong>
                <span className="u-text-mute u-text-11">
                  {describeSchedule(s)}
                </span>
                <span className="u-text-mute u-text-11 u-mono">
                  next {nextLabel} · last {formatStamp(s.last_run_at)} · runs{" "}
                  {s.run_count}
                </span>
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
