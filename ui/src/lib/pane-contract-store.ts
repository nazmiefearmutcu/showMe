/**
 * Pane contract store — per-(code, symbol) latest contract envelope fields.
 *
 * `useFunction` writes the rebuild contract fields (data_mode, as_of,
 * sources, warnings, next_actions, latency_ms) here on every successful
 * fetch. PaneChrome subscribes and renders the visible contract strip
 * (mode pill + as-of + sources + warnings + next-actions chips) for
 * EVERY pane — not just ManifestPane — so the rebuild is visible on top
 * of every bespoke pane.
 *
 * This is the bridge that makes 30+ bespoke panes (GP/HP/DES/PORT/...)
 * surface the new mode-pill / sources / next-actions affordances without
 * each pane having to opt in explicitly.
 */
import { useMemo } from "react";
import { create } from "zustand";

import type { DataMode } from "@/manifest/types";
import { onWorkspaceReset, useWorkspace, type WorkspaceNode, childrenOf } from "./workspace";

export interface PaneContractSnapshot {
  /** Honest data mode label. */
  dataMode?: DataMode | string;
  /** ISO 8601 as-of timestamp. */
  asOf?: string;
  /** Provider source labels. */
  sources?: string[];
  /** Live-mode latency in ms. */
  latencyMs?: number;
  /** Warnings array (always present when manifest declares it). */
  warnings?: string[];
  /** Next-actions array (manifest contract). */
  nextActions?: string[];
  /** Last-updated wall-clock for cache invalidation in UI. */
  receivedAt: number;
}

function makeKey(code: string, symbol?: string): string {
  return symbol ? `${code.toUpperCase()}::${symbol.toUpperCase()}` : code.toUpperCase();
}

/**
 * UI-ROBUSTNESS F5 — every (code, symbol) pair ever fetched used to be
 * retained for the process lifetime, and `clear()` had zero production
 * callers. Symbol scanners walking hundreds of symbols grew `byKey`
 * monotonically. Cap it drop-oldest (by `receivedAt`) and subscribe the
 * store to `onWorkspaceReset` so a workspace teardown actually drops the
 * stale contract data (see workspace.ts HIGH #9 hook).
 */
const MAX_CONTRACT_ENTRIES = 200;

interface PaneContractState {
  byKey: Record<string, PaneContractSnapshot>;
  record: (code: string, symbol: string | undefined, snapshot: PaneContractSnapshot) => void;
  clear: (code?: string, symbol?: string) => void;
}

// F5 — workspace teardown (resetTo / preset load / self-heal) wipes the
// contract cache. The subscription is made on the first recorded contract
// (nothing to clear before that) rather than at import, so importing this
// module has no side effect. It lives for the process lifetime; the
// unsubscriber `onWorkspaceReset` returns is deliberately discarded.
let resetSubscribed = false;
function ensureResetSubscription(): void {
  if (resetSubscribed) return;
  resetSubscribed = true;
  onWorkspaceReset(() => {
    usePaneContractStore.getState().clear();
  });
}

export const usePaneContractStore = create<PaneContractState>((set) => ({
  byKey: {},
  record(code, symbol, snapshot) {
    ensureResetSubscription();
    const key = makeKey(code, symbol);
    set((prev) => {
      const next: Record<string, PaneContractSnapshot> = { ...prev.byKey, [key]: snapshot };
      const keys = Object.keys(next);
      if (keys.length <= MAX_CONTRACT_ENTRIES) return { byKey: next };
      // Drop-oldest by receivedAt (missing stamp sorts first = dropped first).
      keys.sort(
        (a, b) => (next[a]?.receivedAt ?? 0) - (next[b]?.receivedAt ?? 0),
      );
      const excess = keys.length - MAX_CONTRACT_ENTRIES;
      for (let i = 0; i < excess; i += 1) {
        delete next[keys[i]];
      }
      return { byKey: next };
    });
  },
  clear(code, symbol) {
    set((prev) => {
      if (!code) return { byKey: {} };
      const key = makeKey(code, symbol);
      const next = { ...prev.byKey };
      delete next[key];
      return { byKey: next };
    });
  },
}));

/** React hook reading the contract snapshot for a specific (code, symbol) leaf. */
export function usePaneContract(code: string, symbol?: string): PaneContractSnapshot | undefined {
  const key = makeKey(code, symbol);
  return usePaneContractStore((s) => s.byKey[key]);
}

/** Pure helper for non-React callers (tests, useFunction). */
export function recordPaneContract(
  code: string,
  symbol: string | undefined,
  snapshot: PaneContractSnapshot,
): void {
  usePaneContractStore.getState().record(code, symbol, snapshot);
}

/* ──────────────────────────────────────────────────────────────────────────
 * Desk-health rollup (campaign 2026-09-11, Lane L4)
 *
 * Per-pane provenance (dataMode / asOf / sources / warnings / latencyMs) was
 * tooltip-only. These pure selectors classify every recorded contract into
 * exactly one health tier and aggregate the desk-level counts the Statusbar
 * and PaneHealth chip render.
 *
 * Tier semantics (frozen, shared with PaneHealth):
 *   - degraded : no parseable observation date, OR a bare calendar date (unknown
 *                cadence, never judged against the intraday window), OR warnings,
 *                OR the declared mode is not a live tier (synthetic/reference/
 *                modeled/cached/unavailable/unknown — an undeclared mode can
 *                never claim "live")
 *   - stale    : timed observation older than PANE_STALE_AFTER_MS (outranks
 *                warnings and a live mode)
 *   - live     : live_official / live_exchange, timed and fresh, no warnings
 *
 * The stamp is the payload's own observation time only. The client `receivedAt`
 * is never a data time: it orders the cache and feeds lastUpdatedAt, but it does
 * not make a contract look fresh or stale.
 * ────────────────────────────────────────────────────────────────────────── */

/** Canonical shape alias for component props (frozen cross-lane interface). */
export type PaneContract = PaneContractSnapshot;

export type PaneHealthTier = "live" | "degraded" | "stale";

export interface DeskHealth {
  live: number;
  degraded: number;
  stale: number;
  /** Max latencyMs across recorded contracts; null when none declared. */
  worstLatencyMs: number | null;
  /** Max receivedAt across recorded contracts; null when none recorded. */
  lastUpdatedAt: number | null;
}

/**
 * How old a contract may be before the desk calls it stale. Five minutes is
 * ~2.5-10x the slowest pane poll (90-120 s) — long enough that a healthy
 * slow pane never trips it, short enough that a dead feed is named as stale
 * within the same sitting.
 */
export const PANE_STALE_AFTER_MS = 5 * 60_000;

const LIVE_DATA_MODES: ReadonlySet<string> = new Set<string>([
  "live_official",
  "live_exchange",
]);

/**
 * The observation time a response declares, for the desk freshness stamp (ASOF-2).
 *
 * Order: the function's own `data.as_of`, the top-level `as_of`, then the backend envelope
 * `asOf` (the observation date, null when the payload declares none). `fetched_at` is the
 * server's answer time, never an observation time, so it is not read here; with nothing
 * declared the stamp is left empty and the desk judges the contract by receipt time.
 */
export function observationAsOf(
  r: Record<string, unknown>,
  data: Record<string, unknown>,
): string | undefined {
  for (const value of [data.as_of, r.as_of, r.asOf]) {
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

const DATE_ONLY_ASOF = /^\d{4}-\d{2}-\d{2}$/;

/**
 * True when the declared observation is a bare calendar date (a daily or monthly print).
 * Its cadence is unknown, so it is never judged against the intraday staleness window.
 */
export function paneAsOfIsDateOnly(snap: PaneContractSnapshot): boolean {
  return typeof snap.asOf === "string" && DATE_ONLY_ASOF.test(snap.asOf.trim());
}

/**
 * The observation time a contract declares (ASOF-2 follow-up), or null when it declares
 * none parseable. Receipt time is never a stamp: an undated payload has no data age.
 */
export function paneStampedAt(snap: PaneContractSnapshot): number | null {
  if (typeof snap.asOf !== "string") return null;
  const parsed = Date.parse(snap.asOf);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Clamped age of a contract's observation in ms (never negative); null when undated. */
export function paneAgeMs(snap: PaneContractSnapshot, now: number): number | null {
  const stamped = paneStampedAt(snap);
  return stamped == null ? null : Math.max(0, now - stamped);
}

/** Classify a single contract into exactly one tier. */
export function paneHealthTier(snap: PaneContractSnapshot, now: number): PaneHealthTier {
  // Undated, or a bare date with unknown cadence: the desk cannot verify freshness, so it
  // is never live and never judged stale by a window that does not fit it.
  if (paneStampedAt(snap) == null || paneAsOfIsDateOnly(snap)) return "degraded";
  if ((paneAgeMs(snap, now) ?? 0) > PANE_STALE_AFTER_MS) return "stale";
  if ((snap.warnings?.length ?? 0) > 0) return "degraded";
  const mode = typeof snap.dataMode === "string" ? snap.dataMode : "";
  return LIVE_DATA_MODES.has(mode) ? "live" : "degraded";
}

/** Aggregate a byKey map into desk-level health counts. Pure + testable. */
export function computeDeskHealth(
  byKey: Record<string, PaneContractSnapshot>,
  now: number,
): DeskHealth {
  let live = 0;
  let degraded = 0;
  let stale = 0;
  let worstLatencyMs: number | null = null;
  let lastUpdatedAt: number | null = null;
  for (const key of Object.keys(byKey)) {
    const snap = byKey[key];
    if (!snap) continue;
    const tier = paneHealthTier(snap, now);
    if (tier === "live") live += 1;
    else if (tier === "degraded") degraded += 1;
    else stale += 1;
    if (
      typeof snap.latencyMs === "number" &&
      Number.isFinite(snap.latencyMs) &&
      (worstLatencyMs == null || snap.latencyMs > worstLatencyMs)
    ) {
      worstLatencyMs = snap.latencyMs;
    }
    if (lastUpdatedAt == null || snap.receivedAt > lastUpdatedAt) {
      lastUpdatedAt = snap.receivedAt;
    }
  }
  return { live, degraded, stale, worstLatencyMs, lastUpdatedAt };
}

/**
 * Contract cache keys for every leaf currently in the workspace tree.
 * Desk health counts only ON-SCREEN panes (R1-F3): record() keeps a cache
 * of every (code, symbol) ever fetched, so aggregating the raw cache let a
 * retargeted or closed leaf inflate STALE/DEGRADED until the 200-entry cap.
 */
export function leafContractKeys(tree: WorkspaceNode): string[] {
  const out: string[] = [];
  const walk = (node: WorkspaceNode): void => {
    if (node.kind === "leaf") {
      out.push(makeKey(node.code, node.symbol));
      return;
    }
    for (const child of childrenOf(node)) walk(child);
  };
  walk(tree);
  return out;
}

/**
 * Desk-level health over the contracts bound to the CURRENT workspace
 * leaves. Recomputed on each render of the consuming component (counters
 * are O(entries ≤ 200)); a consumer that renders on a clock (Statusbar,
 * 1 Hz) therefore keeps the staleness classification moving without extra
 * timers in the store.
 */
export function useDeskHealth(): DeskHealth {
  const byKey = usePaneContractStore((s) => s.byKey);
  const tree = useWorkspace((s) => s.tree);
  const liveKeys = useMemo(() => new Set(leafContractKeys(tree)), [tree]);
  const scoped = useMemo(() => {
    let changed = false;
    const out: Record<string, PaneContractSnapshot> = {};
    for (const key of Object.keys(byKey)) {
      if (liveKeys.has(key)) {
        out[key] = byKey[key];
      } else {
        changed = true;
      }
    }
    return changed ? out : byKey;
  }, [byKey, liveKeys]);
  return computeDeskHealth(scoped, Date.now());
}

/** Compact latency readout: "84ms" under a second, "1.2s" above. */
export function formatLatencyMs(ms: number): string {
  const clamped = Math.max(0, ms);
  if (clamped < 1000) return `${Math.round(clamped)}ms`;
  return `${(clamped / 1000).toFixed(1)}s`;
}
