/**
 * Workflows section of the agent studio: saved question templates with
 * {TICKER}, {WEIGHT} and {PORTFOLIO} placeholders, run once per holding of a
 * portfolio. Each holding gets its own answer row with provenance (method,
 * model, cost, elapsed time). A run is refused by the backend while any
 * placeholder has no value, and the refusal is shown, not hidden.
 *
 * HONESTY: no cost is invented. A rule-based plan costs $0.00 and says so; a
 * failed holding is an error row with no cost. Weights come from the local
 * book's cost basis and read "—" when they cannot be computed.
 */
import { type CSSProperties, useCallback, useEffect, useMemo, useState } from "react";
import { DataGrid, type DataGridColumn, Empty, Pill } from "@/design-system";
import {
  WORKFLOW_PLACEHOLDER_NAMES,
  deleteStudioWorkflow,
  listStudioPortfolios,
  listStudioWorkflows,
  runStudioWorkflow,
  saveStudioWorkflow,
  unknownWorkflowPlaceholders,
  workflowSegments,
  type StudioPortfolio,
  type StudioWorkflow,
  type WorkflowRow,
  type WorkflowRunResult,
} from "@/lib/agent-studio";

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The per-holding problems the server lists when it refuses a run (HTTP 400 detail.problems). */
function refusalProblems(err: unknown): string[] | null {
  const detail = (err as { detail?: unknown } | null)?.detail;
  if (!detail || typeof detail !== "object") return null;
  const problems = (detail as { problems?: unknown }).problems;
  if (!Array.isArray(problems)) return null;
  return problems.map((p) => String(p));
}

function formatCost(value: number | null): string {
  return value === null ? "—" : `$${value.toFixed(4)}`;
}

function formatWeight(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(1)}%`;
}

function formatMs(value: number | null): string {
  return value === null ? "—" : `${Math.round(value)} ms`;
}

const ROW_COLUMNS: DataGridColumn<WorkflowRow>[] = [
  { key: "symbol", header: "Holding", width: "90px" },
  {
    key: "weight_pct",
    header: "Weight (cost)",
    width: "110px",
    numeric: true,
    align: "right",
    render: (row) => (
      <span title={row.weight_basis} className="u-mono">
        {formatWeight(row.weight_pct)}
      </span>
    ),
  },
  {
    key: "answer",
    header: "Answer",
    render: (row) =>
      row.status === "ok" ? (
        <span style={{ whiteSpace: "pre-wrap" }}>{row.answer ?? "No answer text."}</span>
      ) : (
        <span className="u-text-negative">Error: {row.error ?? "no answer"}</span>
      ),
  },
  {
    key: "method",
    header: "Method",
    width: "200px",
    render: (row) => <span className="u-text-mute u-text-11">{row.method ?? "—"}</span>,
  },
  {
    key: "cost_usd",
    header: "Cost",
    width: "90px",
    numeric: true,
    align: "right",
    render: (row) => <span className="u-mono">{formatCost(row.cost_usd)}</span>,
  },
  {
    key: "elapsed_ms",
    header: "Time",
    width: "86px",
    numeric: true,
    align: "right",
    render: (row) => <span className="u-mono">{formatMs(row.elapsed_ms)}</span>,
  },
];

function RunSummary({ result }: { result: WorkflowRunResult }) {
  const portfolio = result.portfolio;
  return (
    <div style={{ display: "grid", gap: 6 }} data-testid="workflow-run-summary">
      <div className="u-flex u-items-center u-gap-8" style={{ flexWrap: "wrap" }}>
        <Pill tone={result.lite ? "muted" : "accent"}>
          {result.lite
            ? "Lite: rule-based plans, no model call"
            : "AI plans under the daily cap"}
        </Pill>
        <span className="u-text-11 u-text-mute">
          {result.answered} of {result.count} holdings answered · total cost{" "}
          <span className="u-mono">{formatCost(result.total_cost_usd)}</span>
        </span>
      </div>
      <span className="u-text-11 u-text-mute">
        Source: {portfolio.source ?? portfolio.name}
        {" · weights are on cost basis, approximate relative to market value"}
        {portfolio.as_of ? ` · as of ${new Date(portfolio.as_of).toLocaleString()}` : ""}
        {` · run ${new Date(result.generated_at).toLocaleString()}`}
        {result.truncated ? " · only the first 25 holdings were run" : ""}
      </span>
    </div>
  );
}

export function WorkflowsView({ onNotice }: { onNotice: (text: string | null) => void }) {
  const [workflows, setWorkflows] = useState<StudioWorkflow[]>([]);
  const [portfolios, setPortfolios] = useState<StudioPortfolio[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [portfolioId, setPortfolioId] = useState("local");
  const [error, setError] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [result, setResult] = useState<WorkflowRunResult | null>(null);

  const refreshWorkflows = useCallback(async () => {
    setWorkflows(await listStudioWorkflows());
  }, []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const [rows, books] = await Promise.all([
          listStudioWorkflows(),
          listStudioPortfolios(),
        ]);
        if (!alive) return;
        setWorkflows(rows);
        setPortfolios(books);
        setLoadError(null);
      } catch (err) {
        if (alive) setLoadError(`Workflow store unavailable: ${errorText(err)}`);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const unknown = useMemo(() => unknownWorkflowPlaceholders(text), [text]);
  const segments = useMemo(() => workflowSegments(text), [text]);
  const selected = workflows.find((w) => w.id === selectedId) ?? null;

  const pick = (workflow: StudioWorkflow) => {
    setSelectedId(workflow.id);
    setRefusal([]);
    setName(workflow.name);
    setText(workflow.text);
    setError(null);
    setResult(null);
    setConfirmDelete(false);
  };

  const startNew = () => {
    setRefusal([]);
    setSelectedId(null);
    setName("");
    setText("");
    setError(null);
    setResult(null);
    setConfirmDelete(false);
  };

  const save = async () => {
    setError(null);
    if (unknown.length > 0) {
      setError(
        `Unknown placeholder {${unknown[0]}}. Use ${WORKFLOW_PLACEHOLDER_NAMES.map((n) => `{${n}}`).join(", ")}.`,
      );
      return;
    }
    setSaving(true);
    try {
      const saved = await saveStudioWorkflow({ name, text }, selectedId ?? undefined);
      await refreshWorkflows();
      setSelectedId(saved.id);
      onNotice(`Workflow "${saved.name}" saved.`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!selectedId) return;
    try {
      await deleteStudioWorkflow(selectedId);
      await refreshWorkflows();
      startNew();
      onNotice("Workflow deleted.");
    } catch (err) {
      setError(errorText(err));
    }
  };

  // The run uses the saved template, so edits that are not saved yet must not be run silently.
  const dirty = selected !== null && (text !== selected.text || name !== selected.name);

  const run = async () => {
    if (!selected) {
      setError("Save the workflow before running it.");
      return;
    }
    if (dirty) {
      setError("Save changes before running: the run uses the saved template.");
      return;
    }
    setError(null);
    setRefusal([]);
    setRunning(true);
    try {
      setResult(await runStudioWorkflow(selected.id, portfolioId));
    } catch (err) {
      setResult(null);
      const problems = refusalProblems(err);
      if (problems) {
        setRefusal(problems);
        setError("Run refused: every placeholder needs a value for each holding.");
      } else {
        setError(`Run refused or failed: ${errorText(err)}`);
      }
    } finally {
      setRunning(false);
    }
  };

  const picked = portfolios.find((p) => p.id === portfolioId);

  return (
    <div style={{ display: "grid", gap: 12 }} data-testid="workflows-view">
      {loadError && (
        <div role="status" aria-live="polite" className="u-text-negative">
          {loadError}
        </div>
      )}

      <div
        className="u-flex u-gap-12"
        style={{ flexWrap: "wrap", alignItems: "flex-start" }}
      >
        <div style={{ flex: "1 1 220px", minWidth: 200, display: "grid", gap: 6 }}>
          <div className="u-flex u-items-center u-justify-between">
            <strong style={{ fontSize: 12 }}>Saved workflows</strong>
            <button type="button" className="btn u-btn-26" onClick={startNew}>
              New workflow
            </button>
          </div>
          {workflows.length === 0 ? (
            <Empty
              title="No workflows yet"
              body="Write a question with {TICKER} in it, then run it once per holding."
            />
          ) : (
            <ul
              aria-label="Saved workflows"
              style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 4 }}
            >
              {workflows.map((w) => (
                <li key={w.id}>
                  <button
                    type="button"
                    className="btn u-btn-26"
                    aria-pressed={selectedId === w.id}
                    onClick={() => pick(w)}
                    style={{ width: "100%", justifyContent: "flex-start" }}
                  >
                    {w.name}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <form
          aria-label="Workflow template"
          style={{ flex: "2 1 360px", minWidth: 260, display: "grid", gap: 8 }}
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label style={fieldStyle}>
            <span>Name</span>
            <input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
          </label>
          <label style={fieldStyle}>
            <span>Template</span>
            <textarea
              value={text}
              rows={4}
              maxLength={2000}
              onChange={(e) => setText(e.target.value)}
              aria-describedby="workflow-placeholder-help"
              spellCheck={false}
            />
          </label>
          <p
            id="workflow-placeholder-help"
            className="u-text-mute u-text-11"
            style={{ margin: 0 }}
          >
            Placeholders: {"{TICKER}"} the holding, {"{WEIGHT}"} its weight, {"{PORTFOLIO}"}{" "}
            the portfolio name. A run is refused while any placeholder has no value.
          </p>
          <div
            aria-label="Template preview"
            data-testid="workflow-preview"
            style={previewStyle}
          >
            {segments.length === 0 ? (
              <span className="u-text-mute">The preview appears here as you type.</span>
            ) : (
              segments.map((seg, index) =>
                seg.placeholder ? (
                  <mark
                    key={index}
                    data-known={seg.known ? "yes" : "no"}
                    style={seg.known ? markKnown : markUnknown}
                  >
                    {seg.text}
                  </mark>
                ) : (
                  <span key={index}>{seg.text}</span>
                ),
              )
            )}
          </div>
          {error && (
            <div
              role="status"
              aria-live="polite"
              className="u-text-negative"
              data-testid="workflow-error"
            >
              {error}
            </div>
          )}
          <div className="u-flex u-gap-8 u-items-center" style={{ flexWrap: "wrap" }}>
            <button
              type="submit"
              className="btn btn--accent u-btn-26"
              disabled={saving || !name.trim() || !text.trim()}
            >
              {selectedId ? "Save changes" : "Save workflow"}
            </button>
            {selectedId &&
              (confirmDelete ? (
                <button
                  type="button"
                  className="btn u-btn-26"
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
              ))}
          </div>
        </form>
      </div>

      <div className="u-flex u-gap-8 u-items-end" style={{ flexWrap: "wrap" }}>
        <label style={fieldStyle}>
          <span>Portfolio</span>
          <select
            aria-label="Portfolio"
            value={portfolioId}
            onChange={(e) => setPortfolioId(e.target.value)}
          >
            {(portfolios.length > 0 ? portfolios : FALLBACK_PORTFOLIOS).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.positions !== null && p.positions !== undefined
                  ? ` · ${p.positions} positions`
                  : ""}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn btn--accent u-btn-26"
          disabled={!selected || dirty || running || Boolean(picked?.error)}
          aria-busy={running}
          onClick={() => void run()}
        >
          {running ? "Running…" : "Run against portfolio"}
        </button>
        {picked?.error ? (
          <span className="u-text-negative u-text-11">{picked.error}</span>
        ) : null}
        {dirty ? (
          <span className="u-text-mute u-text-11">Save changes before running.</span>
        ) : null}
      </div>
      {refusal.length > 0 ? (
        <ul
          aria-label="Refused holdings"
          data-testid="workflow-refusals"
          className="u-text-negative u-text-11"
          style={{ margin: 0, paddingLeft: 18 }}
        >
          {refusal.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      ) : null}

      {result ? (
        <>
          <RunSummary result={result} />
          <DataGrid
            rows={result.rows}
            columns={ROW_COLUMNS}
            rowKey={(row) => row.symbol}
            density="compact"
            empty="no holdings"
            ariaLabel="Workflow comparison"
          />
        </>
      ) : (
        <p className="u-text-mute u-text-11" style={{ margin: 0 }}>
          Results appear here: one row per holding, with its method, cost and time.
        </p>
      )}
    </div>
  );
}

/** Shown until the portfolio list loads, so the picker always has its one local book. */
const FALLBACK_PORTFOLIOS: StudioPortfolio[] = [
  { id: "local", name: "Local book", positions: null },
];

const fieldStyle: CSSProperties = {
  display: "grid",
  gap: 3,
  fontSize: 12,
  color: "var(--text-mute)",
};

const previewStyle: CSSProperties = {
  whiteSpace: "pre-wrap",
  fontSize: 12,
  lineHeight: 1.5,
  color: "var(--text-primary)",
  background: "var(--surface-1)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 6,
  padding: "6px 8px",
  minHeight: 36,
};

const markKnown: CSSProperties = {
  color: "var(--accent)",
  background: "transparent",
  fontWeight: 600,
};

const markUnknown: CSSProperties = {
  color: "var(--negative)",
  background: "transparent",
  textDecoration: "underline wavy",
  fontWeight: 600,
};
