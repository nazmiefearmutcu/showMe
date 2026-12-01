/**
 * Pure model for the news row symbol-action menu. The menu lists, per ticker on a
 * story: pane hand-offs (equity research, chart, backtest), a watchlist add with a
 * duplicate check, a feed filter and a copy. Items that cannot run carry a reason
 * instead of silently doing nothing.
 */

export const TICKER_TARGET_PANES = {
  equity: "DES",
  chart: "GP",
  backtest: "BBGT",
} as const;

/** At most this many tickers get their own action group; the rest are summarised. */
export const MAX_TICKER_GROUPS = 3;

export type TickerActionId = "equity" | "chart" | "backtest" | "watch" | "filter" | "copy";

export interface TickerAction {
  id: TickerActionId;
  label: string;
  disabled: boolean;
  /** Shown as the title and announced when the action is disabled. */
  reason?: string;
}

export interface TickerActionContext {
  watched: boolean;
  /** False when the host list cannot filter the feed (no handler). */
  canFilter: boolean;
  clipboardAvailable: boolean;
}

/** Tickers on a story, trimmed, upper-cased, de-duplicated, in source order. */
export function cleanTickers(symbols: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of symbols) {
    const sym = (raw ?? "").trim().toUpperCase();
    if (!sym || seen.has(sym)) continue;
    seen.add(sym);
    out.push(sym);
  }
  return out;
}

export function tickerActionsFor(symbol: string, ctx: TickerActionContext): TickerAction[] {
  return [
    { id: "equity", label: `Equity research for ${symbol}`, disabled: false },
    { id: "chart", label: `Open chart for ${symbol}`, disabled: false },
    { id: "backtest", label: `Run backtest on ${symbol}`, disabled: false },
    ctx.watched
      ? {
          id: "watch",
          label: `Add ${symbol} to watchlist`,
          disabled: true,
          reason: `${symbol} is already on the watchlist`,
        }
      : { id: "watch", label: `Add ${symbol} to watchlist`, disabled: false },
    ctx.canFilter
      ? { id: "filter", label: `Filter feed by ${symbol}`, disabled: false }
      : {
          id: "filter",
          label: `Filter feed by ${symbol}`,
          disabled: true,
          reason: "This feed cannot be filtered here",
        },
    ctx.clipboardAvailable
      ? { id: "copy", label: `Copy ticker ${symbol}`, disabled: false }
      : {
          id: "copy",
          label: `Copy ticker ${symbol}`,
          disabled: true,
          reason: "Clipboard is not available",
        },
  ];
}

export type WatchResult = "added" | "duplicate" | "failed";

/** Message shown after a watchlist add; duplicates are reported, never re-added. */
export function watchOutcomeMessage(symbol: string, result: WatchResult): string {
  if (result === "added") return `Added ${symbol} to the watchlist`;
  if (result === "duplicate") return `${symbol} is already on the watchlist`;
  return `Could not add ${symbol} to the watchlist`;
}
