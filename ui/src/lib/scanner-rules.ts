/**
 * Rule scanner client: POST /api/scanner/rules and the saved-scan store.
 *
 * The backend evaluates the STRA rule model on real bars for each symbol of a
 * universe. Saved scan definitions live in this browser only; the backend does
 * not re-run them in the background, and the panel says so.
 */
import { sidecarFetch } from "./sidecar";
import { safeReadLocal, safeWriteLocal } from "./safe-storage";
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

/** A saved scan definition (browser-local). `matched` is the last run's symbols. */
export interface SavedScan {
  id: string;
  name: string;
  universe: string;
  symbols: string[];
  interval: string;
  indicators: IndicatorRef[];
  rules: Rule[];
  logic: "all" | "any";
  saved_at: string;
  matched: string[];
}

const SAVED_KEY = "showme.scan-rules.saved";
const SAVED_CAP = 30;

function isSavedScan(value: unknown): value is SavedScan {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    typeof v.name === "string" &&
    Array.isArray(v.indicators) &&
    Array.isArray(v.rules)
  );
}

export function loadSavedScans(): SavedScan[] {
  const raw = safeReadLocal<unknown>(SAVED_KEY, [], { label: "Saved scans" });
  return Array.isArray(raw) ? raw.filter(isSavedScan) : [];
}

export function saveScanDefinition(scan: Omit<SavedScan, "id" | "saved_at">): SavedScan {
  const row: SavedScan = {
    ...scan,
    id: `scan-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    saved_at: new Date().toISOString(),
  };
  const next = [row, ...loadSavedScans()].slice(0, SAVED_CAP);
  safeWriteLocal(SAVED_KEY, next, { label: "Saved scans" });
  return row;
}

export function deleteSavedScan(id: string): SavedScan[] {
  const next = loadSavedScans().filter((s) => s.id !== id);
  safeWriteLocal(SAVED_KEY, next, { label: "Saved scans" });
  return next;
}
