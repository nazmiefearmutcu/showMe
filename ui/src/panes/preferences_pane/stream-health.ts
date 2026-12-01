/**
 * Backend stream topic health for the Developer diagnostics table.
 *
 * Tiers are the PaneHealth tiers (live, degraded, stale) from the shared
 * pane-contract store, so a topic reads the same way a pane does. The tier is
 * derived only from what the backend reported; a missing field never counts
 * as healthy.
 */
import type { PaneHealthTier } from "@/lib/pane-contract-store";

export interface StreamTopicHealthInput {
  status?: string | null;
  last_tick_age_ms?: number | null;
  last_error?: string | null;
  last_error_age_ms?: number | null;
}

/**
 * An error (or a slow-consumer drop note) older than this no longer marks a live
 * topic as degraded. The error text stays visible in the table as history.
 */
export const STREAM_RECENT_ERROR_MS = 5 * 60 * 1000;

/**
 * - reconnecting, error or unknown status                -> degraded
 * - backend already marked the channel stale              -> stale
 * - live with no tick age yet                             -> degraded (cannot prove freshness)
 * - live with an error or drop note in the last 5 minutes -> degraded
 * - live and fresh, last error older or absent            -> live
 * An error whose age the backend did not report counts as recent (never healthy by default).
 */
export function streamTopicTier(input: StreamTopicHealthInput): PaneHealthTier {
  const status = input.status ?? "";
  if (status === "stale") return "stale";
  if (status !== "live") return "degraded";
  if (input.last_tick_age_ms == null) return "degraded";
  if (input.last_error) {
    const errorAge = input.last_error_age_ms;
    const recent = errorAge == null || errorAge <= STREAM_RECENT_ERROR_MS;
    if (recent) return "degraded";
  }
  return "live";
}

export const STREAM_TIER_LABEL: Record<PaneHealthTier, string> = {
  live: "LIVE",
  degraded: "DEGRADED",
  stale: "STALE",
};

export const STREAM_TIER_TONE: Record<PaneHealthTier, "positive" | "warn" | "negative"> = {
  live: "positive",
  degraded: "warn",
  stale: "negative",
};

/** "Nm ago"-style age from a backend millisecond age; null when the backend has no tick yet. */
export function streamAgeText(ageMs: number | null | undefined): string {
  if (ageMs == null || !Number.isFinite(ageMs)) return "never";
  const s = Math.floor(Math.max(0, ageMs) / 1000);
  if (s < 1) return "<1s ago";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ago`;
}

/** State of a websocket endpoint row: the PaneHealth tiers plus idle (no connections, no error). */
export type WebSocketTopicState = PaneHealthTier | "idle";

export interface WebSocketTopicHealthInput {
  subscribers?: number | null;
  error_count?: number | null;
  last_error_age_ms?: number | null;
}

/**
 * - subscribers unknown                                        -> degraded (cannot prove the endpoint is serving)
 * - a recent error (inside the 5 minute window, or age unknown) with nobody connected -> stale
 * - a recent error with connections open                       -> degraded
 * - connections open and no recent error                       -> live
 * - no connections and no recent error                         -> idle (an old error that has
 *   been quiet for the window no longer marks an unused endpoint as failed)
 */
export function webSocketTopicState(input: WebSocketTopicHealthInput): WebSocketTopicState {
  if (input.subscribers == null) return "degraded";
  const subs = input.subscribers;
  const errors = input.error_count ?? 0;
  const errorAge = input.last_error_age_ms;
  const recentError = errors > 0 && (errorAge == null || errorAge <= STREAM_RECENT_ERROR_MS);
  if (recentError) return subs > 0 ? "degraded" : "stale";
  return subs > 0 ? "live" : "idle";
}

export const WS_TOPIC_STATE_LABEL: Record<WebSocketTopicState, string> = {
  live: "LIVE",
  degraded: "DEGRADED",
  stale: "STALE",
  idle: "IDLE",
};

export const WS_TOPIC_STATE_TONE: Record<WebSocketTopicState, "positive" | "warn" | "negative" | "muted"> = {
  live: "positive",
  degraded: "warn",
  stale: "negative",
  idle: "muted",
};
