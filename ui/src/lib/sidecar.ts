/**
 * Sidecar HTTP client — talks to the Python backend on its discovered port.
 *
 * Outside Tauri (vite preview / browser dev) we fall back to localhost:8765
 * so designers can still wire components to a hand-started ShowMe instance.
 */
import { observationAsOf, recordPaneContract } from "./pane-contract-store";
import { useAppStore } from "./store";
import { invoke, isInTauri, listen } from "./tauri";

let _port: number | null = null;
let _listenStarted = false;
const subs = new Set<(port: number) => void>();

// Auth token captured at sidecar boot. The Tauri shell exposes it via the
// `sidecar_auth_token` invoke command and republishes on respawn through the
// `sidecar:auth_token` event. Backend rejects /api/* requests (except
// /api/health and /api/x/health) without a matching X-ShowMe-Token header.
// See ARCH-05 P2 in the quality audit.
let _authToken: string | null = null;
let _authTokenListenStarted = false;

function publishPort(port: number) {
  _port = port;
  useAppStore.getState().setSidecarPort(port);
  subs.forEach((s) => s(port));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function rejectAfter(ms: number, message: string): Promise<never> {
  return new Promise((_, reject) => {
    window.setTimeout(() => reject(new Error(message)), ms);
  });
}

function timeoutSignal(timeoutMs: number): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    cancel: () => window.clearTimeout(timer),
  };
}

/**
 * Default per-request deadline for signal-less `sidecarFetch` callers
 * (UI-ROBUSTNESS F1). A hung handler / half-open TCP connection used to
 * leave `useLiveQuotesInternal.refresh`'s `await Promise.all(...)` pending
 * forever, which kept `polling === true` and silently skipped every future
 * 30 s poll. With a deadline the fetch rejects, `finally` releases the
 * loop, and the next poll recovers on its own. Callers that pass their own
 * `init.signal` (e.g. `fetchFunctionIndex`, the portfolio abort plumbing)
 * keep full control — the default deadline does not apply to them.
 */
const DEFAULT_SIDECAR_TIMEOUT_MS = 15_000;

async function readPortSnapshot(): Promise<number | null> {
  try {
    const { port } = await invoke<{ port: number | null }>("sidecar_port");
    if (port) publishPort(port);
    return port ?? null;
  } catch (err) {
    console.warn("sidecar_port invoke failed", err);
    return null;
  }
}

async function ensureSidecarPortListener() {
  if (_listenStarted || !isInTauri()) return;
  _listenStarted = true;
  try {
    await listen<number>("sidecar:port", (e) => {
      if (e.payload) publishPort(e.payload);
    });
  } catch (err) {
    _listenStarted = false;
    console.warn("sidecar:port listen failed", err);
  }
}

async function ensureSidecarAuthTokenListener() {
  if (_authTokenListenStarted || !isInTauri()) return;
  _authTokenListenStarted = true;
  try {
    await listen<string | null>("sidecar:auth_token", (e) => {
      // Tauri republishes on respawn so the renderer always carries the
      // current token. Null payloads clear the cache.
      _authToken = e.payload ?? null;
    });
  } catch (err) {
    _authTokenListenStarted = false;
    console.warn("sidecar:auth_token listen failed", err);
  }
}

/**
 * Fetch (and memoize) the current sidecar auth token from the Tauri shell.
 * Returns null when running outside Tauri or when the shell has not produced
 * a token yet. Subsequent calls hit the cache; respawn refresh comes from
 * the `sidecar:auth_token` event.
 */
export async function loadSidecarAuthToken(): Promise<string | null> {
  if (!isInTauri()) {
    // Browser-mode dev fallback: if the operator started a dev sidecar with
    // `SHOWME_AUTH_TOKEN=<x>` and stashed the same string in
    // `localStorage["showme.devAuthToken"]`, attach it to outgoing fetches.
    // Tauri builds never read this — they go through the invoke path below.
    if (typeof window !== "undefined") {
      const fromLs = window.localStorage.getItem("showme.devAuthToken");
      if (fromLs) return fromLs;
    }
    return null;
  }
  await ensureSidecarAuthTokenListener();
  if (_authToken) return _authToken;
  try {
    const t = await invoke<string | null>("sidecar_auth_token");
    if (t) _authToken = t;
    return _authToken;
  } catch (err) {
    console.warn("sidecar_auth_token invoke failed", err);
    return null;
  }
}

export async function bootstrapSidecarPort(timeoutMs = 45_000): Promise<number | null> {
  if (!isInTauri()) return null;
  await ensureSidecarPortListener();
  // Install the auth-token listener early so respawn events don't slip past
  // before the first protected fetch fires.
  await ensureSidecarAuthTokenListener();
  const deadline = Date.now() + timeoutMs;
  do {
    const port = await readPortSnapshot();
    if (port) return port;
    await sleep(150);
  } while (!_port && Date.now() < deadline);
  return _port;
}

export function onSidecarPort(cb: (port: number) => void): () => void {
  subs.add(cb);
  if (_port) cb(_port);
  return () => subs.delete(cb);
}

/** Browser-only dev default. The Tauri shell always publishes a real port. */
const DEFAULT_BROWSER_SIDECAR_PORT = 8765;
const BROWSER_STORED_PORT_KEY = "showme.sidecarPort";

export function sidecarBaseUrl(): string {
  if (_port) return `http://127.0.0.1:${_port}`;
  if (isInTauri()) return "http://127.0.0.1:0";
  const storedPort = browserStoredSidecarPort();
  if (storedPort) {
    publishPort(storedPort);
    return `http://127.0.0.1:${storedPort}`;
  }
  // Fallback for browser-only dev.
  publishPort(DEFAULT_BROWSER_SIDECAR_PORT);
  return `http://127.0.0.1:${DEFAULT_BROWSER_SIDECAR_PORT}`;
}

export function sidecarWsUrl(): string {
  if (_port) return `ws://127.0.0.1:${_port}`;
  if (isInTauri()) return "ws://127.0.0.1:0";
  const storedPort = browserStoredSidecarPort();
  if (storedPort) {
    publishPort(storedPort);
    return `ws://127.0.0.1:${storedPort}`;
  }
  publishPort(DEFAULT_BROWSER_SIDECAR_PORT);
  return `ws://127.0.0.1:${DEFAULT_BROWSER_SIDECAR_PORT}`;
}

function browserStoredSidecarPort(): number | null {
  if (isInTauri() || typeof window === "undefined") return null;
  const raw = window.localStorage.getItem(BROWSER_STORED_PORT_KEY);
  const port = raw ? Number(raw) : NaN;
  return Number.isInteger(port) && port > 0 ? port : null;
}

/**
 * Browser-mode self-heal for a stale `showme.sidecarPort` entry. The key is
 * read from localStorage on every boot (a leftover from an earlier session or
 * a dead dev sidecar); nothing in the current tree writes it, so once a dead
 * port is stored the whole UI pins itself to it — health probes fail, every
 * pane renders DEMO/CRASHED, and a perfectly healthy sidecar on the dev
 * default port is never contacted.
 *
 * When the stored port fails its first health probe, probe the default port:
 * if that answers, drop the stale key and let the caller retry the default.
 * A stored port that IS alive is still honored, so pointing browser dev at a
 * non-default sidecar keeps working.
 */
async function dropStaleStoredPortIfDefaultAlive(): Promise<boolean> {
  if (isInTauri() || typeof window === "undefined") return false;
  const stored = browserStoredSidecarPort();
  if (stored == null || stored === DEFAULT_BROWSER_SIDECAR_PORT) return false;
  try {
    const res = await fetch(
      `http://127.0.0.1:${DEFAULT_BROWSER_SIDECAR_PORT}/api/health`,
    );
    if (!res.ok) return false;
  } catch {
    return false;
  }
  window.localStorage.removeItem(BROWSER_STORED_PORT_KEY);
  _port = null;
  return true;
}

// HNT-06: short-TTL memo of the last healthy probe result — hot poll loops
// (useLiveQuotesInternal fans out one fetchQuote per watchlist symbol) no
// longer double their request volume with a /api/health probe per call.
let sidecarReadyCache: { base: string; at: number } | null = null;
const SIDECAR_READY_TTL_MS = 7_500;

export async function waitForSidecarReady(timeoutMs = 12_000): Promise<string> {
  // HNT-06: serve the memoized healthy result while fresh. Any port change
  // invalidates the cached base immediately.
  if (
    sidecarReadyCache != null &&
    sidecarReadyCache.base === sidecarBaseUrl() &&
    Date.now() - sidecarReadyCache.at < SIDECAR_READY_TTL_MS
  ) {
    return sidecarReadyCache.base;
  }
  if (isInTauri() && !_port) {
    await bootstrapSidecarPort(Math.min(timeoutMs, 45_000));
  }
  if (isInTauri() && !_port) {
    useAppStore.getState().setSidecarStatus("booting");
    throw new Error("ShowMe native sidecar port has not been published yet");
  }
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  let stalePortChecked = false;
  do {
    const base = sidecarBaseUrl();
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) {
        useAppStore.getState().setSidecarStatus("healthy");
        sidecarReadyCache = { base, at: Date.now() };
        return base;
      }
      lastError = `${res.status} ${res.statusText}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      // Connection refused on a stored browser port: the entry is stale.
      // If the dev default answers instead, drop the entry and retry now.
      if (!stalePortChecked) {
        stalePortChecked = true;
        if (await dropStaleStoredPortIfDefaultAlive()) continue;
      }
    }
    await sleep(250);
  } while (Date.now() < deadline);
  useAppStore.getState().setSidecarStatus(_port ? "crashed" : "booting");
  throw new Error(`ShowMe sidecar unavailable at ${sidecarBaseUrl()}: ${lastError}`);
}

/** Test hook — drop the healthy-result memo between cases. */
export function __resetSidecarReadyCacheForTests(): void {
  sidecarReadyCache = null;
}

export async function sidecarFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const base = path === "/api/health" ? sidecarBaseUrl() : await waitForSidecarReady();
  const url = base + path;
  // Attach the per-process auth token to every protected request. Health
  // probes (/api/health, /api/x/health) are open by contract; everything
  // else needs X-ShowMe-Token to clear the backend's middleware. See ARCH-05.
  const headers = new Headers(init?.headers || {});
  const token = await loadSidecarAuthToken();
  if (token && !headers.has("X-ShowMe-Token")) {
    headers.set("X-ShowMe-Token", token);
  }
  // F1: apply the default deadline only when the caller did not supply a
  // signal — an explicit `init.signal` means the caller owns cancellation.
  const callerSignal = init?.signal;
  const timeout = callerSignal ? null : timeoutSignal(DEFAULT_SIDECAR_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers,
      signal: callerSignal ?? timeout?.signal,
    });
  } catch (err) {
    // Surface OUR deadline as a plain, catchable, clearly-labelled error so
    // poll loops (`useLiveQuotesInternal.refresh`) recover on the next tick.
    // Caller-initiated aborts (no timeout in that path) rethrow untouched so
    // the existing "swallow AbortError" store logic keeps working.
    if (timeout?.signal.aborted) {
      throw new Error(
        `${path}: request timed out after ${DEFAULT_SIDECAR_TIMEOUT_MS}ms`,
      );
    }
    throw err;
  } finally {
    timeout?.cancel();
  }
  if (!res.ok) {
    // CRITICAL FIX (audit S2): preserve FastAPI's `detail` field instead of
    // discarding the response body. Form panes (OrderTicket / BOT / STRA /
    // CONN / ALRT / TMPL) read `(err as SidecarError).detail` to render
    // human-readable 422 validation errors instead of the meaningless
    // "422 Unprocessable Entity". The body may be plain JSON `{detail: ...}`,
    // a list of validation errors, or a raw string — handle all three.
    let detail: unknown = "";
    let detailText = "";
    try {
      const text = await res.text();
      if (text) {
        try {
          const parsed = JSON.parse(text);
          detail =
            parsed && typeof parsed === "object" && "detail" in parsed
              ? (parsed as { detail: unknown }).detail
              : parsed;
          // Stringify structured details for the Error message text. Pydantic
          // typically returns `[{loc, msg, type}, ...]`; flatten to msg list.
          if (Array.isArray(detail)) {
            detailText = detail
              .map((item) => {
                if (item && typeof item === "object" && "msg" in item) {
                  return String((item as { msg: unknown }).msg ?? "");
                }
                return typeof item === "string" ? item : JSON.stringify(item);
              })
              .filter(Boolean)
              .join("; ");
          } else if (typeof detail === "string") {
            detailText = detail;
          } else if (detail != null) {
            detailText = JSON.stringify(detail);
          }
        } catch {
          // Non-JSON body — surface as-is.
          detail = text;
          detailText = text;
        }
      }
    } catch {
      // network read failed — fall through with empty detail
    }
    const message = `${path}: ${res.status} ${res.statusText}${detailText ? " — " + detailText : ""}`;
    const err = new Error(message) as Error & { status?: number; detail?: unknown; path?: string };
    err.status = res.status;
    err.detail = detail;
    err.path = path;
    throw err;
  }
  useAppStore.getState().setSidecarStatus("healthy");
  const payload = (await res.json()) as T;
  try {
    _stampFnContract(path, payload as unknown);
  } catch {
    /* contract recording must never break a sidecar call */
  }
  return payload;
}

/** Type-safe getter for the structured error metadata `sidecarFetch` attaches. */
export interface SidecarError extends Error {
  status?: number;
  detail?: unknown;
  path?: string;
}

export function isSidecarError(err: unknown): err is SidecarError {
  return (
    err instanceof Error &&
    ("status" in err || "detail" in err || "path" in err)
  );
}

export interface SidecarHealth {
  ok: boolean;
  engine?: { engine_root: string | null; engine_attached: boolean };
  /** Sidecar process memory in MB, or null with a reason when no real figure exists. */
  memory_mb?: number | null;
  memory_kind?: "working_set" | "rss" | "peak_rss" | null;
  memory_reason?: string | null;
}

export async function fetchHealth(): Promise<SidecarHealth> {
  return sidecarFetch<SidecarHealth>("/api/health");
}

export interface FunctionEntry {
  code: string;
  name: string;
  category: string;
  description: string;
  asset_classes?: string[];
  usage?: {
    purpose?: string;
    scope?: string;
    inputs?: string[];
    steps?: string[];
    example?: unknown;
    asset_classes?: string[];
  };
}

export async function fetchFunctionIndex(timeoutMs = 6_000): Promise<FunctionEntry[]> {
  const { signal, cancel } = timeoutSignal(timeoutMs);
  try {
    return await Promise.race([
      sidecarFetch<FunctionEntry[]>("/api/function-index", { signal }),
      rejectAfter(timeoutMs + 250, `/api/function-index timed out after ${timeoutMs}ms`),
    ]);
  } finally {
    cancel();
  }
}

export interface SidecarInfo {
  version: string;
  python: string;
  platform: string;
  engine?: { engine_root: string | null; engine_attached: boolean };
}

export async function fetchSidecarInfo(): Promise<SidecarInfo> {
  return sidecarFetch<SidecarInfo>("/api/sidecar/info");
}

export interface StreamChannelStats {
  symbol: string;
  subscribers: number;
  last_price: number | null;
  source: string | null;
  /** Backend channel status: live, stale, reconnecting, error or idle (optional on older payloads). */
  status?: string | null;
  /** Ticks fanned out to subscribers since the channel started (null/absent on older payloads). */
  publish_count?: number | null;
  /** Milliseconds since the last tick, measured by the backend clock. */
  last_tick_age_ms?: number | null;
  last_publish_at?: string | null;
  /** Last refresh of the channel state (tick, reconnect, error or drop note), ISO time from the backend clock. */
  last_refresh_at?: string | null;
  /** Milliseconds since that refresh, measured by the backend clock (absent on older payloads). */
  last_refresh_age_ms?: number | null;
  error_count?: number | null;
  dropped_tick_count?: number | null;
  reconnect_count?: number | null;
  last_error?: string | null;
  /** Milliseconds since the last backend error, measured by the backend clock (absent on older payloads). */
  last_error_age_ms?: number | null;
}

/** One websocket endpoint (e.g. /ws/quote): open connections, messages sent, last send and errors. */
export interface WebSocketTopicStats {
  topic: string;
  /** Open connections right now. */
  subscribers: number | null;
  publish_count: number | null;
  last_publish_at?: string | null;
  last_publish_age_ms?: number | null;
  /** Last connect, disconnect or error on this endpoint (the "last refresh" of the diagnostics table). */
  last_refresh_at?: string | null;
  last_refresh_age_ms?: number | null;
  error_count?: number | null;
  last_error?: string | null;
  last_error_age_ms?: number | null;
}

export interface StreamStats {
  channels: StreamChannelStats[];
  /** Websocket endpoints (absent on older backends). */
  websocket_topics?: WebSocketTopicStats[];
}

export async function fetchStreamStats(): Promise<StreamStats> {
  return sidecarFetch<StreamStats>("/api/stream/stats");
}

// 2026-05-25 rebuild: when sidecarFetch hits /api/fn/{code}, stamp the
// manifest contract envelope into the pane-contract-store. This lights
// up the PaneChrome strip for bespoke panes (WATCH/PORT/MIS/etc.) that
// fetch directly via sidecarFetch instead of runFunction.
function _stampFnContract(path: string, payload: unknown): void {
  const m = /^\/api\/fn\/([A-Za-z][A-Za-z0-9_]*)/.exec(path);
  if (!m) return;
  const code = m[1].toUpperCase();
  if (!payload || typeof payload !== "object") return;
  const r = payload as Record<string, unknown>;
  const data = (r.data ?? {}) as Record<string, unknown>;
  const metadata = (r.metadata ?? data.metadata ?? {}) as Record<string, unknown>;
  const _str = (v: unknown): string | undefined =>
    typeof v === "string" && v.length > 0 ? v : undefined;
  const _num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;
  const _list = (v: unknown): string[] =>
    !Array.isArray(v)
      ? []
      : v.filter((x): x is string => typeof x === "string" && x.length > 0);
  const sources = _list(r.sources ?? data.sources ?? metadata.sources);
  const warnings = _list(r.warnings ?? data.warnings ?? metadata.warnings);
  const nextActions = _list(data.next_actions ?? metadata.next_actions);
  const ds = r.data_state ?? data.data_state ?? metadata.data_state;
  const legacyMap: Record<string, string> = {
    live: "live_exchange",
    reference: "delayed_reference",
    model: "modeled",
    synthetic: "modeled",
  };
  const legacyMode =
    typeof ds === "string" && ds in legacyMap
      ? legacyMap[ds]
      : metadata.degraded === true
        ? "provider_unavailable"
        : undefined;
  const dataMode =
    _str(data.data_mode) ||
    _str(r.data_mode) ||
    _str(metadata.data_mode) ||
    legacyMode;
  // ASOF-2: the observation time only; fetched_at (server answer time) is never a stamp.
  const asOf = observationAsOf(r, data);
  const latency =
    _num(r.elapsed_ms) ?? _num(r.latency_ms) ?? _num(data.latency_ms);
  const symbolMatch = /[?&]symbol=([^&]+)/.exec(path);
  const symbol = symbolMatch ? decodeURIComponent(symbolMatch[1]) : undefined;
  recordPaneContract(code, symbol, {
    dataMode,
    asOf,
    sources: sources.length ? sources : undefined,
    warnings: warnings.length ? warnings : undefined,
    nextActions: nextActions.length ? nextActions : undefined,
    latencyMs: latency,
    receivedAt: Date.now(),
  });
}
