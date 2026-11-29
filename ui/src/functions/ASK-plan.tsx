/**
 * Editable plan card for one ASK answer. The steps are the function calls the
 * answer ran; the user can edit a step's code and params, reorder, drop, add,
 * switch off, and then run the enabled steps in order. Nothing runs until the
 * Run button is pressed.
 *
 * The card is a native <details> so it stays closed until asked for.
 */
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { fetchAskGate, type AskGateDecision, type AskUsage } from "@/lib/ask";
import {
  addStep,
  applyGateDecisions,
  moveStep,
  paramsToText,
  removeStep,
  setStepCode,
  setStepParamsText,
  summarizeRun,
  toggleStep,
  type PlanRun,
  type PlanStep,
  type PlanStepStatus,
} from "@/lib/ask-plan";

export interface ASKPlanCardProps {
  steps: PlanStep[];
  rationale: string;
  running: boolean;
  onChange: (steps: PlanStep[]) => void;
  onRun: () => void;
  /** Finished runs of this plan, oldest first. Shown newest first. */
  runs?: PlanRun[];
  /**
   * Provider-reported usage for this answer. Undefined means the caller gave
   * no provenance at all; null means the answer predates usage recording.
   */
  usage?: AskUsage | null;
}

type GateState =
  | { status: "loading" }
  | { status: "ready"; decisions: Record<string, AskGateDecision> }
  | { status: "error"; message: string };

const STATUS_LABEL: Record<PlanStepStatus, string> = {
  idle: "not run",
  running: "running",
  done: "done",
  error: "failed",
  blocked: "blocked",
  skipped: "skipped",
};

function formatElapsed(ms: number | null): string {
  return ms === null ? "—" : `${Math.round(ms)} ms`;
}

function formatRunTime(iso: string): string {
  const when = new Date(iso);
  return Number.isNaN(when.getTime()) ? "time unknown" : when.toLocaleString();
}

/** Run history: one line per run with its outcome counts and total time. */
export function PlanRunHistory({ runs }: { runs: PlanRun[] }) {
  if (runs.length === 0) {
    return <p style={hint}>No runs yet. Each run is kept here, and saved with the answer.</p>;
  }
  return (
    <ol style={histList} aria-label="Plan run history" data-testid="ask-plan-history">
      {[...runs].reverse().map((run, index) => {
        const counts = summarizeRun(run);
        return (
          <li key={`${run.ran_at}-${index}`} style={histRow}>
            <span style={histWhen}>{formatRunTime(run.ran_at)}</span>
            <span style={histSummary}>
              {counts.done} done · {counts.failed} failed · {counts.skipped} skipped
              {counts.blocked > 0 ? ` · ${counts.blocked} blocked` : ""} ·{" "}
              {run.elapsed_ms === null ? "time —" : `${Math.round(run.elapsed_ms)} ms`}
            </span>
            <span style={histCodes}>
              {run.steps.map((st) => `${st.code} ${st.status}`).join(" · ") || "no steps"}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

function formatTokens(value: number): string {
  // Pinned locale: token counts read the same on every machine.
  return value.toLocaleString("en-US");
}

/**
 * What produced the plan, stated plainly. A deterministic plan says no model
 * was called; an LLM plan shows the provider's own token counts and the cost
 * split between the planner and everything after it.
 */
function PlanProvenance({ usage }: { usage: AskUsage | null }) {
  if (usage === null) {
    return (
      <p style={hint} data-testid="ask-plan-provenance">
        Token usage was not recorded for this answer.
      </p>
    );
  }
  if (usage.plan.method !== "llm") {
    return (
      <p style={hint} data-testid="ask-plan-provenance">
        Plan built by rules: no model was called for the plan, so it has no tokens or cost.
      </p>
    );
  }
  const planModel = [usage.plan.provider, usage.plan.model].filter(Boolean).join(" · ");
  const planTotal = usage.plan.cost_usd + usage.answer_cost_usd;
  return (
    <dl style={provenanceGrid} data-testid="ask-plan-provenance">
      <dt style={provenanceKey}>Planned by</dt>
      <dd style={provenanceValue}>{planModel || "model"}</dd>
      <dt style={provenanceKey}>Planner tokens</dt>
      <dd style={provenanceValue}>
        {formatTokens(usage.plan.input_tokens)} in · {formatTokens(usage.plan.output_tokens)} out
      </dd>
      <dt style={provenanceKey}>Whole ask tokens</dt>
      <dd style={provenanceValue}>
        {formatTokens(usage.input_tokens)} in · {formatTokens(usage.output_tokens)} out
      </dd>
      <dt style={provenanceKey}>Cost</dt>
      <dd style={provenanceValue}>
        planner {formatUsd(usage.plan.cost_usd)} · after plan {formatUsd(usage.answer_cost_usd)} · total{" "}
        {formatUsd(planTotal)}
      </dd>
    </dl>
  );
}

export function ASKPlanCard({
  steps,
  rationale,
  running,
  onChange,
  onRun,
  runs = [],
  usage,
}: ASKPlanCardProps) {
  const [newCode, setNewCode] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [paramDrafts, setParamDrafts] = useState<Record<string, string>>({});
  const [paramErrors, setParamErrors] = useState<Record<string, string>>({});
  const [gate, setGate] = useState<GateState>({ status: "loading" });

  // The backend category gate decides which codes may run. Steps it denies are
  // marked blocked in the plan itself, so a run can never include them.
  const codesKey = [
    ...new Set(steps.map((s) => s.code.trim().toUpperCase()).filter((code) => code.length > 0)),
  ].join(",");
  const stepsRef = useRef(steps);
  stepsRef.current = steps;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    let cancelled = false;
    if (!codesKey) {
      setGate({ status: "ready", decisions: {} });
      return;
    }
    setGate({ status: "loading" });
    fetchAskGate(codesKey.split(",")).then(
      (decisions) => {
        if (!cancelled) setGate({ status: "ready", decisions });
      },
      (err: unknown) => {
        if (!cancelled) {
          setGate({ status: "error", message: err instanceof Error ? err.message : String(err) });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [codesKey]);

  useEffect(() => {
    if (gate.status !== "ready") return;
    const next = applyGateDecisions(stepsRef.current, gate.decisions);
    if (next !== stepsRef.current) onChangeRef.current(next);
  }, [gate]);

  const gateReady = gate.status === "ready";
  const enabledCount = steps.filter((s) => s.enabled && s.status !== "blocked").length;

  const onParamsChange = (index: number, step: PlanStep, text: string) => {
    setParamDrafts((prev) => ({ ...prev, [step.id]: text }));
    const result = setStepParamsText(steps, index, text);
    setParamErrors((prev) => {
      const next = { ...prev };
      if (result.error) next[step.id] = result.error;
      else delete next[step.id];
      return next;
    });
    if (!result.error) onChange(result.steps);
  };

  return (
    <details style={card} data-testid="ask-plan-card">
      <summary style={summary}>
        Plan steps · {enabledCount} of {steps.length} enabled
      </summary>
      <div style={body}>
        {rationale ? <p style={hint}>{rationale}</p> : null}
        {usage !== undefined ? <PlanProvenance usage={usage} /> : null}

        {steps.length === 0 ? (
          <p style={hint}>
            This answer ran no function calls, so there are no steps to edit.
          </p>
        ) : (
          <ol style={stepList} aria-label="Plan steps">
            {steps.map((step, index) => {
              const draft = paramDrafts[step.id] ?? paramsToText(step.params);
              const error = paramErrors[step.id] ?? step.error;
              const blocked = step.status === "blocked";
              return (
                <li key={step.id} style={stepRow} data-status={step.status}>
                  <div style={stepHead}>
                    <span style={stepIndex}>{index + 1}</span>
                    <label style={checkLabel}>
                      <input
                        type="checkbox"
                        checked={step.enabled && !blocked}
                        disabled={blocked || running}
                        onChange={(e) =>
                          onChange(toggleStep(steps, index, e.target.checked))
                        }
                        aria-label={`Run step ${index + 1}`}
                      />
                    </label>
                    <input
                      value={step.code}
                      disabled={running}
                      onChange={(e) => onChange(setStepCode(steps, index, e.target.value))}
                      aria-label={`Step ${index + 1} function code`}
                      style={codeInput}
                      spellCheck={false}
                    />
                    <span style={statusText} data-testid="ask-plan-step-status">
                      {STATUS_LABEL[step.status]} · {formatElapsed(step.elapsed_ms)} ·{" "}
                      {step.rows === null ? "rows —" : `${step.rows.toLocaleString()} rows`}
                    </span>
                    <span style={stepActions}>
                      <button
                        type="button"
                        style={tinyButton}
                        onClick={() => onChange(moveStep(steps, index, -1))}
                        disabled={index === 0 || running}
                        aria-label={`Move step ${index + 1} up`}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        style={tinyButton}
                        onClick={() => onChange(moveStep(steps, index, 1))}
                        disabled={index === steps.length - 1 || running}
                        aria-label={`Move step ${index + 1} down`}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        style={tinyButton}
                        onClick={() => onChange(removeStep(steps, index))}
                        disabled={running}
                        aria-label={`Remove step ${index + 1}`}
                      >
                        Remove
                      </button>
                    </span>
                  </div>
                  <textarea
                    value={draft}
                    onChange={(e) => onParamsChange(index, step, e.target.value)}
                    disabled={blocked || running}
                    aria-label={`Step ${index + 1} params JSON`}
                    rows={2}
                    spellCheck={false}
                    placeholder='{"symbol": "AAPL"}'
                    style={paramsArea}
                  />
                  {error ? (
                    <p role="status" style={errorText}>
                      {error}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ol>
        )}

        <div style={addRow}>
          <input
            value={newCode}
            onChange={(e) => {
              setNewCode(e.target.value);
              setAddError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                const result = addStep(steps, newCode);
                if (result.error) setAddError(result.error);
                else {
                  onChange(result.steps);
                  setNewCode("");
                }
              }
            }}
            placeholder="Add a function code, e.g. QUOT"
            aria-label="New step function code"
            style={codeInput}
            disabled={running}
            spellCheck={false}
          />
          <button
            type="button"
            style={tinyButton}
            disabled={running || !newCode.trim()}
            onClick={() => {
              const result = addStep(steps, newCode);
              if (result.error) setAddError(result.error);
              else {
                onChange(result.steps);
                setNewCode("");
              }
            }}
          >
            Add step
          </button>
        </div>
        {addError ? (
          <p role="status" style={errorText}>
            {addError}
          </p>
        ) : null}

        <div style={runRow}>
          <span style={hint}>
            {gate.status === "loading"
              ? "Checking steps against the assistant policy..."
              : gate.status === "error"
                ? `The assistant policy check could not be reached (${gate.message}), so steps cannot run.`
                : "Steps run one after another; a failed step does not stop the rest."}
          </span>
          <button
            type="button"
            className="btn btn--accent"
            onClick={onRun}
            disabled={running || enabledCount === 0 || !gateReady}
            aria-busy={running}
            style={runButton}
          >
            {running ? "Running steps…" : "Run steps"}
          </button>
        </div>

        <details style={historyBox} data-testid="ask-plan-history-card">
          <summary style={historySummary}>Run history · {runs.length} saved</summary>
          <div style={historyBody}>
            <PlanRunHistory runs={runs} />
          </div>
        </details>
      </div>
    </details>
  );
}

const card: CSSProperties = {
  border: "1px solid var(--border-subtle)",
  borderRadius: 8,
  background: "var(--surface-1)",
  padding: "6px 10px",
};

const summary: CSSProperties = {
  cursor: "pointer",
  color: "var(--text-primary)",
  fontSize: 12,
  fontWeight: 600,
};

const body: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 8,
  paddingTop: 8,
};

const hint: CSSProperties = {
  margin: 0,
  color: "var(--text-mute)",
  fontSize: 12,
  lineHeight: 1.4,
};

const stepList: CSSProperties = {
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "flex",
  flexDirection: "column",
  gap: 8,
};

const stepRow: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  padding: "6px 0",
  borderBottom: "1px solid var(--border-subtle)",
};

const stepHead: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 6,
};

const stepIndex: CSSProperties = {
  color: "var(--text-mute)",
  fontVariantNumeric: "tabular-nums",
  minWidth: 16,
  textAlign: "right",
};

const checkLabel: CSSProperties = { display: "inline-flex", alignItems: "center" };

const codeInput: CSSProperties = {
  width: 130,
  padding: "3px 6px",
  fontSize: 12,
  fontFamily: "monospace",
  color: "var(--text-primary)",
  background: "var(--bg)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
};

const statusText: CSSProperties = {
  color: "var(--text-mute)",
  fontSize: 11,
  fontVariantNumeric: "tabular-nums",
  marginLeft: "auto",
};

const stepActions: CSSProperties = { display: "inline-flex", gap: 4 };

const tinyButton: CSSProperties = {
  padding: "2px 8px",
  fontSize: 11,
  color: "var(--text-primary)",
  background: "transparent",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  cursor: "pointer",
};

const paramsArea: CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  padding: "4px 6px",
  fontSize: 12,
  fontFamily: "monospace",
  color: "var(--text-primary)",
  background: "var(--bg)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  resize: "vertical",
};

const errorText: CSSProperties = {
  margin: 0,
  color: "var(--negative)",
  fontSize: 12,
};

const addRow: CSSProperties = {
  display: "flex",
  gap: 6,
  alignItems: "center",
};

const runRow: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  flexWrap: "wrap",
};

const runButton: CSSProperties = { padding: "4px 12px", fontSize: 12 };

const histList: CSSProperties = {
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "flex",
  flexDirection: "column",
  gap: 6,
};

const histRow: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 4,
  alignItems: "baseline",
  fontSize: 11,
  fontVariantNumeric: "tabular-nums",
  borderBottom: "1px solid var(--border-subtle)",
  paddingBottom: 4,
};

const histWhen: CSSProperties = { color: "var(--text-primary)", minWidth: 150 };

const histSummary: CSSProperties = { color: "var(--text-mute)" };

const histCodes: CSSProperties = {
  color: "var(--text-mute)",
  fontFamily: "monospace",
  width: "100%",
  wordBreak: "break-word",
};

const historyBox: CSSProperties = { borderTop: "1px solid var(--border-subtle)", paddingTop: 6 };

const historySummary: CSSProperties = {
  cursor: "pointer",
  color: "var(--text-mute)",
  fontSize: 12,
};

const historyBody: CSSProperties = { paddingTop: 6 };

const provenanceGrid: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "max-content 1fr",
  columnGap: 12,
  rowGap: 4,
  margin: 0,
  fontSize: 12,
};

const provenanceKey: CSSProperties = { color: "var(--text-mute)", margin: 0 };

const provenanceValue: CSSProperties = {
  margin: 0,
  color: "var(--text-primary)",
  fontVariantNumeric: "tabular-nums",
  textAlign: "right",
};
