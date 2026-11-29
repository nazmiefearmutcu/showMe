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
