/**
 * Editable plan steps for an ASK answer. A step is one showMe function call
 * (code + JSON params) the user can edit, reorder, drop or run. Running goes
 * through the same `/api/fn/{code}` route the function panes use, one step at a
 * time, with per-step status, elapsed time and rows.
 *
 * Honesty: a step that returns no row count keeps `rows: null` (a gap), never 0.
 * Order-placing and account-changing functions are refused here as well as by
 * the backend gate (see backend/showme/assistant/ask_policy.py).
 */
import { sidecarFetch } from "./sidecar";
import type { AskTraceCall } from "./ask-stream";
import type { AskStoredMessage } from "./ask";

export type PlanStepStatus = "idle" | "running" | "done" | "error" | "blocked" | "skipped";

export interface PlanStep {
  id: string;
  code: string;
  params: Record<string, unknown>;
  enabled: boolean;
  status: PlanStepStatus;
  elapsed_ms: number | null;
  rows: number | null;
  error: string | null;
}

/** Destructive / account-changing codes that Ask never runs (mirrors the backend deny list). */
export const BLOCKED_PLAN_CODES: ReadonlySet<string> = new Set([
  "EMSX",
  "AIM",
  "TSOX",
  "FXGO",
  "BBGT",
  "EXEC",
  "ACCT",
  "LOTS",
  "PORT_WHATIF",
]);

/**
 * Applies the backend gate's answers to plan steps. A step the gate denies is
 * marked blocked with its reason. A step the gate did not answer for (for
 * example a code past the server's per-request cap) is also blocked: an
 * unchecked step must never run. Returns the same array when nothing changes,
 * so callers can skip a state update.
 */
export function applyGateDecisions(
  steps: readonly PlanStep[],
  decisions: Readonly<Record<string, { allowed: boolean; reason: string }>>,
): PlanStep[] {
  let changed = false;
  const next = steps.map((step) => {
    if (step.status === "blocked") return step;
    const decision = decisions[step.code.trim().toUpperCase()];
    if (decision?.allowed) return step;
    changed = true;
    return {
      ...step,
      status: "blocked" as const,
      error: decision
        ? `Blocked by the assistant policy: ${decision.reason}`
        : "Blocked: the assistant policy check did not answer for this function",
    };
  });
  return changed ? next : (steps as PlanStep[]);
}

const CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,31}$/;

export function isValidPlanCode(code: string): boolean {
  return CODE_PATTERN.test(code.trim().toUpperCase());
}

export function isBlockedPlanCode(code: string): boolean {
  return BLOCKED_PLAN_CODES.has(code.trim().toUpperCase());
}

let stepSeq = 0;
function nextStepId(): string {
  stepSeq += 1;
  return `step-${Date.now().toString(36)}-${stepSeq}`;
}

function makeStep(code: string, params: Record<string, unknown> = {}): PlanStep {
  const normalized = code.trim().toUpperCase();
  const blocked = isBlockedPlanCode(normalized);
  return {
    id: nextStepId(),
    code: normalized,
    params,
    enabled: !blocked,
    status: blocked ? "blocked" : "idle",
    elapsed_ms: null,
    rows: null,
    error: blocked ? "Blocked in Ask: destructive or account-changing function" : null,
  };
}

/** Seeds editable steps from the calls an answer actually ran (deduplicated by code and params). */
export function stepsFromCalls(
  calls: readonly Pick<AskTraceCall, "code" | "params">[],
): PlanStep[] {
  const seen = new Set<string>();
  const steps: PlanStep[] = [];
  for (const call of calls) {
    if (!call.code) continue;
    const params = call.params && typeof call.params === "object" ? call.params : {};
    const key = `${call.code}:${JSON.stringify(params)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // Stable id (position + code), so React keys and the per-step drafts survive re-renders.
    steps.push({
      ...makeStep(call.code, params),
      id: `call-${steps.length}-${call.code.toUpperCase()}`,
    });
  }
  return steps;
}

/** Returns a new list with the step moved one place up (-1) or down (+1). */
export function moveStep(
  steps: readonly PlanStep[],
  index: number,
  direction: -1 | 1,
): PlanStep[] {
  const target = index + direction;
  if (index < 0 || index >= steps.length || target < 0 || target >= steps.length) {
    return [...steps];
  }
  const next = [...steps];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

/**
 * Changes a step's function code. A destructive code is blocked here too, so
 * editing a step's code field cannot turn it into a runnable step.
 */
export function setStepCode(
  steps: readonly PlanStep[],
  index: number,
  code: string,
): PlanStep[] {
  const normalized = code.trim().toUpperCase();
  return steps.map((s, i) => {
    if (i !== index) return s;
    if (isBlockedPlanCode(normalized)) {
      return {
        ...s,
        code: normalized,
        enabled: false,
        status: "blocked",
        elapsed_ms: null,
        rows: null,
        error: "Blocked in Ask: destructive or account-changing function",
      };
    }
    return {
      ...s,
      code: normalized,
      enabled: s.status === "blocked" ? true : s.enabled,
      status: "idle",
      elapsed_ms: null,
      rows: null,
      error: null,
    };
  });
}

export function removeStep(steps: readonly PlanStep[], index: number): PlanStep[] {
  return steps.filter((_, i) => i !== index);
}

/** Adds a step after validating the code. Returns an error string instead of a blank step. */
export function addStep(
  steps: readonly PlanStep[],
  code: string,
): { steps: PlanStep[]; error: string | null } {
  const normalized = code.trim().toUpperCase();
  if (!isValidPlanCode(normalized)) {
    return { steps: [...steps], error: "Enter a function code such as QUOT or DES" };
  }
  return { steps: [...steps, makeStep(normalized)], error: null };
}

/**
 * Parses an edited params JSON object. Returns the updated step, or an error
 * message (the step is left untouched) so an invalid draft never runs.
 */
export function setStepParamsText(
  steps: readonly PlanStep[],
  index: number,
  text: string,
): { steps: PlanStep[]; error: string | null } {
  const trimmed = text.trim();
  let parsed: unknown = {};
  if (trimmed.length > 0) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { steps: [...steps], error: "Params must be valid JSON" };
    }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { steps: [...steps], error: "Params must be a JSON object" };
  }
  return {
    steps: steps.map((s, i) =>
      i === index ? { ...s, params: parsed as Record<string, unknown>, error: null } : s,
    ),
    error: null,
  };
}

export function paramsToText(params: Record<string, unknown>): string {
  return Object.keys(params).length === 0 ? "" : JSON.stringify(params, null, 2);
}

export function toggleStep(
  steps: readonly PlanStep[],
  index: number,
  enabled: boolean,
): PlanStep[] {
  return steps.map((s, i) =>
    i === index && s.status !== "blocked" ? { ...s, enabled } : s,
  );
}

/** Rows a function result reports, or null when it reports none. */
export function rowsOfResult(result: unknown): number | null {
  if (typeof result !== "object" || result === null) return null;
  const record = result as Record<string, unknown>;
  if (typeof record.rows === "number" && Number.isFinite(record.rows)) return record.rows;
  if (Array.isArray(record.data)) return record.data.length;
  return null;
}

export type PlanRunner = (
  code: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<unknown>;

/** Default runner: the same `/api/fn/{code}` route the function panes use. */
export const sidecarPlanRunner: PlanRunner = (code, params, signal) =>
  sidecarFetch<unknown>(`/api/fn/${encodeURIComponent(code)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
    signal,
  });

/**
 * Runs the enabled steps in order. `onUpdate` receives the whole list after each
 * status change so the UI can render progress. A failed step is marked `error`
 * and the run continues with the next step. An abort stops the run and marks
 * the remaining steps `skipped`.
 */
export async function runPlanSteps(
  steps: readonly PlanStep[],
  runner: PlanRunner,
  onUpdate: (steps: PlanStep[]) => void,
  signal?: AbortSignal,
  clock: () => number = () => Date.now(),
): Promise<PlanStep[]> {
  // A destructive code is never run, whatever state the step is in (an edited
  // code field can carry one in). Such steps are marked blocked here.
  let current = steps.map((s): PlanStep => {
    if (isBlockedPlanCode(s.code)) {
      return {
        ...s,
        enabled: false,
        status: "blocked",
        error: "Blocked in Ask: destructive or account-changing function",
      };
    }
    return s.enabled && s.status !== "blocked"
      ? {
          ...s,
          status: "idle" as PlanStepStatus,
          rows: null,
          elapsed_ms: null,
          error: null,
        }
      : s;
  });
  onUpdate(current);
  for (let i = 0; i < current.length; i++) {
    const step = current[i];
    if (!step.enabled || step.status === "blocked") continue;
    if (signal?.aborted) {
      current = current.map((s, j) =>
        j >= i && s.enabled && s.status !== "blocked" ? { ...s, status: "skipped" } : s,
      );
      onUpdate(current);
      break;
    }
    current = current.map((s, j) => (j === i ? { ...s, status: "running" } : s));
    onUpdate(current);
    const started = clock();
    try {
      const result = await runner(step.code, step.params, signal);
      const elapsed = Math.max(0, clock() - started);
      current = current.map((s, j) =>
        j === i
          ? {
              ...s,
              status: "done",
              elapsed_ms: elapsed,
              rows: rowsOfResult(result),
              error: null,
            }
          : s,
      );
    } catch (err) {
      const elapsed = Math.max(0, clock() - started);
      const message = err instanceof Error ? err.message : String(err);
      current = current.map((s, j) =>
        j === i ? { ...s, status: "error", elapsed_ms: elapsed, error: message } : s,
      );
    }
    onUpdate(current);
  }
  return current;
}

/** One finished run of a plan: when it started, the wall-clock total and each step's outcome. */
export interface PlanRunStep {
  code: string;
  status: PlanStepStatus;
  elapsed_ms: number | null;
  rows: number | null;
}

export interface PlanRun {
  ran_at: string;
  elapsed_ms: number | null;
  steps: PlanRunStep[];
}

/** Keeps the run history bounded, the same way the backend stores it. */
export const MAX_PLAN_RUNS = 20;

/** Builds the history record for a run that just finished. Gaps stay null. */
export function planRunFromSteps(
  steps: readonly PlanStep[],
  ranAt: string,
  elapsedMs: number | null,
): PlanRun {
  return {
    ran_at: ranAt,
    elapsed_ms: elapsedMs,
    steps: steps
      .filter((s) => s.enabled || s.status !== "idle")
      .map((s) => ({
        code: s.code,
        status: s.status,
        elapsed_ms: s.elapsed_ms,
        rows: s.rows,
      })),
  };
}

export function appendPlanRun(runs: readonly PlanRun[], run: PlanRun): PlanRun[] {
  return [...runs, run].slice(-MAX_PLAN_RUNS);
}

const STEP_STATUSES: ReadonlySet<string> = new Set([
  "idle",
  "done",
  "error",
  "blocked",
  "skipped",
]);

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads plan steps saved by the backend (`meta.ask_plan.steps`). A stored
 * "running" status can only come from a run that never finished, so it is
 * shown as not run. Malformed rows are dropped rather than trusted.
 */
export function planStepsFromStored(raw: unknown): PlanStep[] {
  if (!Array.isArray(raw)) return [];
  const steps: PlanStep[] = [];
  raw.forEach((item, index) => {
    if (!isRecord(item) || typeof item.code !== "string" || !item.code.trim()) return;
    const code = item.code.trim().toUpperCase();
    const status = typeof item.status === "string" && STEP_STATUSES.has(item.status)
      ? (item.status as PlanStepStatus)
      : "idle";
    const blocked = isBlockedPlanCode(code);
    steps.push({
      id: typeof item.id === "string" && item.id ? item.id : `stored-${index}-${code}`,
      code,
      params: isRecord(item.params) ? item.params : {},
      enabled: blocked ? false : item.enabled !== false,
      status: blocked ? "blocked" : status,
      elapsed_ms: finiteOrNull(item.elapsed_ms),
      rows: finiteOrNull(item.rows),
      error: blocked
        ? "Blocked in Ask: destructive or account-changing function"
        : typeof item.error === "string"
          ? item.error
          : null,
    });
  });
  return steps;
}

/** Reads the saved run history (`meta.ask_plan.runs`), dropping malformed entries. */
export function planRunsFromStored(raw: unknown): PlanRun[] {
  if (!Array.isArray(raw)) return [];
  const runs: PlanRun[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const steps: PlanRunStep[] = [];
    if (Array.isArray(item.steps)) {
      for (const st of item.steps) {
        if (!isRecord(st) || typeof st.code !== "string") continue;
        const status = typeof st.status === "string" && (STEP_STATUSES.has(st.status) || st.status === "running" || st.status === "blocked")
          ? (st.status as PlanStepStatus)
          : "idle";
        steps.push({
          code: st.code,
          status: status === "running" ? "idle" : status,
          elapsed_ms: finiteOrNull(st.elapsed_ms),
          rows: finiteOrNull(st.rows),
        });
      }
    }
    runs.push({
      ran_at: typeof item.ran_at === "string" ? item.ran_at : "",
      elapsed_ms: finiteOrNull(item.elapsed_ms),
      steps,
    });
  }
  return runs.slice(-MAX_PLAN_RUNS);
}

/** Counts a run's step outcomes for the history summary line. */
export function summarizeRun(run: PlanRun): { done: number; failed: number; skipped: number; blocked: number } {
  const count = (status: PlanStepStatus) => run.steps.filter((s) => s.status === status).length;
  return { done: count("done"), failed: count("error"), skipped: count("skipped"), blocked: count("blocked") };
}

/** Metadata key under which the backend keeps an answer's edited plan and run history. */
export const PLAN_META_KEY = "ask_plan";
/** Edits are saved after the user pauses for this long (runs save at once). */
export const PLAN_SAVE_DEBOUNCE_MS = 600;

/** Stored assistant message id behind a turn id (`a-<id>`), or null for an answer that was not saved. */
export function storedTurnNumber(turnId: string): number | null {
  const match = /^a-(\d+)$/.exec(turnId);
  return match ? Number(match[1]) : null;
}

/**
 * Why a plan edit or run for this answer cannot reach the conversation store, or null when it can.
 * The pane shows the reason as a notice so no edit or run is dropped silently.
 */
export function unsavedPlanNotice(sessionId: string | null, turnId: string): string | null {
  const stored = storedTurnNumber(turnId) !== null;
  if (sessionId && stored) return null;
  if (stored) return "Plan edits and runs are kept only until you reopen this answer's conversation from the sidebar.";
  if (sessionId) return "Plan edits and runs are not saved: this answer has no stored turn yet. Ask again to keep them.";
  return "Plan edits and runs are not saved: this answer is not in a conversation. Ask again to keep them.";
}

/** Plan steps and run history saved with each answer of a conversation, keyed by turn id. */
export function planStateFromMessages(
  messages: readonly AskStoredMessage[],
): { steps: Record<string, PlanStep[]>; runs: Record<string, PlanRun[]> } {
  const steps: Record<string, PlanStep[]> = {};
  const runs: Record<string, PlanRun[]> = {};
  for (const m of messages) {
    if (m.role !== "assistant" || !m.meta) continue;
    const saved: unknown = m.meta[PLAN_META_KEY];
    if (typeof saved !== "object" || saved === null) continue;
    const record = saved as Record<string, unknown>;
    const key = `a-${m.id}`;
    steps[key] = planStepsFromStored(record.steps);
    runs[key] = planRunsFromStored(record.runs);
  }
  return { steps, runs };
}

