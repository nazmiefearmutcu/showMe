/**
 * Client for background ASK tasks (/api/ask/tasks).
 *
 * A task is a stored question that the backend runs while the user does other
 * things. The backend owns the state machine; this module only mirrors it.
 * Numbers are never invented here: a missing value stays null and is shown as a gap.
 */
import { sidecarFetch } from "./sidecar";

export type AskTaskState =
  "queued" | "running" | "paused" | "needs_input" | "done" | "failed" | "cancelled";

export type AskTaskAction = "pause" | "resume" | "reply" | "cancel" | "delete";

export type AskTaskMode = "lite" | "deep";

export interface AskTaskProgress {
  kind: "function" | "phase" | "start" | "budget" | "input";
  at?: string;
  n?: number;
  code?: string | null;
  origin?: string | null;
  status?: string | null;
  rows?: number | null;
  elapsed_ms?: number | null;
  as_of?: string | null;
  data_mode?: string | null;
  name?: string | null;
  mode?: string | null;
  note?: string | null;
  question?: string | null;
}

export interface AskTaskGuardEntry {
  stage: string;
  flags?: string[];
  removed?: number;
  truncated?: boolean;
  advice_request?: boolean;
  blocked?: boolean;
  reason?: string;
  code?: string;
}

/** One data call the answer was built from; `as_of` is null when the function reported none. */
export interface AskTaskCall {
  code?: string;
  status?: string;
  rows?: number | null;
  as_of?: string | null;
  sources?: string[];
  data_mode?: string | null;
}

export interface AskTaskResult {
  answer: string | null;
  method: string | null;
  method_label: string | null;
  method_reason: string | null;
  provider: string | null;
  model_used: string | null;
  cost_usd: number;
  warnings: string[];
  trace: {
    calls?: AskTaskCall[];
    guard?: AskTaskGuardEntry[];
  };
  generated_at: string | null;
  elapsed_ms: number | null;
}

export interface AskTask {
  id: string;
  session_id: string | null;
  query: string;
  mode: AskTaskMode;
  state: AskTaskState;
  terminal: boolean;
  actions: AskTaskAction[];
  /** Last steps only in list responses; `progress_count` is the full number. */
  progress: AskTaskProgress[];
  progress_count: number;
  result: AskTaskResult | null;
  question: string | null;
  reply: string | null;
  error: string | null;
  cost_usd: number;
  created_at: string;
  updated_at: string;
}

export interface AskTaskList {
  tasks: AskTask[];
  count: number;
}

export function listAskTasks(signal?: AbortSignal): Promise<AskTaskList> {
  return sidecarFetch<AskTaskList>("/api/ask/tasks?limit=50", { signal });
}

export function getAskTask(id: string, signal?: AbortSignal): Promise<AskTask> {
  return sidecarFetch<AskTask>(`/api/ask/tasks/${encodeURIComponent(id)}`, { signal });
}

export function createAskTask(
  query: string,
  mode: AskTaskMode,
  sessionId?: string | null,
): Promise<AskTask> {
  const body: { query: string; mode: AskTaskMode; session_id?: string } = { query, mode };
  if (sessionId) body.session_id = sessionId;
  return sidecarFetch<AskTask>("/api/ask/tasks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function control(id: string, action: "pause" | "resume" | "cancel"): Promise<AskTask> {
  return sidecarFetch<AskTask>(`/api/ask/tasks/${encodeURIComponent(id)}/${action}`, {
    method: "POST",
  });
}

export const pauseAskTask = (id: string) => control(id, "pause");
export const resumeAskTask = (id: string) => control(id, "resume");
export const cancelAskTask = (id: string) => control(id, "cancel");

export function replyAskTask(id: string, reply: string): Promise<AskTask> {
  return sidecarFetch<AskTask>(`/api/ask/tasks/${encodeURIComponent(id)}/reply`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reply }),
  });
}

export function deleteAskTask(id: string): Promise<{ deleted: boolean; id: string }> {
  return sidecarFetch<{ deleted: boolean; id: string }>(
    `/api/ask/tasks/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

/** States the backend still works on (and that the list should poll for). */
export const ACTIVE_TASK_STATES: readonly AskTaskState[] = [
  "queued",
  "running",
  "paused",
  "needs_input",
];

export function isActiveTask(state: AskTaskState): boolean {
  return ACTIVE_TASK_STATES.includes(state);
}
