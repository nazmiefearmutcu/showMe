/**
 * Widget kinds the home grid can place. Phase A only defines the catalogue and
 * the picker; each kind's body is supplied by the host (Welcome) and falls
 * back to an honest "not built yet" state until its tile lands.
 */
import type { WidgetDefaults } from "./layout-math";

export interface WidgetKindDef extends Required<WidgetDefaults> {
  kind: string;
  title: string;
  description: string;
}

export const WIDGET_KINDS: readonly WidgetKindDef[] = [
  {
    kind: "crypto-ticker",
    title: "Crypto ticker",
    description: "Push-only crypto prices from Binance, Kraken and HyperLiquid.",
    w: 6,
    h: 4,
    minW: 4,
    minH: 3,
  },
  {
    kind: "ticker-strip",
    title: "Ticker strip",
    description: "Live quotes for symbols you choose.",
    w: 12,
    h: 3,
    minW: 4,
    minH: 2,
  },
  {
    kind: "market-pulse",
    title: "Market pulse",
    description: "Breadth of a labelled basket and index rows.",
    w: 4,
    h: 8,
    minW: 3,
    minH: 5,
  },
  {
    kind: "movers",
    title: "Movers",
    description: "Gainers and losers within a labelled universe.",
    w: 4,
    h: 8,
    minW: 3,
    minH: 5,
  },
  {
    kind: "watchlist",
    title: "Watchlist",
    description: "Your saved symbols with live change.",
    w: 4,
    h: 8,
    minW: 3,
    minH: 5,
  },
  {
    kind: "brief",
    title: "Brief",
    description: "Latest headlines with source and time.",
    w: 6,
    h: 8,
    minW: 3,
    minH: 4,
  },
  {
    kind: "market-mood",
    title: "Market mood",
    description: "Sentiment gauge with its as-of time.",
    w: 3,
    h: 6,
    minW: 2,
    minH: 4,
  },
  {
    kind: "exposure",
    title: "Exposure",
    description: "Positions by asset class.",
    w: 3,
    h: 6,
    minW: 2,
    minH: 4,
  },
  {
    kind: "crypto-trade-tape",
    title: "Crypto trade tape",
    description: "Live aggregated trades over the crypto feed.",
    w: 4,
    h: 8,
    minW: 3,
    minH: 4,
  },
  {
    kind: "options-snapshot",
    title: "Options snapshot",
    description: "Put/call ratio, max pain and ATM IV.",
    w: 4,
    h: 7,
    minW: 3,
    minH: 4,
  },
  {
    kind: "max-pain-oi",
    title: "Max pain and OI",
    description: "Open-interest profile by strike.",
    w: 4,
    h: 7,
    minW: 3,
    minH: 4,
  },
  {
    kind: "crypto-top",
    title: "Crypto top list",
    description: "Largest crypto assets by market cap.",
    w: 4,
    h: 7,
    minW: 3,
    minH: 4,
  },
  {
    kind: "basket-performance",
    title: "Basket performance",
    description: "Daily and YTD return of a labelled basket.",
    w: 4,
    h: 6,
    minW: 3,
    minH: 4,
  },
  {
    kind: "macro-series",
    title: "Macro series",
    description: "One economic series over time.",
    w: 6,
    h: 6,
    minW: 3,
    minH: 4,
  },
  {
    kind: "ai-quick-ask",
    title: "Quick ask",
    description: "One-line question to the assistant.",
    w: 6,
    h: 3,
    minW: 3,
    minH: 2,
  },
  {
    kind: "prediction-strip",
    title: "Prediction markets",
    description: "YES prices of open Polymarket and Kalshi markets, with 24h change.",
    w: 6,
    h: 6,
    minW: 4,
    minH: 4,
  },
  {
    kind: "video-stream",
    title: "Video stream",
    description: "Play an MP4, HLS (.m3u8) or YouTube link you enter.",
    w: 6,
    h: 6,
    minW: 4,
    minH: 4,
  },
  {
    kind: "web-scraper",
    title: "Web table scraper",
    description: "Read a table from a URL you enter: HTML, JSON, CSV or RSS.",
    w: 6,
    h: 7,
    minW: 4,
    minH: 4,
  },
  {
    kind: "status-clock",
    title: "Status and clock",
    description: "UTC and local time, feed lamps, API latency.",
    w: 4,
    h: 3,
    minW: 3,
    minH: 2,
  },
  {
    kind: "vessel-summary",
    title: "Vessel summary",
    description: "Vessels seen in the AIS store, moving count and speed, with the newest fix time. Needs a free AISStream key.",
    w: 4,
    h: 5,
    minW: 3,
    minH: 4,
  },
  {
    kind: "approval-queue",
    title: "Approval queue",
    description: "Orders waiting for your approval, with the account label or a reason.",
    w: 4,
    h: 8,
    minW: 3,
    minH: 5,
  },
  {
    kind: "working-orders",
    title: "Working orders",
    description: "Open broker orders across accounts, with inline cancel.",
    w: 4,
    h: 8,
    minW: 3,
    minH: 5,
  },
  {
    kind: "kill-switch",
    title: "Kill switch",
    description: "Cancel open orders and stop bots on chosen accounts, after typed confirmation.",
    w: 4,
    h: 8,
    minW: 3,
    minH: 5,
  },
  {
    kind: "notes-recent",
    title: "Recent notes",
    description: "Favourite notes first, then the latest five. Opens Notes.",
    w: 4,
    h: 6,
    minW: 3,
    minH: 4,
  },
  {
    kind: "recent-files",
    title: "Recent files",
    description: "The eight newest files in the managed store. Opens Files.",
    w: 4,
    h: 6,
    minW: 3,
    minH: 4,
  },
];

const BY_KIND = new Map(WIDGET_KINDS.map((d) => [d.kind, d] as const));

export const WIDGET_KIND_IDS: ReadonlySet<string> = new Set(
  WIDGET_KINDS.map((d) => d.kind),
);

export function widgetDef(kind: string): WidgetKindDef | undefined {
  return BY_KIND.get(kind);
}

/** Stable placement id for a new instance of `kind` that does not collide with `taken`. */
export function nextInstanceId(kind: string, taken: ReadonlySet<string>): string {
  if (!taken.has(kind)) return kind;
  let n = 2;
  while (taken.has(`${kind}-${n}`)) n += 1;
  return `${kind}-${n}`;
}
