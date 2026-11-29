/**
 * Client for the AI extras routes (guard and prompt optimiser).
 *
 * Both calls are offline-safe: the guard never reaches a model; the optimiser
 * reaches a model only in "deep" mode and reports honestly when it could not.
 */
import { sidecarFetch } from "./sidecar";

export type GuardKind = "attachment" | "query" | "tool_output";

export interface GuardReport {
  kind: GuardKind;
  text: string;
  flags: string[];
  removed: number;
  truncated: boolean;
  original_chars: number;
  returned_chars: number;
  advice_request: boolean;
  compliance_message: string | null;
}

export interface OptimizeChecklistItem {
  id: string;
  label: string;
  ok: boolean;
  hint: string;
}

export interface OptimizeResponse {
  method: "deterministic" | "llm";
  optimized: string | null;
  checklist: OptimizeChecklistItem[];
  reason: string | null;
  cost_usd: number;
}

/** Scan untrusted text (attachment, query or tool output) through the backend guard. */
export function guardText(
  text: string,
  kind: GuardKind,
  signal?: AbortSignal,
): Promise<GuardReport> {
  return sidecarFetch<GuardReport>("/api/ai/guard", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, kind }),
    signal,
  });
}

/** Checklist (lite) or checklist plus LLM rewrite (deep). Never sends the query. */
export function optimizePrompt(
  draft: string,
  mode: "lite" | "deep",
  signal?: AbortSignal,
): Promise<OptimizeResponse> {
  return sidecarFetch<OptimizeResponse>("/api/ai/optimize-prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ draft, mode }),
    signal,
  });
}
