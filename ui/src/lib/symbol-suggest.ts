/**
 * Symbol-box suggestions — what the SymbolBar offers while the user types.
 *
 * The bar used to offer the same fixed list of two dozen entries whatever
 * was typed, so "me" suggested nothing useful and the only way to a ticker
 * was to know it exactly. This composes lists the app already has — recent
 * symbols, the quick list and the static S&P 500 catalog (see
 * `palette-symbols.ts`; no network, no new service) — and filters them by
 * the draft: exact match first, then prefix matches (shortest first), then
 * symbols that merely contain the text. A known coin name ("bitcoin") is
 * offered as its pair.
 */
import { listStaticPaletteSymbols } from "./palette-symbols";
import { normalizeSymbolInput, resolveCryptoSymbolAlias } from "./symbols";

/** Offered while the box is empty or still shows the pane's own symbol. */
export const DEFAULT_SYMBOL_OPTIONS = [
  "AAPL",
  "MSFT",
  "NVDA",
  "TSLA",
  "SPY",
  "QQQ",
  "BTCUSDT",
  "ETHUSDT",
  "SOLUSDT",
  "EURUSD",
  "GBPUSD=X",
  "GC=F",
  "CL=F",
  "US10Y",
];

export const SYMBOL_SUGGESTION_LIMIT = 12;

function unique(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const value = normalizeSymbolInput(raw);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

export function symbolSuggestions(
  draft: string,
  current: string | undefined,
  recents: string[],
  universe: string[] = listStaticPaletteSymbols(),
): string[] {
  const active = normalizeSymbolInput(current);
  const query = String(draft ?? "")
    .trim()
    .toUpperCase();
  if (!query || query === active) {
    return unique([active, ...recents, ...DEFAULT_SYMBOL_OPTIONS]).slice(0, 24);
  }
  const pool = unique([...recents, ...universe]);
  const exact: string[] = [];
  const prefix: string[] = [];
  const inside: string[] = [];
  for (const sym of pool) {
    if (sym === query) exact.push(sym);
    else if (sym.startsWith(query)) prefix.push(sym);
    else if (query.length >= 2 && sym.includes(query)) inside.push(sym);
  }
  /* Stable sort: shorter tickers first, catalog order within a length. */
  prefix.sort((a, b) => a.length - b.length);
  const coin = resolveCryptoSymbolAlias(draft);
  return unique([...exact, ...(coin ? [coin] : []), ...prefix, ...inside]).slice(
    0,
    SYMBOL_SUGGESTION_LIMIT,
  );
}
