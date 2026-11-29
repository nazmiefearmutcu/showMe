/**
 * Pure action logic behind the story quick-actions menu (ticker chips, row kebab, right click).
 *
 * Every side effect is injected, so the menu component and the tests share one code path.
 * The watchlist add checks membership first (the watchlist store ignores duplicates silently)
 * and reports what actually happened, never a success it did not verify.
 */
import type { WatchlistRow } from "@/lib/watchlist";

export type WatchAddOutcome =
  | { status: "added"; symbol: string }
  | { status: "already"; symbol: string }
  | { status: "not_added"; symbol: string; reason: string }
  | { status: "error"; symbol: string; reason: string };

export interface WatchAddDeps {
  /** May be async: the store must be hydrated before membership is known. */
  isWatched: (symbol: string) => boolean | Promise<boolean>;
  addSymbol: (symbol: string) => Promise<WatchlistRow[]>;
}

/** Add one symbol to the active watchlist with a duplicate check and an honest result. */
export async function addToWatchlistChecked(
  symbol: string,
  deps: WatchAddDeps,
): Promise<WatchAddOutcome> {
  const sym = symbol.trim().toUpperCase();
  if (!sym) return { status: "not_added", symbol: sym, reason: "No ticker to add." };
  try {
    if (await deps.isWatched(sym)) return { status: "already", symbol: sym };
  } catch (err) {
    return {
      status: "error",
      symbol: sym,
      reason: err instanceof Error ? err.message : "The watchlist could not be read.",
    };
  }
  try {
    const rows = await deps.addSymbol(sym);
    if (rows.some((r) => r.symbol === sym)) return { status: "added", symbol: sym };
    return {
      status: "not_added",
      symbol: sym,
      reason: "The watchlist did not accept this symbol (it may be full or invalid).",
    };
  } catch (err) {
    return {
      status: "error",
      symbol: sym,
      reason: err instanceof Error ? err.message : "The watchlist could not be updated.",
    };
  }
}

export function watchAddMessage(outcome: WatchAddOutcome): {
  tone: "success" | "info" | "error";
  text: string;
} {
  switch (outcome.status) {
    case "added":
      return { tone: "success", text: `${outcome.symbol} added to the watchlist.` };
    case "already":
      return { tone: "info", text: `${outcome.symbol} is already on the watchlist.` };
    case "not_added":
      return { tone: "error", text: outcome.reason };
    case "error":
      return { tone: "error", text: `Watchlist update failed: ${outcome.reason}` };
  }
}

export interface StoryActionDeps {
  openPane: (code: string, symbol: string) => void;
  addToWatchlist: (symbol: string) => Promise<WatchAddOutcome>;
  copyText: (text: string) => void;
  openSource: (url: string) => void;
  notify: (tone: "success" | "info" | "error", text: string) => void;
}

export type StoryActionId =
  "des" | "gp" | "watch" | "alert" | "copy-headline" | "open-source";

export interface StoryActionItem {
  id: StoryActionId;
  label: string;
  /** Present when the action cannot run; shown as the item's reason. */
  disabledReason?: string;
  run: () => Promise<void> | void;
}

export interface StoryActionContext {
  headline: string;
  sourceUrl: string | null;
  /** The ticker the ticker actions apply to; null when the story names no ticker. */
  symbol: string | null;
}

/** Build the ordered action list. Disabled items carry the reason instead of vanishing. */
export function buildStoryActions(
  ctx: StoryActionContext,
  deps: StoryActionDeps,
): StoryActionItem[] {
  const sym = ctx.symbol;
  const noTicker = "This story names no ticker.";
  const tickerItem = (
    id: StoryActionId,
    label: string,
    run: (symbol: string) => Promise<void> | void,
  ): StoryActionItem => ({
    id,
    label: sym ? `${label} ${sym}` : label,
    disabledReason: sym ? undefined : noTicker,
    run: () => (sym ? run(sym) : undefined),
  });
  return [
    tickerItem("des", "Open description", (s) => deps.openPane("DES", s)),
    tickerItem("gp", "Open chart", (s) => deps.openPane("GP", s)),
    tickerItem("watch", "Add to watchlist", async (s) => {
      const outcome = await deps.addToWatchlist(s);
      const msg = watchAddMessage(outcome);
      deps.notify(msg.tone, msg.text);
    }),
    tickerItem("alert", "Create alert for", (s) => deps.openPane("ALRT", s)),
    {
      id: "copy-headline",
      label: "Copy headline",
      disabledReason: ctx.headline.trim() ? undefined : "No headline text.",
      run: () => deps.copyText(ctx.headline),
    },
    {
      id: "open-source",
      label: "Open source",
      disabledReason: ctx.sourceUrl ? undefined : "No web link for this story.",
      run: () => (ctx.sourceUrl ? deps.openSource(ctx.sourceUrl) : undefined),
    },
  ];
}

/** Tickers on a row, upper-cased, de-duplicated, capped for a compact menu. */
export function menuTickers(symbols: readonly string[], cap = 5): string[] {
  const out: string[] = [];
  for (const raw of symbols) {
    const s = raw.trim().toUpperCase();
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= cap) break;
  }
  return out;
}
