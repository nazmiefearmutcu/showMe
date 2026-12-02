/**
 * Agent studio client: user-authored agents, memory entries and scheduled
 * queries, all stored by the local backend (no login, no browser storage).
 *
 * HONESTY: a test run returns a per-function trace. Nothing here turns a
 * failed or unavailable function into a value; callers render the status
 * column as it comes back from the server.
 */
import { sidecarFetch } from "./sidecar";

export const AGENT_MODELS = ["none", "claude-haiku", "gpt-4o-mini"] as const;
export type AgentModel = (typeof AGENT_MODELS)[number];

export const MEMORY_TYPES = ["preference", "fact", "note"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export const MEMORY_SOURCES = ["manual", "ask", "agent_run"] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number];

export interface StudioAgent {
  id: string;
  name: string;
  description: string;
  instructions: string;
  functions: string[];
  model: AgentModel;
  created_at: string;
  updated_at: string;
}

export interface StudioAgentInput {
  name: string;
  description?: string;
  instructions?: string;
  functions: string[];
  model?: AgentModel;
}

export interface StudioMemoryEntry {
  id: string;
  type: MemoryType;
  text: string;
  enabled: boolean;
  /** manual (typed by the user), ask (saved from an answer) or agent_run. */
  source: MemorySource;
  created_at: string;
  updated_at?: string;
  /** Shared words with the search query (set only by a search). */
  score?: number;
}

export interface StudioSchedule {
  id: string;
  agent_id: string;
  agent_name: string;
  query: string;
  /** Set for interval schedules; null for cron schedules. */
  interval_minutes: number | null;
  /** Five-field cron expression (local time); null for interval schedules. */
  cron?: string | null;
  kind?: "interval" | "cron";
  enabled: boolean;
  created_at: string;
  last_run_at: string | null;
  /** Next due time from the backend scheduler (ISO, local offset), or null when paused. */
  next_run_at?: string | null;
  run_count: number;
  /** Notify through the configured notifier channels when a run finishes ok. */
  notify_on_done?: boolean;
  /** The saved ASK conversation that holds this schedule's run history. */
  conversation_id?: string | null;
  /** "deterministic": functions only, no model. "llm": a cited model summary behind the key and the daily cap. */
  mode?: ScheduleMode;
  /** Status of the most recent attempt ("blocked" when an LLM schedule was held back). */
  last_status?: StudioRun["status"] | null;
  last_block_reason?: string | null;
}

/** How a schedule produces its answer. Missing on older schedules, which are deterministic. */
export type ScheduleMode = "deterministic" | "llm";

export const SCHEDULE_MODE_LABELS: Record<ScheduleMode, string> = {
  deterministic: "Functions only (no model)",
  llm: "LLM summary (your key, daily cap)",
};

export interface StudioRun {
  id: string;
  schedule_id: string;
  agent_id: string;
  agent_name: string;
  /** "blocked": an LLM schedule held back before any function ran (no key, or the daily cap). */
  status: "ok" | "error" | "blocked";
  /** Why a blocked run did not run: "no_llm_key", "cost_cap" or "llm_unavailable". */
  block_reason?: string | null;
  /** "llm" when the text is model output; "deterministic" for the function trace; "none" when blocked. */
  method?: "llm" | "deterministic" | "none";
  model?: string | null;
  provider?: string | null;
  /** Model cost of this run in USD; 0 for a deterministic run. */
  cost_usd?: number;
  /** The cited model text, when the model wrote one. */
  narrative?: string | null;
  /** Why the model text was not used or the model step failed, when it did not succeed. */
  narration_reason?: string | null;
  mode?: ScheduleMode;
  answered: number;
  failed: number;
  summary: string;
  started_at: string;
  elapsed_ms: number;
  /** Channels that accepted the finished-run notice; null when notify was off, [] when none is configured. */
  notified?: string[] | null;
}

/** A saved workflow: a question template with {TICKER}, {WEIGHT} and {PORTFOLIO} placeholders. */
export interface StudioWorkflow {
  id: string;
  name: string;
  text: string;
  created_at: string;
  updated_at: string;
}

export interface StudioPortfolio {
  id: string;
  name: string;
  positions: number | null;
  as_of?: string;
  source?: string;
  error?: string;
}

/** One holding's answer in a workflow run, with its own provenance. Gaps are null, never zero. */
export interface WorkflowRow {
  symbol: string;
  weight_pct: number | null;
  weight_basis: string;
  query: string;
  status: "ok" | "error";
  answer: string | null;
  method: string | null;
  model_used: string | null;
  cost_usd: number | null;
  elapsed_ms: number | null;
  error: string | null;
}

export interface WorkflowRunResult {
  workflow: { id: string; name: string };
  portfolio: StudioPortfolio;
  rows: WorkflowRow[];
  count: number;
  answered: number;
  truncated: boolean;
  lite: boolean;
  total_cost_usd: number;
  generated_at: string;
}

export type TraceStatus = "ok" | "error" | "unavailable" | "skipped";

export interface AgentTraceRow {
  code: string;
  status: TraceStatus;
  data_mode: string;
  rows: number | null;
  elapsed_ms: number;
  reason: string;
}

export interface AgentTestResult {
  agent_id: string;
  agent_name: string;
  query: string;
  symbol: string | null;
  trace: AgentTraceRow[];
  answered: number;
  failed: number;
  injected_memory: Array<{ id: string; type: MemoryType; text: string }>;
  narrative: string;
  elapsed_ms: number;
  completed_at: string;
}

const BASE = "/api/agents/studio";

function json(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  };
}

function send(method: string, body?: unknown): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

/**
 * The list a sidecar response carries under ``key``. A response without that array (an
 * older sidecar, an error body) is a failed read, not an empty list: callers already
 * handle a rejected read, while ``undefined`` crashed the shell at boot (the schedule
 * notice watcher runs on every launch).
 */
function listOf<T>(res: unknown, key: string): T[] {
  const rows = res && typeof res === "object" ? (res as Record<string, unknown>)[key] : undefined;
  if (!Array.isArray(rows)) throw new Error(`the sidecar response has no ${key} list`);
  return rows as T[];
}

export async function listStudioAgents(): Promise<StudioAgent[]> {
  const res = await sidecarFetch<{ agents: StudioAgent[] }>(`${BASE}/agents`);
  return listOf<StudioAgent>(res, "agents");
}

export async function saveStudioAgent(
  input: StudioAgentInput,
  id?: string,
): Promise<StudioAgent> {
  const res = id
    ? await sidecarFetch<{ agent: StudioAgent }>(
        `${BASE}/agents/${encodeURIComponent(id)}`,
        send("PUT", input),
      )
    : await sidecarFetch<{ agent: StudioAgent }>(`${BASE}/agents`, json(input));
  return res.agent;
}

export async function deleteStudioAgent(id: string): Promise<void> {
  await sidecarFetch(`${BASE}/agents/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function exportStudioAgent(id: string): Promise<unknown> {
  return sidecarFetch(`${BASE}/agents/${encodeURIComponent(id)}/export`);
}

export async function importStudioAgents(payload: unknown): Promise<StudioAgent[]> {
  const res = await sidecarFetch<{ agents: StudioAgent[] }>(
    `${BASE}/agents/import`,
    json(payload),
  );
  return listOf<StudioAgent>(res, "agents");
}

export async function testStudioAgent(
  id: string,
  body: { query?: string; symbol?: string },
  signal?: AbortSignal,
): Promise<AgentTestResult> {
  return sidecarFetch<AgentTestResult>(`${BASE}/agents/${encodeURIComponent(id)}/test`, {
    ...json(body),
    signal,
  });
}

// -- teams ----------------------------------------------------------------

export const TEAM_MODES = ["parallel", "leader"] as const;
export type TeamMode = (typeof TEAM_MODES)[number];

/** Model tier a team's leader uses: "fast" = the router's cheapest model, "deep" = its stronger one (needs a key). */
export const TEAM_LLM_PROFILES = ["fast", "deep"] as const;
export type TeamLlmProfile = (typeof TEAM_LLM_PROFILES)[number];

export interface StudioTeam {
  id: string;
  name: string;
  description: string;
  mode: TeamMode;
  /** Absent on teams saved before profiles existed; those run as "fast". */
  llm_profile?: TeamLlmProfile;
  members: string[];
  leader_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface StudioTeamInput {
  name: string;
  description?: string;
  mode: TeamMode;
  llm_profile?: TeamLlmProfile;
  members: string[];
  leader_id?: string | null;
}

export interface TeamModelStatus {
  available: boolean;
  provider: "anthropic" | "openai" | null;
  reason: string | null;
}

export interface StudioTeamsEnvelope {
  teams: StudioTeam[];
  llm: TeamModelStatus;
}

export type TeamMemberStatus = "ok" | "error" | "skipped" | "not_delegated";

export interface TeamMemberRun {
  agent_id: string;
  agent_name: string;
  status: TeamMemberStatus;
  delegated?: boolean;
  assignment?: string | null;
  answered?: number;
  failed?: number;
  excluded_functions: string[];
  reason?: string;
  /** The member's own function trace, kept separate from every other member. */
  run: AgentTestResult | null;
}

export interface TeamRunResult {
  team_id: string;
  team_name: string;
  mode: TeamMode;
  leader_id: string | null;
  leader_name: string | null;
  query: string;
  symbol: string | null;
  members: TeamMemberRun[];
  llm: {
    available: boolean;
    called: boolean;
    model: string | null;
    cost_usd: number;
    error: string | null;
    profile?: TeamLlmProfile;
  };
  delegation: {
    source: "model" | "fallback";
    reason: string | null;
    plan: Array<{ member_id: string; assignment: string }> | null;
  } | null;
  synthesis: string | null;
  /** Parallel runs: every member's trace rows in one list (absent on older payloads). */
  merged?: TeamMergedRow[];
  answered: number;
  failed: number;
  narrative: string;
  elapsed_ms: number;
  completed_at: string;
}

export interface TeamMergedRow {
  agent_id: string | null;
  agent_name: string | null;
  code: string;
  status: "ok" | "error" | "unavailable" | "skipped";
  data_mode: string | null;
  rows: number | null;
  reason: string;
}

export async function listStudioTeams(): Promise<StudioTeamsEnvelope> {
  return sidecarFetch<StudioTeamsEnvelope>(`${BASE}/teams`);
}

export async function saveStudioTeam(input: StudioTeamInput, id?: string): Promise<StudioTeam> {
  const res = id
    ? await sidecarFetch<{ team: StudioTeam }>(`${BASE}/teams/${encodeURIComponent(id)}`, send("PUT", input))
    : await sidecarFetch<{ team: StudioTeam }>(`${BASE}/teams`, json(input));
  return res.team;
}

export async function deleteStudioTeam(id: string): Promise<void> {
  await sidecarFetch(`${BASE}/teams/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function runStudioTeam(
  id: string,
  body: { query?: string; symbol?: string },
  signal?: AbortSignal,
): Promise<TeamRunResult> {
  return sidecarFetch<TeamRunResult>(`${BASE}/teams/${encodeURIComponent(id)}/run`, {
    ...json(body),
    signal,
  });
}

/** All memory entries; with `query`, ordered by relevance and scored (keyword overlap, no embeddings). */
export async function listStudioMemory(query?: string): Promise<StudioMemoryEntry[]> {
  const q = query?.trim();
  const url = q ? `${BASE}/memory?q=${encodeURIComponent(q)}` : `${BASE}/memory`;
  const res = await sidecarFetch<{ entries: StudioMemoryEntry[] }>(url);
  return res.entries;
}

export async function addStudioMemory(
  type: MemoryType,
  text: string,
  source?: MemorySource,
): Promise<StudioMemoryEntry> {
  const res = await sidecarFetch<{ entry: StudioMemoryEntry }>(
    `${BASE}/memory`,
    json(source ? { type, text, source } : { type, text }),
  );
  return res.entry;
}

/** Rewrites an entry's type and/or text in place. The server keeps its source and creation time. */
export async function updateStudioMemory(
  id: string,
  patch: { type?: MemoryType; text?: string },
): Promise<StudioMemoryEntry> {
  const res = await sidecarFetch<{ entry: StudioMemoryEntry }>(
    `${BASE}/memory/${encodeURIComponent(id)}`,
    send("PATCH", patch),
  );
  return res.entry;
}

export async function setStudioMemoryEnabled(
  id: string,
  enabled: boolean,
): Promise<StudioMemoryEntry> {
  const res = await sidecarFetch<{ entry: StudioMemoryEntry }>(
    `${BASE}/memory/${encodeURIComponent(id)}`,
    send("PATCH", { enabled }),
  );
  return res.entry;
}

export async function deleteStudioMemory(id: string): Promise<void> {
  await sidecarFetch(`${BASE}/memory/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function clearStudioMemory(): Promise<number> {
  const res = await sidecarFetch<{ cleared: number }>(`${BASE}/memory/clear`, json({}));
  return res.cleared;
}

export async function listStudioSchedules(): Promise<StudioSchedule[]> {
  const res = await sidecarFetch<{ schedules: StudioSchedule[] }>(`${BASE}/schedules`);
  return listOf<StudioSchedule>(res, "schedules");
}

export async function createStudioSchedule(input: {
  agent_id: string;
  query: string;
  interval_minutes?: number;
  cron?: string;
  mode?: ScheduleMode;
}): Promise<StudioSchedule> {
  const res = await sidecarFetch<{ schedule: StudioSchedule }>(
    `${BASE}/schedules`,
    json(input),
  );
  return res.schedule;
}

export async function setStudioScheduleEnabled(
  id: string,
  enabled: boolean,
): Promise<StudioSchedule> {
  const res = await sidecarFetch<{ schedule: StudioSchedule }>(
    `${BASE}/schedules/${encodeURIComponent(id)}`,
    send("PATCH", { enabled }),
  );
  return res.schedule;
}

export async function deleteStudioSchedule(id: string): Promise<void> {
  await sidecarFetch(`${BASE}/schedules/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function recordStudioScheduleRun(
  id: string,
  run: {
    status: "ok" | "error";
    answered: number;
    failed: number;
    summary: string;
    started_at: string;
    elapsed_ms: number;
  },
): Promise<StudioRun> {
  const res = await sidecarFetch<{ run: StudioRun }>(
    `${BASE}/schedules/${encodeURIComponent(id)}/runs`,
    json(run),
  );
  return res.run;
}

export async function setStudioScheduleNotify(
  id: string,
  notify: boolean,
): Promise<StudioSchedule> {
  const res = await sidecarFetch<{ schedule: StudioSchedule }>(
    `${BASE}/schedules/${encodeURIComponent(id)}`,
    send("PATCH", { notify_on_done: notify }),
  );
  return res.schedule;
}

export async function listStudioScheduleRuns(id: string): Promise<StudioRun[]> {
  const res = await sidecarFetch<{ runs: StudioRun[] }>(
    `${BASE}/schedules/${encodeURIComponent(id)}/runs?limit=50`,
  );
  return listOf<StudioRun>(res, "runs");
}

export async function listStudioWorkflows(): Promise<StudioWorkflow[]> {
  const res = await sidecarFetch<{ workflows: StudioWorkflow[] }>(`${BASE}/workflows`);
  return res.workflows;
}

export async function saveStudioWorkflow(
  input: { name: string; text: string },
  id?: string,
): Promise<StudioWorkflow> {
  if (id) {
    const res = await sidecarFetch<{ workflow: StudioWorkflow }>(
      `${BASE}/workflows/${encodeURIComponent(id)}`,
      send("PUT", input),
    );
    return res.workflow;
  }
  const res = await sidecarFetch<{ workflow: StudioWorkflow }>(`${BASE}/workflows`, json(input));
  return res.workflow;
}

export async function deleteStudioWorkflow(id: string): Promise<void> {
  await sidecarFetch(`${BASE}/workflows/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function listStudioPortfolios(): Promise<StudioPortfolio[]> {
  const res = await sidecarFetch<{ portfolios: StudioPortfolio[] }>(`${BASE}/portfolios`);
  return res.portfolios;
}

/** Runs a saved workflow once per holding of the portfolio. Refused runs reject with the server's message. */
export async function runStudioWorkflow(
  id: string,
  portfolioId: string,
): Promise<WorkflowRunResult> {
  return sidecarFetch<WorkflowRunResult>(
    `${BASE}/workflows/${encodeURIComponent(id)}/run`,
    json({ portfolio_id: portfolioId }),
  );
}

// ── Pure helpers (no I/O) ────────────────────────────────────────────────

/** Parse a comma, space or newline separated list of function codes. */
export function parseFunctionList(text: string): string[] {
  const out: string[] = [];
  for (const part of text.split(/[\s,;]+/)) {
    const code = part.trim().toUpperCase();
    if (code && !out.includes(code)) out.push(code);
  }
  return out;
}

/** Parse an imported JSON file; throws a user-facing message on bad input. */
export function parseImportText(text: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("The file is not valid JSON.");
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new Error("The file must contain an agent object or a list of agents.");
  }
  return parsed;
}

export function agentExportFilename(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${slug || "agent"}.showme-agent.json`;
}

const PLACEHOLDER_RE = /\{\{\s*([A-Z][A-Z0-9_]{0,31})\s*\}\}/g;

/** Unique placeholder names (e.g. TICKER) in a workflow template, in order. */
export function findPlaceholders(template: string): string[] {
  const seen: string[] = [];
  for (const match of template.matchAll(PLACEHOLDER_RE)) {
    const name = match[1] ?? "";
    if (name && !seen.includes(name)) seen.push(name);
  }
  return seen;
}

/**
 * Fill a template. Returns the filled text and the placeholders that have no
 * value; callers must refuse to run while `missing` is non-empty.
 */
export function fillTemplate(
  template: string,
  values: Record<string, string>,
): { text: string; missing: string[] } {
  const missing: string[] = [];
  const text = template.replace(PLACEHOLDER_RE, (_whole, name: string) => {
    const value = (values[name] ?? "").trim();
    if (!value) {
      if (!missing.includes(name)) missing.push(name);
      return `{{${name}}}`;
    }
    return value;
  });
  return { text, missing };
}

export const SCHEDULE_PRESETS: Array<{ label: string; minutes: number }> = [
  { label: "Every 5 min", minutes: 5 },
  { label: "Every 15 min", minutes: 15 },
  { label: "Hourly", minutes: 60 },
  { label: "Every 4 hours", minutes: 240 },
  { label: "Daily", minutes: 1440 },
];

/**
 * True when the backend says a schedule is due now. The backend scheduler runs
 * due schedules, so the pane only reads this to show state.
 */
export function isScheduleDue(schedule: StudioSchedule, nowMs: number): boolean {
  if (!schedule.enabled) return false;
  if (schedule.next_run_at) {
    const next = Date.parse(schedule.next_run_at);
    return Number.isNaN(next) ? false : next <= nowMs;
  }
  // A cron schedule without a next run is one the backend cannot place
  // (invalid or never matching): it is not due, and the UI says so.
  if (schedule.cron) return false;
  if (!schedule.last_run_at) return true;
  const last = Date.parse(schedule.last_run_at);
  if (Number.isNaN(last) || schedule.interval_minutes === null) return true;
  return nowMs - last >= schedule.interval_minutes * 60_000;
}

/**
 * When the schedule runs next: the backend's answer, "now" before the first run
 * of an interval schedule, or null when paused or when no next run can be found.
 */
export function nextRunAt(schedule: StudioSchedule): string | null {
  if (!schedule.enabled) return null;
  if (schedule.next_run_at) return schedule.next_run_at;
  if (schedule.cron) return null;
  if (!schedule.last_run_at) return "now";
  const last = Date.parse(schedule.last_run_at);
  if (Number.isNaN(last) || schedule.interval_minutes === null) return "now";
  return new Date(last + schedule.interval_minutes * 60_000).toISOString();
}

/** Human label for a schedule's timing: its cron expression or its interval. */
export function describeSchedule(schedule: StudioSchedule): string {
  if (schedule.cron) return `Cron ${schedule.cron}`;
  return formatInterval(schedule.interval_minutes ?? 0);
}

export function formatInterval(minutes: number): string {
  const preset = SCHEDULE_PRESETS.find((p) => p.minutes === minutes);
  if (preset) return preset.label;
  if (minutes % 1440 === 0) return `Every ${minutes / 1440} d`;
  if (minutes % 60 === 0) return `Every ${minutes / 60} h`;
  return `Every ${minutes} min`;
}

/** Workflow placeholders the backend fills per holding. Anything else in braces is refused on save. */
export const WORKFLOW_PLACEHOLDER_NAMES = ["TICKER", "WEIGHT", "PORTFOLIO"] as const;

const WORKFLOW_PLACEHOLDER_RE = /\{([A-Z][A-Z0-9_]{1,19})\}/g;

export interface WorkflowSegment {
  text: string;
  /** True for a {NAME} placeholder, so the editor can highlight it. */
  placeholder: boolean;
  /** False for a placeholder the backend would refuse (unknown name). */
  known: boolean;
}

/** Splits a workflow template into plain and placeholder pieces, in order, for highlighting. */
export function workflowSegments(text: string): WorkflowSegment[] {
  const out: WorkflowSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(WORKFLOW_PLACEHOLDER_RE)) {
    const index = match.index ?? 0;
    if (index > last) out.push({ text: text.slice(last, index), placeholder: false, known: true });
    const name = match[1] ?? "";
    out.push({
      text: match[0],
      placeholder: true,
      known: (WORKFLOW_PLACEHOLDER_NAMES as readonly string[]).includes(name),
    });
    last = index + match[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), placeholder: false, known: true });
  return out;
}

/** Distinct placeholder names used in a template (known and unknown), in first-use order. */
export function workflowPlaceholderNames(text: string): string[] {
  const seen: string[] = [];
  for (const match of text.matchAll(WORKFLOW_PLACEHOLDER_RE)) {
    const name = match[1] ?? "";
    if (!seen.includes(name)) seen.push(name);
  }
  return seen;
}

/** Placeholders the backend would refuse: names outside TICKER, WEIGHT and PORTFOLIO. */
export function unknownWorkflowPlaceholders(text: string): string[] {
  return workflowPlaceholderNames(text).filter(
    (name) => !(WORKFLOW_PLACEHOLDER_NAMES as readonly string[]).includes(name),
  );
}
