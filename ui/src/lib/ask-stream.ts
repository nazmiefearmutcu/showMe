/**
 * ASK streaming client. Reads `POST /api/ask/stream` (Server-Sent Events) and
 * folds the typed frames into a reducer state the pane renders.
 *
 * Honesty: the streamed `delta` text is PROVISIONAL. The final `done` envelope
 * replaces it, and the envelope's `method` says which path wrote the answer.
 * Nothing here invents numbers: a missing field stays missing (null), it is
 * never coerced to zero.
 */
import { loadSidecarAuthToken, waitForSidecarReady } from "./sidecar";
import {
  parseAskUsage,
  type AskEvidence,
  type AskHistoryTurn,
  type AskInjectedMemory,
  type AskIntent,
  type AskPhase,
  type AskPlan,
  type AskResponse,
  type AskStoredMessage,
  type AskUsage,
} from "./ask";

/** One tool/function call as the backend traces it (same shape for live and stored). */
export interface AskTraceCall {
  n?: number;
  code: string | null;
  origin?: string;
  status?: string;
  rows?: number | null;
  elapsed_ms?: number | null;
  as_of?: string | null;
  sources?: string[];
  /** Present on tool-loop calls only. */
  params?: Record<string, unknown>;
  /** Data mode the function reported for this call; null or absent means not reported. */
  data_mode?: string | null;
  /** Warnings the function or the guard attached to this call (for example a timeout or a removed span). */
  warnings?: string[];
  /** "running" while a call has started and not completed; absent or any other status once it has. */
  started_at?: string | null;
}

/** A call still running after this long is called out as slow in the activity trace. */
export const SLOW_CALL_THRESHOLD_MS = 5000;

/** True for a call that has started and not completed. */
export function isRunningCall(call: AskTraceCall): boolean {
  return call.status === "running";
}

/**
 * Client-clock elapsed time for a running call, from its `started_at` stamp.
 * Returns null when the stamp is missing or unparseable: an unknown elapsed time is never zero.
 */
export function runningElapsedMs(call: AskTraceCall, nowMs: number): number | null {
  if (!isRunningCall(call) || typeof call.started_at !== "string") return null;
  const started = Date.parse(call.started_at);
  if (!Number.isFinite(started)) return null;
  return Math.max(0, nowMs - started);
}

/** Running calls that have been going for at least `thresholdMs` by the client clock. */
export function slowRunningCalls(
  calls: AskTraceCall[],
  nowMs: number,
  thresholdMs: number = SLOW_CALL_THRESHOLD_MS,
): AskTraceCall[] {
  return calls.filter((c) => {
    const elapsed = runningElapsedMs(c, nowMs);
    return elapsed !== null && elapsed >= thresholdMs;
  });
}

/** A finished call whose own elapsed time reached the slow threshold. Unknown time is never slow. */
export function isSlowCompletedCall(
  call: AskTraceCall,
  thresholdMs: number = SLOW_CALL_THRESHOLD_MS,
): boolean {
  return (
    !isRunningCall(call) &&
    typeof call.elapsed_ms === "number" &&
    Number.isFinite(call.elapsed_ms) &&
    call.elapsed_ms >= thresholdMs
  );
}

/** One slow call tracked as a background record: still running, or finished after the threshold. */
export interface BackgroundCallRecord {
  n: number | null;
  code: string | null;
  state: "running" | "completed";
  /** Client-clock time for a running call; the call's own elapsed_ms once it has finished. */
  elapsed_ms: number | null;
}

/**
 * Background records for one answer's calls. Derived from each call's own timing
 * (its start stamp or its elapsed_ms), so a reloaded trace shows the same records.
 */
export function backgroundCallRecords(
  calls: AskTraceCall[],
  nowMs: number,
  thresholdMs: number = SLOW_CALL_THRESHOLD_MS,
): BackgroundCallRecord[] {
  const out: BackgroundCallRecord[] = [];
  for (const call of calls) {
    if (isRunningCall(call)) {
      const elapsed = runningElapsedMs(call, nowMs);
      if (elapsed !== null && elapsed >= thresholdMs) {
        out.push({ n: call.n ?? null, code: call.code, state: "running", elapsed_ms: elapsed });
      }
    } else if (isSlowCompletedCall(call, thresholdMs)) {
      out.push({
        n: call.n ?? null,
        code: call.code,
        state: "completed",
        elapsed_ms: call.elapsed_ms ?? null,
      });
    }
  }
  return out;
}

export interface AskStreamTrace {
  calls?: AskTraceCall[];
  plan?: Partial<AskPlan> | null;
  phases?: { name: string; elapsed_ms: number }[];
  tool_calls?: unknown[];
  injected_memory?: AskInjectedMemory[];
}

/** Final `done` event payload. */
export interface AskStreamEnvelope {
  query: string;
  mode?: string;
  answer: string;
  method?: string;
  method_label?: string;
  method_reason?: string;
  model_used?: string | null;
  provider?: string | null;
  cost_usd?: number;
  /** Token counts and the planner/answer cost split (absent on older envelopes). */
  usage?: AskUsage | null;
  dropped_sentences?: number;
  evidence?: AskTraceCall[];
  trace?: AskStreamTrace;
  injected_memory?: AskInjectedMemory[];
  warnings?: string[];
  elapsed_ms?: number;
  generated_at?: string;
  session_id?: string | null;
  /** Stored assistant message id when the answer was saved to a conversation. */
  turn_id?: number | null;
}

export interface AskStreamFrame {
  event: string;
  data: unknown;
}

export interface AskStreamState {
  phase: string | null;
  text: string;
  calls: AskTraceCall[];
  done: AskStreamEnvelope | null;
  error: string | null;
}

export const EMPTY_ASK_STREAM_STATE: AskStreamState = {
  phase: null,
  text: "",
  calls: [],
  done: null,
  error: null,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Split an SSE buffer into complete frames. The trailing partial block is
 * returned as `rest` so the caller can append the next network chunk to it.
 * Malformed JSON data is skipped (never shown as a value).
 */
export function parseSseBuffer(buffer: string): { frames: AskStreamFrame[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? "";
  const frames: AskStreamFrame[] = [];
  for (const block of blocks) {
    let event = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line === "" || line.startsWith(":")) continue;
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    if (dataLines.length === 0) continue;
    try {
      frames.push({ event, data: JSON.parse(dataLines.join("\n")) as unknown });
    } catch {
      /* a malformed frame is dropped, not rendered */
    }
  }
  return { frames, rest };
}

/** Drops calls still marked running. Used once the work they belong to has ended. */
export function withoutRunningCalls(calls: AskTraceCall[]): AskTraceCall[] {
  return calls.some(isRunningCall) ? calls.filter((c) => !isRunningCall(c)) : calls;
}

/** Re-stamps a running call's start with the client clock at arrival. Other frames pass through unchanged. */
export function stampRunningStart(frame: AskStreamFrame, arrivedAtIso: string): AskStreamFrame {
  if (frame.event !== "function" || !isRecord(frame.data) || frame.data.status !== "running") {
    return frame;
  }
  return { ...frame, data: { ...frame.data, started_at: arrivedAtIso } };
}

/** Pure reducer: folds one frame into the stream state. */
export function reduceAskStream(
  state: AskStreamState,
  frame: AskStreamFrame,
): AskStreamState {
  const data = frame.data;
  switch (frame.event) {
    case "phase": {
      if (!isRecord(data) || typeof data.name !== "string") return state;
      // A phase reported done means the work behind it has ended, so start rows it left
      // running are settled: a leg with no completion frame must not show "running" forever.
      const finished = data.status === "done";
      return {
        ...state,
        phase: data.name,
        calls: finished ? withoutRunningCalls(state.calls) : state.calls,
      };
    }
    case "function": {
      if (!isRecord(data)) return state;
      const call = data as unknown as AskTraceCall;
      // A start event (status "running") and its completion share the call's n:
      // the completion replaces the running row in place instead of adding a second one.
      if (typeof call.n === "number") {
        const at = state.calls.findIndex((c) => c.n === call.n);
        if (at >= 0) {
          const calls = state.calls.slice();
          calls[at] = call;
          return { ...state, calls };
        }
      }
      return { ...state, calls: [...state.calls, call] };
    }
    case "delta": {
      if (!isRecord(data) || typeof data.text !== "string") return state;
      return { ...state, text: state.text + data.text };
    }
    case "reset":
      return { ...state, text: "" };
    case "error": {
      const message =
        isRecord(data) && typeof data.message === "string" ? data.message : "Ask failed";
      return { ...state, error: message, calls: withoutRunningCalls(state.calls) };
    }
    case "done": {
      if (!isRecord(data) || typeof data.answer !== "string") return state;
      return {
        ...state,
        done: data as unknown as AskStreamEnvelope,
        text: data.answer,
        calls: withoutRunningCalls(state.calls),
      };
    }
    default:
      return state;
  }
}

export interface StreamAskOptions {
  query: string;
  mode?: "lite" | "deep";
  sessionId?: string | null;
  history?: AskHistoryTurn[];
  signal?: AbortSignal;
  onFrame?: (frame: AskStreamFrame, state: AskStreamState) => void;
  /**
   * The compliance preset. Omitted means the backend default (on). When false the
   * backend runs advice questions normally and records the preset as off in the trace.
   */
  compliance?: boolean;
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

/**
 * Stream one answer. Resolves with the `done` envelope, rejects with a clear
 * message on an `error` frame, an HTTP failure or a stream that ends early.
 * Aborting `signal` rejects with the fetch AbortError (the pane treats that as
 * a user stop).
 */
export async function streamAsk(options: StreamAskOptions): Promise<AskStreamEnvelope> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = await waitForSidecarReady();
  const headers = new Headers({
    "content-type": "application/json",
    accept: "text/event-stream",
  });
  const token = await loadSidecarAuthToken();
  if (token) headers.set("X-ShowMe-Token", token);

  const body: Record<string, unknown> = {
    query: options.query,
    mode: options.mode ?? "lite",
  };
  if (options.sessionId) body.session_id = options.sessionId;
  if (options.history && options.history.length > 0) body.history = options.history;
  if (options.compliance !== undefined) body.compliance = options.compliance;

  const res = await fetchFn(`${base}/api/ask/stream`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: options.signal,
  });
  if (!res.ok) throw new Error(`Ask stream failed (HTTP ${res.status})`);
  if (!res.body) throw new Error("Ask stream returned no body");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let state: AskStreamState = EMPTY_ASK_STREAM_STATE;

  const consume = (frames: AskStreamFrame[]) => {
    for (const raw of frames) {
      // The start clock is the client's arrival time, so the slow-call timer never depends on the server clock.
      const frame = stampRunningStart(raw, new Date().toISOString());
      state = reduceAskStream(state, frame);
      options.onFrame?.(frame, state);
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parsed = parseSseBuffer(buffer);
    buffer = parsed.rest;
    consume(parsed.frames);
  }
  buffer += decoder.decode();
  consume(parseSseBuffer(buffer + "\n\n").frames);

  if (state.error) throw new Error(state.error);
  if (!state.done) throw new Error("Ask stream ended before the answer was complete");
  return state.done;
}

/** Elapsed milliseconds for display. A missing value is an em dash, a reported 0 is "0ms". */
export function formatElapsedMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms === 0) return "0ms";
  if (ms < 1) return "<1ms";
  return `${Math.round(ms)}ms`;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function planFromTrace(raw: Partial<AskPlan> | null | undefined, query: string): AskPlan {
  const p: Record<string, unknown> = isRecord(raw) ? raw : {};
  return {
    intent: (str(p.intent) || "unknown") as AskIntent,
    action: str(p.action),
    rationale: str(p.rationale) || (raw ? "" : "No plan was recorded for this answer."),
    args: isRecord(p.args) ? p.args : { query },
    agents: Array.isArray(p.agents)
      ? p.agents.filter((a): a is string => typeof a === "string")
      : [],
  };
}

function evidenceFromCall(call: AskTraceCall): AskEvidence {
  return {
    branch: call.origin,
    code: call.code ?? undefined,
    sources: Array.isArray(call.sources) ? call.sources : [],
    status: call.status,
    rows: typeof call.rows === "number" ? call.rows : undefined,
    elapsed_ms: typeof call.elapsed_ms === "number" ? call.elapsed_ms : null,
    reason: null,
    data_mode: typeof call.data_mode === "string" ? call.data_mode : null,
  };
}

/** Maps the stream/stored envelope onto the AskResponse the answer card renders. */
export function envelopeToResponse(env: AskStreamEnvelope, query: string): AskResponse {
  const llmWritten = env.method === "llm" || env.method === "llm_tools";
  const usage = parseAskUsage(env.usage);
  // With usage recorded, the planner's own provenance is authoritative for the
  // plan card only. model_used, provider and was_llm_called keep describing the
  // answer as a whole (the writer), which is what the answer card reports.
  const planLlm = usage ? usage.plan.method === "llm" : llmWritten;
  const calls = env.trace?.calls ?? env.evidence ?? [];
  const phases: AskPhase[] = (env.trace?.phases ?? []).map((p) => ({
    name: p.name,
    elapsed_ms: p.elapsed_ms,
    output: {},
  }));
  return {
    query,
    plan: planFromTrace(env.trace?.plan, query),
    search: { evidence: calls.map(evidenceFromCall) },
    narrative: env.answer,
    highlights: [],
    viz: { kind: "none" },
    phases,
    elapsed_ms: env.elapsed_ms ?? 0,
    warnings: env.warnings ?? [],
    plan_method: planLlm ? "llm" : "deterministic",
    model_used: env.model_used ?? null,
    provider: env.provider ?? null,
    cost_usd: env.cost_usd ?? 0,
    was_llm_called: llmWritten && Boolean(env.model_used),
    injected_memory: memoryFromEnvelope(env),
    usage,
  };
}

/** Memory entries the backend says a model received; a missing list is an empty one, never a guess. */
function memoryFromEnvelope(env: AskStreamEnvelope): AskInjectedMemory[] {
  const rows = env.injected_memory ?? env.trace?.injected_memory ?? [];
  return rows
    .filter((row) => typeof row?.text === "string" && row.text.length > 0)
    .map((row) => ({
      id: String(row.id ?? ""),
      type: String(row.type ?? "note"),
      text: row.text,
      ...(typeof row.score === "number" ? { score: row.score } : {}),
    }));
}

/**
 * Rebuilds an answer from a stored assistant message. The stored record has no
 * wall-clock total, so elapsed is the sum of the measured phase durations.
 */
export function storedTurnToResponse(
  message: AskStoredMessage,
  query: string,
): AskResponse {
  const meta: Record<string, unknown> = isRecord(message.meta) ? message.meta : {};
  const trace = (isRecord(message.trace) ? message.trace : {}) as AskStreamTrace;
  const phaseSum = (trace.phases ?? []).reduce(
    (sum, p) => sum + (Number(p.elapsed_ms) || 0),
    0,
  );
  const env: AskStreamEnvelope = {
    query,
    answer: message.content,
    method: str(meta.method) || undefined,
    model_used: typeof meta.model === "string" ? meta.model : null,
    provider: typeof meta.provider === "string" ? meta.provider : null,
    cost_usd: typeof meta.cost_usd === "number" ? meta.cost_usd : 0,
    usage: parseAskUsage(meta.usage),
    warnings: [],
    elapsed_ms: phaseSum,
    trace,
  };
  return envelopeToResponse(env, query);
}
