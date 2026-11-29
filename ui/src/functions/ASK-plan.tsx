/**
 * Editable plan card for one ASK answer. The steps are the function calls the
 * answer ran; the user can edit a step's code and params, reorder, drop, add,
 * switch off, and then run the enabled steps in order. Nothing runs until the
 * Run button is pressed.
 *
 * The card is a native <details> so it stays closed until asked for.
 */
import { useState, type CSSProperties } from "react";
import {
  addStep,
  moveStep,
  paramsToText,
  removeStep,
  setStepParamsText,
  toggleStep,
  type PlanStep,
  type PlanStepStatus,
} from "@/lib/ask-plan";

export interface ASKPlanCardProps {
  steps: PlanStep[];
  rationale: string;
  running: boolean;
  onChange: (steps: PlanStep[]) => void;
  onRun: () => void;
}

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

export function ASKPlanCard({
  steps,
  rationale,
  running,
  onChange,
  onRun,
}: ASKPlanCardProps) {
  const [newCode, setNewCode] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [paramDrafts, setParamDrafts] = useState<Record<string, string>>({});
  const [paramErrors, setParamErrors] = useState<Record<string, string>>({});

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
                      onChange={(e) =>
                        onChange(
                          steps.map((s, i) =>
                            i === index
                              ? {
                                  ...s,
                                  code: e.target.value.trim().toUpperCase(),
                                  status: "idle",
                                  rows: null,
                                  elapsed_ms: null,
                                  error: null,
                                }
                              : s,
                          ),
                        )
                      }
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
            Steps run one after another; a failed step does not stop the rest.
          </span>
          <button
            type="button"
            className="btn btn--accent"
            onClick={onRun}
            disabled={running || enabledCount === 0}
            aria-busy={running}
            style={runButton}
          >
            {running ? "Running steps…" : "Run steps"}
          </button>
        </div>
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
