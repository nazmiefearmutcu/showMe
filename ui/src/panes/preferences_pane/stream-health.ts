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
}

/**
 * - reconnecting, error or unknown status          -> degraded
 * - backend already marked the channel stale        -> stale
 * - live with no tick age yet                       -> degraded (cannot prove freshness)
 * - live with a last error on record (e.g. drops)   -> degraded
 * - live and fresh with no recorded error           -> live
 */
export function streamTopicTier(input: StreamTopicHealthInput): PaneHealthTier {
  const status = input.status ?? "";
  if (status === "stale") return "stale";
  if (status !== "live") return "degraded";
  if (input.last_tick_age_ms == null) return "degraded";
  if (input.last_error) return "degraded";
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
