/**
 * One-shot handoff of a symbol list into the backtest pane (BTFW).
 *
 * A screener result set, a watchlist or a single row stages its symbols here,
 * then navigates to BTFW. BTFW consumes the staged list once on mount and
 * seeds its symbol universe from it. Staging replaces any earlier unconsumed
 * list. Same one-shot pattern as lib/xinject.ts, which carries XSEN → INSTANT.
 */
import { create } from "zustand";
import { navigate } from "@/lib/router";

/** Upper bound on a single handoff; a longer list is truncated, not rejected. */
export const MAX_BACKTEST_HANDOFF_SYMBOLS = 50;

export interface BacktestHandoff {
  symbols: string[];
  /** Where the list came from, e.g. "watchlist" or "screener". Informational. */
  source: string;
  ts: number;
  /** Unique symbols that did not fit under MAX_BACKTEST_HANDOFF_SYMBOLS. Shown to the user, never silent. */
  dropped: number;
}

interface BacktestHandoffState {
  pending: BacktestHandoff | null;
  stage(symbols: readonly string[], source: string): void;
  consume(): BacktestHandoff | null;
}

/** Trim, upper-case, drop blanks and duplicates (first occurrence wins). No cap. */
function uniqueHandoffSymbols(symbols: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of symbols) {
    const sym = String(raw ?? "")
      .trim()
      .toUpperCase();
    if (sym && !out.includes(sym)) out.push(sym);
  }
  return out;
}

/** Trim, upper-case, drop blanks and duplicates (first occurrence wins), cap the length. */
export function cleanHandoffSymbols(symbols: readonly string[]): string[] {
  return uniqueHandoffSymbols(symbols).slice(0, MAX_BACKTEST_HANDOFF_SYMBOLS);
}

export const useBacktestHandoffStore = create<BacktestHandoffState>((set, get) => ({
  pending: null,
  stage(symbols, source) {
    const all = uniqueHandoffSymbols(symbols);
    if (all.length === 0) return;
    const clean = all.slice(0, MAX_BACKTEST_HANDOFF_SYMBOLS);
    set({
      pending: { symbols: clean, source, ts: Date.now(), dropped: all.length - clean.length },
    });
  },
  consume() {
    const pending = get().pending;
    if (pending) set({ pending: null });
    return pending;
  },
}));

/**
 * Stages a symbol list and opens BTFW on the first symbol. The route keeps its
 * single-symbol shape; the full universe travels in the staged handoff.
 */
export function openBacktestWith(symbols: readonly string[], source: string): boolean {
  const clean = cleanHandoffSymbols(symbols);
  if (clean.length === 0) return false;
  useBacktestHandoffStore.getState().stage(clean, source);
  navigate(`/symbol/${clean[0]}/BTFW`);
  return true;
}
