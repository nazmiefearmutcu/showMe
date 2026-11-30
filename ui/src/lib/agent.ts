import { sidecarFetch } from "./sidecar";

export interface AgentCandidateInput {
  symbol: string;
  asset_class?: string;
}

export interface AgentSignal {
  path: string;
  value: string | number;
  score: number;
}

/** Where one evidence row's data came from. Null means the function reported no mode. */
export type AgentDataMode = "live" | "cached" | "synthetic";

export interface AgentFunctionEvidence {
  code: string;
  category: string;
  status: "pass" | "fail";
  reason: string;
  score: number;
  confidence: number;
  signal_count: number;
  fallback: boolean;
  elapsed_ms: number;
  signals: AgentSignal[];
  /** Live or cached real output, the synthetic probe, or null when the function reported no mode. */
  data_mode?: AgentDataMode | null;
  /** Live: when the output was fetched. Cached: when it was first fetched. Null when unknown. */
  as_of?: string | null;
  from_cache?: boolean;
}

/**
 * Per-candidate evidence counts by data mode. `live` and `cached` are null
 * (not reported) unless every counted function reported its mode, so a null
 * never reads as zero. `synthetic` is the transparent fast-probe rows.
 */
export interface AgentEvidenceModes {
  live: number | null;
  cached: number | null;
  failed: number;
  synthetic: number;
  unreported: number;
  data_mode_reported: boolean;
  /** Oldest "as of" stamp among the cached rows, or null. */
  cached_as_of: string | null;
  /** Live run only: rows not started because the time budget ended. Not counted in any other figure. */
  skipped?: number;
}

export interface AgentCandidateResult {
  symbol: string;
  asset_class: string;
  score: number;
  pass: number;
  fail: number;
  fallback: number;
  signal_functions: number;
  function_count: number;
  top_evidence: AgentFunctionEvidence[];
  /** Absent only on responses from an older backend. */
  modes?: AgentEvidenceModes;
}

export interface AgentExcludedFunction {
  code: string;
  reason: string;
}

export interface BestSymbolAgentResult {
  best: AgentCandidateResult | null;
  ranked: AgentCandidateResult[];
  function_count: number;
  catalog_count?: number;
  excluded_functions?: AgentExcludedFunction[];
  candidate_count: number;
  started_at: string;
  completed_at: string;
  elapsed_ms: number;
  method: string;
  methodology?: string;
  /** Live run only: true when the time budget ended before every call started (partial result). */
  incomplete?: boolean;
  skipped_count?: number;
}

export interface RunBestSymbolAgentRequest {
  candidates: Array<string | AgentCandidateInput>;
  max_candidates?: number;
  per_function_timeout?: number;
  /**
   * Opt-in live mode. When false/omitted the backend ranks candidates with
   * its DETERMINISTIC `agent_fast_probe` payloads (transparent synthetic
   * scoring — no real per-symbol function execution). When true the backend
   * actually runs each function per symbol (slower). The backend echoes the
   * chosen mode back via `method` ("…v3_fast_probe" vs "…v1_live").
   */
  execute_functions?: boolean;
}

export function parseCandidateText(value: string): string[] {
  return value
    .split(/[\n,;]+/)
    .map((part) => part.trim().toUpperCase())
    .filter(Boolean);
}

export async function runBestSymbolAgent(
  request: RunBestSymbolAgentRequest,
  signal?: AbortSignal,
): Promise<BestSymbolAgentResult> {
  return sidecarFetch<BestSymbolAgentResult>("/api/agent/best-symbol", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
    signal,
  });
}
