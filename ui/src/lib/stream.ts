/**
 * Round 29 — Real-time WebSocket quote subscription helper.
 *
 * Connects to `ws://127.0.0.1:<port>/ws/quote/<symbol>` and forwards
 * normalized ticks to a callback. Auto-reconnects on transient errors
 * with exponential backoff (capped at 5 s) and emits status changes
 * so callers can render a "live / reconnecting / offline" pill.
 *
 * QA-2026-05-23: when ticks have flowed at least once (`everLive`) and the
 * socket subsequently disconnects, surface a single throttled toast so the
 * user knows live data is paused. Throttled at 30 s per process to avoid
 * spam during noisy reconnect storms.
 */
import { loadSidecarAuthToken, sidecarWsUrl } from "./sidecar";
import { toast } from "./toast";

export interface Tick {
  symbol: string;
  price: number;
  change_pct: number | null;
  volume?: number | null;
  bid?: number | null;
  ask?: number | null;
  ts: number;
  source: string;
}

export type StreamStatus = "connecting" | "live" | "offline" | "error";

export interface StreamHandle {
  close: () => void;
  /**
   * UI-ROBUSTNESS F3: force-close the live socket WITHOUT ending the
   * subscription — the normal `onclose → scheduleReconnect` machinery then
   * re-opens it. Used by the stale-transport escalation for half-open TCP
   * connections where the browser never fires `onclose` on its own.
   * Optional so test doubles can ignore it.
   */
  reconnect?: () => void;
  /**
   * HNT-04: tighten the stale-tick threshold on a live wrapper (only
   * lowers, never widens). The quote multiplexer calls this when a later
   * subscriber asks for a shorter staleTickMs than the upstream was opened
   * with, so every listener gets the behaviour it asked for. Optional so
   * test doubles can ignore it.
   */
  setStaleMs?: (ms: number) => void;
}

export interface StreamOpts {
  onTick: (tick: Tick) => void;
  onStatus?: (status: StreamStatus, info?: string) => void;
  signal?: AbortSignal;
}

const MAX_BACKOFF_MS = 5_000;
const DISCONNECT_TOAST_THROTTLE_MS = 30_000;

let lastDisconnectToastAt = 0;

/** Test seam — clear the cross-process throttle so each test starts fresh. */
export function __resetStreamDisconnectToastForTests(): void {
  lastDisconnectToastAt = 0;
}

function maybeEmitDisconnectToast(): void {
  const now = Date.now();
  if (now - lastDisconnectToastAt < DISCONNECT_TOAST_THROTTLE_MS) return;
  lastDisconnectToastAt = now;
  toast.warn(
    "Live data disconnected — retrying",
    "The quote stream dropped. We're attempting to reconnect.",
  );
}

export function subscribeQuote(symbol: string, opts: StreamOpts): StreamHandle {
  const target = symbol.trim().toUpperCase();
  if (!target) {
    opts.onStatus?.("error", "empty symbol");
    return { close: () => undefined };
  }

  let closed = false;
  let attempt = 0;
  let socket: WebSocket | null = null;
  let connecting = false;
  const signal = opts.signal;
  // PERF-03 P1: track the reconnect timer so close() can cancel it instead
  // of letting orphaned timers fire and pin React closures.
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let everLive = false; // QA-2026-05-23: only toast after a successful connect.
  // HIGH FIX (audit S8): when the tab is hidden, the OS occasionally throttles
  // WebSocket I/O which led to a reconnect storm — every 250ms..5s the browser
  // would spawn a new socket because the old one's onclose fired on the next
  // foreground frame. We defer reconnect attempts until visibility returns,
  // and force the in-flight socket closed so we don't multi-stack.
  let visibilityListener: (() => void) | null = null;

  const isHidden = () =>
    typeof document !== "undefined" && document.visibilityState === "hidden";

  const stop = () => {
    closed = true;
    signal?.removeEventListener("abort", stop);
    if (reconnectTimer != null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (visibilityListener && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", visibilityListener);
      visibilityListener = null;
    }
    const dead = socket;
    socket = null;
    try {
      dead?.close();
    } catch {
      // Cleanup is terminal even if the transport is already unusable.
    }
  };

  const scheduleReconnect = () => {
    if (closed || signal?.aborted || reconnectTimer != null || visibilityListener) return;
    const wait = Math.min(MAX_BACKOFF_MS, 250 * 2 ** attempt);
    attempt += 1;
    if (isHidden()) {
      // Wait until the tab returns to the foreground — register a one-shot
      // visibilitychange listener that fires connect() once on resume.
      if (visibilityListener) return; // already armed
      opts.onStatus?.("offline", "paused (tab hidden)");
      visibilityListener = () => {
        if (closed) return;
        if (!isHidden()) {
          if (visibilityListener && typeof document !== "undefined") {
            document.removeEventListener("visibilitychange", visibilityListener);
            visibilityListener = null;
          }
          // Reset backoff a touch so the resume attempt fires fast.
          attempt = Math.max(0, attempt - 1);
          void connect();
        }
      };
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", visibilityListener);
      }
      return;
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, wait);
  };

  const disconnected = (dead: WebSocket) => {
    if (socket !== dead) return;
    socket = null;
    if (closed) return;
    opts.onStatus?.("offline");
    // Only toast after a successful connection, not a failed cold boot.
    if (everLive) maybeEmitDisconnectToast();
    scheduleReconnect();
  };

  const connect = async () => {
    if (closed || signal?.aborted || connecting || socket) return;
    if (isHidden()) {
      // Don't even open a new socket while hidden — schedule via the
      // visibility listener instead.
      scheduleReconnect();
      return;
    }
    connecting = true;
    opts.onStatus?.("connecting", `attempt ${attempt + 1}`);
    try {
      const token = await loadSidecarAuthToken();
      // The synchronous handle can be closed while the native auth invoke is
      // pending. Never create an orphan socket after cancellation or hiding.
      if (closed || signal?.aborted) return;
      if (isHidden()) {
        scheduleReconnect();
        return;
      }
      const url = `${sidecarWsUrl()}/ws/quote/${encodeURIComponent(target)}`;
      const next = new WebSocket(url, token ? [`showme.token.${token}`] : undefined);
      socket = next;
      next.onopen = () => {
        if (closed || socket !== next) return;
        attempt = 0;
        everLive = true;
        opts.onStatus?.("live");
      };
      next.onmessage = (ev) => {
        if (closed || socket !== next) return;
        // UI-ROBUSTNESS F2: `ev.data` is untrusted. Parse and shape-check in
        // two separate steps so (a) unparsable JSON and (b) non-object frames
        // (`5`, `"x"`, `null`, `[..]`) become a deliberate protocol-error
        // status instead of a TypeError from `"error" in tick` that the old
        // code caught as a generic transport error.
        let parsed: unknown;
        try {
          parsed = JSON.parse(ev.data) as unknown;
        } catch (err) {
          opts.onStatus?.("error", `protocol error: unparsable frame (${String(err)})`);
          return;
        }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          opts.onStatus?.(
            "error",
            `protocol error: expected object frame, got ${
              parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed
            }`,
          );
          return;
        }
        const frame = parsed as Record<string, unknown>;
        if ("error" in frame) {
          opts.onStatus?.(
            "error",
            typeof frame.error === "string" ? frame.error : JSON.stringify(frame.error),
          );
          return;
        }
        opts.onTick(parsed as Tick);
      };
      next.onerror = () => {
        if (closed || socket !== next) return;
        opts.onStatus?.("error", "socket error");
      };
      next.onclose = () => disconnected(next);
    } catch {
      if (closed || signal?.aborted) return;
      // Auth loading and WebSocket construction can fail before onclose is
      // installed. Use the same retry path without exposing token details.
      opts.onStatus?.("error", "could not connect quote stream");
      scheduleReconnect();
    } finally {
      connecting = false;
    }
  };

  // Bundle D / LEAK-01. Track the abort listener so the cleanup returned to
  // the caller can detach it. Without `removeEventListener` we held a strong
  // reference to `stop` (and its closure over `socket`, `reconnectTimer`,
  // `opts.onTick`/`opts.onStatus`) for the entire lifetime of the AbortSignal
  // — i.e. the whole page on persistent signals.
  signal?.addEventListener("abort", stop);
  if (signal?.aborted) stop();
  else void connect();

  const close = stop;

  // F3: drop only the live socket — `closed` stays false, so the socket's
  // onclose handler (which our explicit close() triggers) runs the normal
  // offline-toast + scheduleReconnect path and a fresh socket is opened.
  const reconnectNow = () => {
    if (closed) return;
    if (!socket) return;
    const dead = socket;
    try {
      dead.close();
    } catch {
      // A wedged transport must not block the replacement connection.
    }
    // Some browsers delay onclose during a half-open TCP shutdown. Retire the
    // old socket now; a later callback cannot affect the replacement.
    disconnected(dead);
  };

  return { close, reconnect: reconnectNow };
}
