/**
 * Rule scanner client: POST /api/scanner/rules and the saved scan watches.
 *
 * The backend evaluates the STRA rule model on real bars for each symbol of a
 * universe. A saved scan is a watch stored by the backend: it re-runs on its own
 * interval while showMe runs, and it logs only symbols that newly match to the
 * ALRT history. Nothing about a watch is stored in the browser.
 */
import { sidecarFetch } from "./sidecar";
import type { IndicatorRef, Rule } from "./strategy-store";
export const SCAN_RULE_INTERVALS = ["1d", "1h"] as const;
export type ScanRuleInterval = (typeof SCAN_RULE_INTERVALS)[number];

export interface ScanRulesRequest {
  universe?: string;
  symbols?: string[];
  interval: string;
  indicators: IndicatorRef[];
  rules: Rule[];
  logic: "all" | "any";
}

export interface ScanRuleMatch {
  symbol: string;
  matched_rules: string[];
  values: Record<string, number | null>;
  as_of: string;
  source: string;
  interval: string;
  last_fetched_at: string;
}

export interface ScanRuleFailure {
  symbol: string;
  reason: string;
}

export interface ScanRulesResult {
  status: "ok" | "partial" | "empty" | "provider_unavailable";
  universe: string | null;
  interval: string;
  logic: "all" | "any";
  rules: string[];
  requested: number;
  scanned: number;
  matched: number;
  matches: ScanRuleMatch[];
  failures: ScanRuleFailure[];
  /** Symbols a named universe run did not reach inside its time budget. Not evaluated, never "no match". */
  unreached?: string[];
  sources: string[];
  as_of: string;
  source_note: string;
}

export async function runScanRules(
  req: ScanRulesRequest,
  signal?: AbortSignal,
): Promise<ScanRulesResult> {
  return sidecarFetch<ScanRulesResult>("/api/scanner/rules", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(req),
    signal,
  });
}

/** A saved scan watch, stored by the backend. `matched` is the symbols matched at its last good run. */
export interface ScanWatch {
  id: string;
  name: string;
  universe: string | null;
  symbols: string[];
  interval: string;
  indicators: IndicatorRef[];
  rules: Rule[];
  logic: "all" | "any";
  interval_minutes: number;
  enabled: boolean;
  created_at: string;
  last_run_at: string | null;
  next_run_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  last_status: string | null;
  last_as_of: string | null;
  last_failures: number;
  matched: string[];
  armed: boolean;
  /** Next position in the roster; a pass that ran out of time resumes here. */
  cursor?: number;
  /** Symbols attempted since the watch was saved, until the first full sweep completes. */
  covered?: string[];
  /** False until the first complete sweep of the roster; no match is logged before it. */
  baseline_done?: boolean;
  last_coverage?: { requested: number; reached: number; scanned: number; baseline_done: boolean } | null;
}

export interface ScanWatchList {
  rows: ScanWatch[];
  count: number;
  evaluator_running: boolean;
  evaluator_last_tick_at: string | null;
  limits: {
    min_interval_minutes: number;
    max_interval_minutes: number;
    max_watches: number;
    max_symbols: number;
    /** Largest named universe a watch or scan may take (the index rosters); optional for older servers. */
    max_universe_symbols?: number;
  };
}

/** Body of POST /api/scanner/watches: a universe or a symbol list, plus the rule set. */
export interface ScanWatchCreate {
  name: string;
  universe?: string;
  symbols?: string[];
  interval: string;
  indicators: IndicatorRef[];
  rules: Rule[];
  logic: "all" | "any";
  interval_minutes?: number;
}

export async function fetchScanWatches(signal?: AbortSignal): Promise<ScanWatchList> {
  return sidecarFetch<ScanWatchList>("/api/scanner/watches", { signal });
}

export async function createScanWatch(body: ScanWatchCreate): Promise<ScanWatch> {
  const out = await sidecarFetch<{ watch: ScanWatch }>("/api/scanner/watches", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return out.watch;
}

export async function setScanWatchEnabled(id: string, enabled: boolean): Promise<ScanWatch> {
  const out = await sidecarFetch<{ watch: ScanWatch }>(
    `/api/scanner/watches/${encodeURIComponent(id)}/enabled`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled }),
    },
  );
  return out.watch;
}

export async function deleteScanWatch(id: string): Promise<void> {
  await sidecarFetch<{ removed: string }>(`/api/scanner/watches/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}
