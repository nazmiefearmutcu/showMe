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
