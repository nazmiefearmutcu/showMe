/**
 * ASKB orchestrator client — talks to the sidecar's `/api/ask` endpoint.
 */
import { sidecarFetch } from "./sidecar";
import { streamAsk, type AskStreamEnvelope } from "./ask-stream";

export type AskIntent =
  | "scan"
  | "portfolio_overview"
  | "function"
  | "lookup"
  | "compare"
  | "news"
  | "unknown";

export interface AskPlan {
  intent: AskIntent;
  action: string;
  rationale: string;
  args: Record<string, unknown>;
  agents: string[];
}

export interface AskHighlight {
  label: string;
  value: number | string;
  tone: "neutral" | "positive" | "negative" | "warn" | "muted";
}

export interface AskPhase {
  name: string;
  elapsed_ms: number;
  output: Record<string, unknown>;
}

export interface AskVizPaneHint {
  code: string;
  symbol?: string;
}

export interface AskViz {
  kind: "table" | "chart" | "cards" | "metric" | "split" | "none";
  title?: string;
  code?: string;
  rows_n?: number;
  open_pane_hint?: AskVizPaneHint;
  panes?: AskVizPaneHint[];
}

export interface AskFanoutBranch {
  kind?: string;
  code?: string;
  data?: unknown;
  warnings?: string[];
  evidence?: AskEvidence[];
}

export interface AskEvidence {
  branch?: string;
  code?: string;
  sources?: string[];
  status?: string;
  rows?: number;
  top?: string[];
  elapsed_ms?: number | null;
  reason?: string | null;
  /** live | cached | synthetic | delayed | stale | snapshot, or null when the call did not report one. */
  data_mode?: string | null;
}

/**
 * Provider-reported usage for one ask, stored with the answer. ``plan`` covers
 * the planner call only; ``input_tokens``/``output_tokens`` cover the whole
 * ask (planner, tool loop and narration). Null values are never coerced to 0.
 */
export interface AskUsagePlan {
  method: "llm" | "deterministic";
  model: string | null;
  provider: string | null;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

export interface AskUsage {
  input_tokens: number;
  output_tokens: number;
  plan: AskUsagePlan;
  /** Cost of everything after the plan (tool loop and narration), in USD. */
  answer_cost_usd: number;
}

/** Reads the usage object from an envelope or a stored message. Anything malformed is null. */
export function parseAskUsage(value: unknown): AskUsage | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const plan = v.plan;
  if (!plan || typeof plan !== "object") return null;
  const p = plan as Record<string, unknown>;
  const num = (x: unknown): number | null =>
    typeof x === "number" && Number.isFinite(x) ? x : null;
  const inTok = num(v.input_tokens);
  const outTok = num(v.output_tokens);
  const planIn = num(p.input_tokens);
  const planOut = num(p.output_tokens);
  const planCost = num(p.cost_usd);
  const answerCost = num(v.answer_cost_usd);
  if (
    inTok === null ||
    outTok === null ||
    planIn === null ||
    planOut === null ||
    planCost === null ||
    answerCost === null
  ) {
    return null;
  }
  return {
    input_tokens: inTok,
    output_tokens: outTok,
    answer_cost_usd: answerCost,
    plan: {
      method: p.method === "llm" ? "llm" : "deterministic",
      model: typeof p.model === "string" ? p.model : null,
      provider: typeof p.provider === "string" ? p.provider : null,
      input_tokens: planIn,
      output_tokens: planOut,
      cost_usd: planCost,
    },
  };
}

export interface AskResponse {
  query: string;
  plan: AskPlan;
  search: {
    kind?: string;
    code?: string;
    data?: unknown;
    warnings?: string[];
    /** Present when intent === "briefing" — keys are leg names. */
    branches?: Record<string, AskFanoutBranch>;
    branch_names?: string[];
    evidence?: AskEvidence[];
  };
  narrative: string;
  highlights: AskHighlight[];
  viz: AskViz;
  phases: AskPhase[];
  elapsed_ms: number;
  warnings: string[];
  /**
   * Honest provenance for the PLAN step. The ANSWER (narrative + highlights)
   * is ALWAYS a deterministic composition from real function outputs; only
   * the PLAN may call an LLM. These describe the plan step truthfully.
   */
  plan_method?: "llm" | "deterministic";
  /** Real model id when an LLM actually planned (e.g. "claude-haiku-4-5"). */
  model_used?: string | null;
  provider?: string | null;
  /** Real ledger delta in USD for this ask ($0.00 on the deterministic path). */
  cost_usd?: number;
  was_llm_called?: boolean;
  /**
   * Agent-studio memory entries the model received for this answer (empty when
   * no model ran). Shown under the answer so the user sees what was used.
   */
  injected_memory?: AskInjectedMemory[];
  /** Token counts and cost split for the ask. Null when the answer predates usage recording. */
  usage?: AskUsage | null;
}

/** One saved memory entry that was sent to a model for an answer. */
export interface AskInjectedMemory {
  id: string;
  type: string;
  text: string;
  score?: number;
}

/**
 * One prior conversation turn sent for multi-turn context (G4 OPP wave).
 * The backend sanitizes/caps the list; the planner consumes it only when it
 * advertises a `history` parameter (today's deterministic planner ignores
 * it, so the pane's session thread is the working memory).
 */
export interface AskHistoryTurn {
  role: "user" | "agent";
  content: string;
}

export async function ask(
  query: string,
  signal?: AbortSignal,
  history?: AskHistoryTurn[],
): Promise<AskResponse> {
  // Routed through sidecarFetch so the auth token + port-discovery layer
  // both apply. See ARCH-05 P2 in the quality audit.
  const body: { query: string; history?: AskHistoryTurn[] } = { query };
  if (history && history.length) body.history = history;
  return sidecarFetch<AskResponse>("/api/ask", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

/** One step of a streamed answer: a provisional text fragment, or a request to discard the text so far. */
export type AskChunk = { type: "delta"; text: string } | { type: "reset" };

/**
 * Streams one answer from `POST /api/ask/stream` (same orchestrator, guardrails
 * and tool policy as `ask`). `onChunk` receives each provisional delta as it
 * arrives; the resolved envelope carries the final answer, the model id and the
 * generation time. Aborting `signal` rejects with the fetch AbortError.
 *
 * `mode` "lite" never calls an LLM; "deep" lets the backend use the configured
 * model when a key exists and the daily cost cap allows it, otherwise it says why.
 */
export async function askStream(
  query: string,
  signal: AbortSignal | undefined,
  onChunk: (chunk: AskChunk) => void,
  mode: "lite" | "deep" = "deep",
): Promise<AskStreamEnvelope> {
  return streamAsk({
    query,
    mode,
    signal,
    onFrame: (frame) => {
      if (frame.event === "reset") {
        onChunk({ type: "reset" });
        return;
      }
      if (frame.event === "delta") {
        const data = frame.data as { text?: unknown } | null;
        if (data && typeof data.text === "string") onChunk({ type: "delta", text: data.text });
      }
    },
  });
}

// ── Saved conversations (backend SQLite store, /api/ask/sessions) ─────────
// Sessions live in the local app data directory, never in browser storage and
// never behind a login. Every call is a plain sidecar request.

export interface AskSessionSummary {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  message_count: number;
  /**
   * How the newest answer ended: "answered" or "failed". Null for conversations
   * saved before outcomes were recorded, which the history reads by message count.
   */
  outcome?: "answered" | "failed" | null;
}

export interface AskSessionList {
  sessions: AskSessionSummary[];
  count: number;
  query: string;
}

export interface AskStoredMessage {
  id: number;
  role: "user" | "assistant";
  content: string;
  /** Trace persisted with the answer: { calls, plan, phases, tool_calls }. */
  trace: Record<string, unknown> | null;
  /** Provenance persisted with the answer (method, model, provider, cost_usd...). */
  meta: Record<string, unknown> | null;
  created_at: string;
  /** "answered" or "failed" on assistant turns recorded with an outcome; null otherwise. */
  outcome?: "answered" | "failed" | null;
}

export interface AskSessionDetail extends AskSessionSummary {
  messages: AskStoredMessage[];
}

export async function listAskSessions(q?: string): Promise<AskSessionList> {
  const term = (q ?? "").trim();
  const suffix = term ? `?q=${encodeURIComponent(term)}` : "";
  return sidecarFetch<AskSessionList>(`/api/ask/sessions${suffix}`);
}

export async function createAskSession(title?: string): Promise<AskSessionSummary> {
  const body: { title?: string } = {};
  if (title && title.trim()) body.title = title.trim();
  return sidecarFetch<AskSessionSummary>("/api/ask/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function getAskSession(id: string): Promise<AskSessionDetail> {
  return sidecarFetch<AskSessionDetail>(`/api/ask/sessions/${encodeURIComponent(id)}`);
}

export async function renameAskSession(id: string, title: string): Promise<AskSessionSummary> {
  return sidecarFetch<AskSessionSummary>(`/api/ask/sessions/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title }),
  });
}

/** The backend category gate's verdict for one function code (ask_policy.decide). */
export interface AskGateDecision {
  code: string;
  allowed: boolean;
  reason: string;
}

/** Asks the backend gate about plan steps. Unknown codes come back denied. */
export async function fetchAskGate(codes: string[]): Promise<Record<string, AskGateDecision>> {
  const query = codes.map((code) => encodeURIComponent(code)).join(",");
  const body = await sidecarFetch<{ decisions: Record<string, AskGateDecision> }>(
    `/api/ask/gate?codes=${query}`,
  );
  return body.decisions ?? {};
}

/** Drop the newest stored question/answer pair so a regenerated answer replaces it. */
export async function deleteLastAskTurn(id: string): Promise<AskSessionDetail> {
  return sidecarFetch<AskSessionDetail>(
    `/api/ask/sessions/${encodeURIComponent(id)}/turns/last`,
    { method: "DELETE" },
  );
}

/** Remove every stored turn of a conversation (the conversation and its title stay). */
export async function clearAskTurns(id: string): Promise<AskSessionDetail> {
  return sidecarFetch<AskSessionDetail>(`/api/ask/sessions/${encodeURIComponent(id)}/turns`, {
    method: "DELETE",
  });
}

export async function deleteAskSession(id: string): Promise<{ deleted: boolean; id: string }> {
  return sidecarFetch<{ deleted: boolean; id: string }>(
    `/api/ask/sessions/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

/** Saves the edited plan steps and run history of one saved answer (PUT .../turns/{id}/plan). */
export async function saveAskTurnPlan(
  sessionId: string,
  turnId: number,
  plan: { steps: unknown[]; runs: unknown[] },
): Promise<{ turn_id: number; steps: number; runs: number; updated_at: string }> {
  return sidecarFetch<{ turn_id: number; steps: number; runs: number; updated_at: string }>(
    `/api/ask/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(String(turnId))}/plan`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(plan),
    },
  );
}

// ── ASK tools browser (manifest detail and saved-conversation usage) ─────

export interface AskToolParameter {
  name: string;
  label: string;
  control: string;
  required: boolean;
  description: string;
  unit: string | null;
  options: unknown[];
}

export interface AskToolDetail {
  code: string;
  registered: boolean;
  /** True only for functions the agent studio accepts (read-only categories, not ALRT). */
  read_only: boolean;
  has_manifest: boolean;
  name: string | null;
  intent: string | null;
  parameters: AskToolParameter[];
  provider: {
    primary: string;
    fallbacks: string[];
    acceptable_modes: string[];
  } | null;
  usage?: AskToolDetailUsage | null;
}

export interface AskToolUsageRow {
  code: string;
  calls: number;
  last_used_at: string | null;
}

export interface AskToolUsage {
  usage: AskToolUsageRow[];
  /** Total number of codes with saved usage (all pages). */
  count: number;
  returned: number;
  offset: number;
  limit: number | null;
  next_offset: number | null;
  /** True when the totals were reused because the saved answers did not change. */
  cached: boolean | null;
  source: string;
  as_of: string;
}

/** One code's saved-conversation usage, carried on its tool detail. Null when the store could not be read. */
export interface AskToolDetailUsage {
  calls: number;
  last_used_at: string | null;
  source: string;
  as_of: string;
}

export async function fetchToolDetail(code: string): Promise<AskToolDetail> {
  return sidecarFetch<AskToolDetail>(`/api/ask/tools/${encodeURIComponent(code)}`);
}

/** One page of saved-conversation usage per code (default 100 codes; the server caps at 500). */
export async function fetchToolUsage(page?: { limit?: number; offset?: number }): Promise<AskToolUsage> {
  const params = new URLSearchParams();
  if (page?.limit !== undefined) params.set("limit", String(page.limit));
  if (page?.offset !== undefined) params.set("offset", String(page.offset));
  const query = params.toString();
  return sidecarFetch<AskToolUsage>(`/api/ask/tools/usage${query ? `?${query}` : ""}`);
}
