/**
 * Per-panel read model for the market board: transport state, last-good
 * snapshot age and the source of each quote. Pure, so the honesty rules are
 * testable without rendering. A missing price stays null; nothing is zero-filled.
 */
import type { QuoteView, TransportState } from "./market-data";
import type { MarketPanel } from "./market-panels";

export type PanelTransport =
  "empty" | "live" | "partial" | "stale" | "connecting" | "offline" | "idle";

export interface PanelRow {
  symbol: string;
  name: string;
  price: number | null;
  changePct: number | null;
  transport: TransportState | "idle";
  source: string | null;
  fetchedAt: number | null;
}

export interface PanelView {
  transport: PanelTransport;
  /** Milliseconds since the oldest priced snapshot on the panel, or null when nothing is priced yet. */
  snapshotAgeMs: number | null;
  /** Distinct quote sources used by the panel's priced rows. */
  sources: string[];
  rows: PanelRow[];
  pricedCount: number;
}

/** Overall transport of a panel from its symbols' transport states. */
export function summarizeTransport(
  states: readonly (TransportState | "idle")[],
): PanelTransport {
  if (states.length === 0) return "empty";
  if (states.every((s) => s === "live")) return "live";
  if (states.some((s) => s === "live")) return "partial";
  // Nothing is live: name the worst state present, so a failure is never hidden behind "idle" or "connecting".
  if (states.some((s) => s === "offline" || s === "error")) return "offline";
  if (states.some((s) => s === "stale" || s === "reconnecting")) return "stale";
  if (states.some((s) => s === "connecting")) return "connecting";
  return "idle";
}

/** Build the rows and summary of one panel. `quotes` is the live map keyed by symbol. */
export function panelView(
  panel: Pick<MarketPanel, "symbols">,
  quotes: Readonly<Record<string, QuoteView | undefined>>,
  names: Readonly<Record<string, string>>,
  now: number,
): PanelView {
  const rows: PanelRow[] = panel.symbols.map((symbol) => {
    const q = quotes[symbol];
    const price = q?.price ?? null;
    return {
      symbol,
      name: names[symbol] ?? symbol,
      price: typeof price === "number" && Number.isFinite(price) ? price : null,
      changePct:
        typeof q?.changePct === "number" && Number.isFinite(q.changePct)
          ? q.changePct
          : null,
      transport: q?.transportState ?? "idle",
      source: q?.source ?? null,
      fetchedAt: typeof q?.fetchedAt === "number" ? q.fetchedAt : null,
    };
  });
  const priced = rows.filter((r) => r.price != null);
  const times = priced.map((r) => r.fetchedAt).filter((t): t is number => t != null);
  const oldest = times.length ? Math.min(...times) : null;
  return {
    transport: summarizeTransport(rows.map((r) => r.transport)),
    snapshotAgeMs: oldest == null ? null : Math.max(0, now - oldest),
    sources: [
      ...new Set(priced.map((r) => r.source).filter((s): s is string => Boolean(s))),
    ],
    rows,
    pricedCount: priced.length,
  };
}

/** Short human age: "just now", "42 s", "5 min", "3 h". */
export function formatSnapshotAge(ms: number | null): string {
  if (ms == null) return "no quote yet";
  const seconds = Math.round(ms / 1000);
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.round(minutes / 60)} h`;
}

export const TRANSPORT_LABEL: Record<PanelTransport, string> = {
  live: "Live",
  partial: "Partly live",
  stale: "Stale",
  connecting: "Connecting",
  offline: "Offline",
  idle: "Idle",
  empty: "No symbols",
};

/** Parse a comma or space separated symbol list. Returns the valid tickers and the rejected tokens. */
export function parseSymbolList(
  raw: string,
  normalise: (token: string) => string | null,
): { symbols: string[]; rejected: string[] } {
  const symbols: string[] = [];
  const rejected: string[] = [];
  for (const token of raw.split(/[\s,]+/).filter(Boolean)) {
    const symbol = normalise(token);
    if (!symbol) rejected.push(token);
    else if (!symbols.includes(symbol)) symbols.push(symbol);
  }
  return { symbols, rejected };
}
