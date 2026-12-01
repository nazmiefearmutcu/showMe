import { sidecarFetch } from "./sidecar";
import { normalizeSymbolInput } from "./symbols";

/** One type-ahead / "did you mean" entry. */
export interface SymbolMatch {
  symbol: string;
  name?: string;
  exchange?: string;
  assetClass?: string;
}

/** What the backend makes of a typed symbol. */
export interface ResolvedSymbol {
  /** Canonical symbol to open ("" when the input was blank). */
  symbol: string;
  /**
   * `true`  — a listed company (by ticker, or by name: "apple" → AAPL);
   * `false` — a plain US-style ticker / company name with no listing;
   * `null`  — not checked: crypto, FX, futures, indices, venue-suffixed
   *           tickers, the directory unavailable, or the sidecar offline.
   */
  known: boolean | null;
  /** Company name when `known` is true. */
  name?: string;
  /** Closest listed companies when `known` is false. */
  suggestions: SymbolMatch[];
}

interface RawMatch {
  symbol?: unknown;
  name?: unknown;
  exchange?: unknown;
  asset_class?: unknown;
}

function toMatches(rows: unknown): SymbolMatch[] {
  if (!Array.isArray(rows)) return [];
  const out: SymbolMatch[] = [];
  const seen = new Set<string>();
  for (const raw of rows as RawMatch[]) {
    if (!raw || typeof raw.symbol !== "string") continue;
    const symbol = raw.symbol.trim().toUpperCase();
    if (!symbol || seen.has(symbol)) continue;
    seen.add(symbol);
    out.push({
      symbol,
      name: typeof raw.name === "string" && raw.name ? raw.name : undefined,
      exchange: typeof raw.exchange === "string" && raw.exchange ? raw.exchange : undefined,
      assetClass: typeof raw.asset_class === "string" ? raw.asset_class : undefined,
    });
  }
  return out;
}

/**
 * Resolve what the user typed. Never throws: with the sidecar offline the
 * local alias table answers and `known` stays `null` (nothing was checked).
 */
export async function resolveSymbolDetailed(symbol: string): Promise<ResolvedSymbol> {
  const fallback = normalizeSymbolInput(symbol);
  const raw = String(symbol ?? "").trim();
  if (!raw) return { symbol: fallback, known: null, suggestions: [] };
  try {
    // Routed through sidecarFetch so the auth header + port-discovery layer
    // both apply. See ARCH-05 P2.
    const qs = new URLSearchParams({ symbol: raw });
    const payload = await sidecarFetch<{
      symbol?: unknown;
      known?: unknown;
      name?: unknown;
      suggestions?: unknown;
    }>(`/api/symbol/resolve?${qs.toString()}`);
    const served = String(payload.symbol ?? "")
      .trim()
      .toUpperCase();
    /* The local alias table still has the last word (APPL → AAPL). When it
       changes the served symbol, the server's listing advice was about a
       different symbol and no longer applies. */
    const resolved = normalizeSymbolInput(served) || fallback;
    const aliased = resolved !== served;
    return {
      symbol: resolved,
      known: aliased ? null : typeof payload.known === "boolean" ? payload.known : null,
      name:
        !aliased && typeof payload.name === "string" && payload.name
          ? payload.name
          : undefined,
      suggestions: aliased ? [] : toMatches(payload.suggestions),
    };
  } catch {
    return { symbol: fallback, known: null, suggestions: [] };
  }
}

/** Canonical symbol only (callers that do not show the listing advice). */
export async function resolveSymbolInput(symbol: string): Promise<string> {
  return (await resolveSymbolDetailed(symbol)).symbol;
}

/**
 * Type-ahead: listed companies and known coins matching `query` by ticker
 * prefix or company-name word. Empty on a blank query or any failure — the
 * box then shows its local suggestions only.
 */
export async function searchSymbols(
  query: string,
  limit = 8,
  signal?: AbortSignal,
  assetClass?: string,
): Promise<SymbolMatch[]> {
  const q = String(query ?? "").trim();
  if (!q) return [];
  try {
    const params: Record<string, string> = { q, limit: String(limit) };
    if (assetClass) params.asset_class = assetClass;
    const qs = new URLSearchParams(params);
    const payload = await sidecarFetch<{ results?: unknown }>(
      `/api/symbol/search?${qs.toString()}`,
      signal ? { signal } : undefined,
    );
    return toMatches(payload.results);
  } catch {
    return [];
  }
}
