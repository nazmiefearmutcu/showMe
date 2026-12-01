/**
 * showMe viz kit — order-book depth and trade-tape maths.
 *
 * Pure functions, no DOM: book sanitising and cumulation, mid / spread /
 * imbalance, band depth (10 / 25 / 50 / 100 bp), trade normalisation,
 * tick-rule side resolution, aggregation of same-price prints and tape
 * statistics. Invalid numbers are dropped, never coerced to zero.
 */
import { formatCompact, isFiniteNumber, toEpochMs } from "./format";

/** One order-book level as delivered by an exchange: [price, size]. */
export type LevelInput = readonly [price: number, size: number];

export interface Level {
  price: number;
  size: number;
}

export interface CumLevel extends Level {
  /** Running base size from the best level outwards. */
  cumSize: number;
  /** Running notional (price × size) from the best level outwards. */
  cumNotional: number;
}

export interface Book {
  /** Sorted best (highest) first. */
  bids: Level[];
  /** Sorted best (lowest) first. */
  asks: Level[];
}

export interface DepthBand {
  bps: number;
  bidSize: number;
  askSize: number;
  bidNotional: number;
  askNotional: number;
}

/** Range presets (percent of mid) offered by the depth chart. */
export const RANGE_PRESETS_PCT: readonly number[] = [0.5, 1, 2, 5];

/** Distance bands (basis points from mid) for the depth table. */
export const DEPTH_BANDS_BPS: readonly number[] = [10, 25, 50, 100];

function cleanLevels(levels: readonly LevelInput[]): Level[] {
  const byPrice = new Map<number, number>();
  for (const lv of levels) {
    const price = lv[0];
    const size = lv[1];
    if (!isFiniteNumber(price) || !isFiniteNumber(size) || price <= 0 || size <= 0) continue;
    byPrice.set(price, (byPrice.get(price) ?? 0) + size);
  }
  return [...byPrice].map(([price, size]) => ({ price, size }));
}

/** Drop unusable levels, merge equal prices and sort bids high→low, asks low→high. */
export function sanitizeBook(bids: readonly LevelInput[], asks: readonly LevelInput[]): Book {
  return {
    bids: cleanLevels(bids).sort((a, b) => b.price - a.price),
    asks: cleanLevels(asks).sort((a, b) => a.price - b.price),
  };
}

/** Running totals from the first (best) level outwards. */
export function cumulate(levels: readonly Level[]): CumLevel[] {
  let cumSize = 0;
  let cumNotional = 0;
  return levels.map((lv) => {
    cumSize += lv.size;
    cumNotional += lv.price * lv.size;
    return { price: lv.price, size: lv.size, cumSize, cumNotional };
  });
}

export function bestBid(book: Book): number | null {
  return book.bids.length > 0 ? book.bids[0].price : null;
}

export function bestAsk(book: Book): number | null {
  return book.asks.length > 0 ? book.asks[0].price : null;
}

/** Mid of best bid and best ask; null unless both sides have a level. */
export function midPrice(book: Book): number | null {
  const bid = bestBid(book);
  const ask = bestAsk(book);
  if (bid == null || ask == null) return null;
  return (bid + ask) / 2;
}

/** Absolute spread (best ask − best bid); null unless both sides exist. */
export function spread(book: Book): number | null {
  const bid = bestBid(book);
  const ask = bestAsk(book);
  if (bid == null || ask == null) return null;
  return ask - bid;
}

/** Spread in basis points of mid; null when the spread or mid is unknown. */
export function spreadBps(book: Book): number | null {
  const s = spread(book);
  const mid = midPrice(book);
  if (s == null || mid == null || mid <= 0) return null;
  return (s / mid) * 1e4;
}

/** Signed distance of a price from mid in basis points (bids negative, asks positive). */
export function distanceBps(price: number, mid: number): number {
  return ((price - mid) / mid) * 1e4;
}

/** Levels whose price lies within ±pct percent of mid (Infinity keeps all). */
export function clipToRange<T extends Level>(levels: readonly T[], mid: number, pct: number): T[] {
  if (!isFiniteNumber(mid) || mid <= 0) return [];
  if (pct === Number.POSITIVE_INFINITY) return [...levels];
  return levels.filter((lv) => (Math.abs(lv.price - mid) / mid) * 100 <= pct + 1e-9);
}

/**
 * Smallest preset range that still holds at least `minLevels` levels across
 * both sides; the full book (Infinity) when even the widest preset is thin.
 */
export function autoRangePct(book: Book, mid: number, minLevels = 10): number {
  /* Fit the levels that exist. A fixed ±0.5% floor drew BTC's 20-level book
     (±$1 around ~$59k) as two flat blocks over ±$300; ladder data decides the
     window, the presets only cap it so a stray far order cannot flatten it. */
  if (!(mid > 0)) return Number.POSITIVE_INFINITY;
  const levels = [...book.bids, ...book.asks];
  if (levels.length < 2) return Number.POSITIVE_INFINITY;
  for (const pct of RANGE_PRESETS_PCT) {
    const count = clipToRange(book.bids, mid, pct).length + clipToRange(book.asks, mid, pct).length;
    if (count >= minLevels || count === levels.length) {
      const inside = levels.filter((l) => Math.abs(l.price - mid) / mid <= pct / 100);
      const extent = Math.max(...inside.map((l) => (Math.abs(l.price - mid) / mid) * 100));
      return extent > 0 ? Math.min(pct, extent * 1.08) : pct;
    }
  }
  return Number.POSITIVE_INFINITY;
}

/** Cumulative bid / ask sizes and notionals inside each ±bps band around mid. */
export function depthAtBps(book: Book, mid: number, bands: readonly number[] = DEPTH_BANDS_BPS): DepthBand[] {
  // A tiny tolerance keeps a level sitting exactly on a band edge from
  // falling out to floating-point rounding of mid * (1 ± bps / 1e4).
  const tol = mid * 1e-12;
  return bands.map((bps) => {
    const lo = mid * (1 - bps / 1e4) - tol;
    const hi = mid * (1 + bps / 1e4) + tol;
    let bidSize = 0;
    let bidNotional = 0;
    for (const lv of book.bids) {
      if (lv.price < lo) break;
      bidSize += lv.size;
      bidNotional += lv.price * lv.size;
    }
    let askSize = 0;
    let askNotional = 0;
    for (const lv of book.asks) {
      if (lv.price > hi) break;
      askSize += lv.size;
      askNotional += lv.price * lv.size;
    }
    return { bps, bidSize, askSize, bidNotional, askNotional };
  });
}

/**
 * Bid-vs-ask size imbalance within ±pct of mid: (bid − ask) / (bid + ask),
 * in [-1, 1]; null when there is no size inside the range.
 */
export function imbalance(book: Book, mid: number, pct = 1): number | null {
  const bid = clipToRange(book.bids, mid, pct).reduce((s, lv) => s + lv.size, 0);
  const ask = clipToRange(book.asks, mid, pct).reduce((s, lv) => s + lv.size, 0);
  const total = bid + ask;
  if (total <= 0) return null;
  return (bid - ask) / total;
}

export interface DepthScene {
  bids: CumLevel[];
  asks: CumLevel[];
  /** Price domain shown on the x axis. */
  lo: number;
  hi: number;
  maxCumSize: number;
  maxCumNotional: number;
}

/**
 * Levels inside the chosen range, cumulated from mid outwards. A finite range
 * fixes the x domain to mid ± pct; "All" fits the domain to the data.
 */
export function buildDepthScene(book: Book, mid: number, pct: number): DepthScene {
  const bids = cumulate(clipToRange(book.bids, mid, pct));
  const asks = cumulate(clipToRange(book.asks, mid, pct));
  const finite = pct !== Number.POSITIVE_INFINITY;
  const lo = finite ? mid * (1 - pct / 100) : (bids[bids.length - 1]?.price ?? mid);
  const hi = finite ? mid * (1 + pct / 100) : (asks[asks.length - 1]?.price ?? mid);
  return {
    bids,
    asks,
    lo,
    hi,
    maxCumSize: Math.max(0, bids[bids.length - 1]?.cumSize ?? 0, asks[asks.length - 1]?.cumSize ?? 0),
    maxCumNotional: Math.max(
      0,
      bids[bids.length - 1]?.cumNotional ?? 0,
      asks[asks.length - 1]?.cumNotional ?? 0,
    ),
  };
}

/** Index of the level whose price is nearest to `price`, or -1 when there are none. */
export function levelAt<T extends Level>(levels: readonly T[], price: number): number {
  let best = -1;
  let bestDiff = Number.POSITIVE_INFINITY;
  levels.forEach((lv, i) => {
    const diff = Math.abs(lv.price - price);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = i;
    }
  });
  return best;
}

/**
 * Index of the level whose cumulative value the stepped area shows at `price`:
 * the deepest level that is at or better than `price` (bids: price ≥ level
 * price; asks: price ≤ level price). Levels must be in book order (best
 * first). -1 inside the spread or when no level qualifies.
 */
export function stepLevelAt<T extends Level>(levels: readonly T[], price: number, side: "bid" | "ask"): number {
  if (!isFiniteNumber(price)) return -1;
  let idx = -1;
  for (let i = 0; i < levels.length; i++) {
    const reached = side === "bid" ? levels[i].price >= price : levels[i].price <= price;
    if (!reached) break;
    idx = i;
  }
  return idx;
}

/* ---------- trades ---------- */

export type TradeSide = "buy" | "sell";

export interface TapeTrade {
  /** Epoch ms (seconds are accepted and converted). */
  t: number;
  price: number;
  size: number;
  side: TradeSide | null;
  id?: string;
  /** Short provenance label shown per row, e.g. "Data API" or "CLOB WS". */
  source?: string;
}

export interface AggregatedTrade extends TapeTrade {
  /** Prints merged into this row. */
  count: number;
}

export interface TradeStats {
  count: number;
  buyVolume: number;
  sellVolume: number;
  unknownVolume: number;
  totalVolume: number;
  /** Volume-weighted average price over every trade; null with no volume. */
  vwap: number | null;
  /** Buy share of classified volume in [0, 1]; null when nothing is classified. */
  buyShare: number | null;
}

/** Drop trades without a readable time, a finite positive price and size; sort oldest first. */
export function normalizeTrades(trades: readonly TapeTrade[]): TapeTrade[] {
  const out: TapeTrade[] = [];
  for (const tr of trades) {
    const t = toEpochMs(tr.t);
    if (t == null || !isFiniteNumber(tr.price) || !isFiniteNumber(tr.size)) continue;
    if (tr.price <= 0 || tr.size <= 0) continue;
    out.push({ ...tr, t });
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * Resolve unknown trade sides with the tick rule, for chronological input
 * (oldest first): an uptick is a buy, a downtick a sell, an unchanged price
 * keeps the previous resolved side. Known sides pass through unchanged.
 */
export function tickRuleSides(trades: readonly TapeTrade[]): (TradeSide | null)[] {
  let prevPrice: number | null = null;
  let prevSide: TradeSide | null = null;
  return trades.map((tr) => {
    let side: TradeSide | null = tr.side;
    if (side == null && prevPrice != null) {
      if (tr.price > prevPrice) side = "buy";
      else if (tr.price < prevPrice) side = "sell";
      else side = prevSide;
    }
    prevPrice = tr.price;
    prevSide = side;
    return side;
  });
}

/**
 * Merge consecutive prints with the same resolved side and price that land
 * within `windowMs` of the first print of the group. Input must be
 * chronological; the merged row keeps the latest time and summed size.
 */
export function aggregateTrades(trades: readonly TapeTrade[], windowMs = 100): AggregatedTrade[] {
  const groups: { row: AggregatedTrade; start: number }[] = [];
  for (const tr of trades) {
    const last = groups[groups.length - 1];
    const mergeable =
      last != null &&
      tr.side != null &&
      last.row.side === tr.side &&
      last.row.price === tr.price &&
      tr.t - last.start < windowMs;
    if (last != null && mergeable) {
      last.row = { ...last.row, t: tr.t, size: last.row.size + tr.size, count: last.row.count + 1 };
    } else {
      groups.push({ row: { ...tr, count: 1 }, start: tr.t });
    }
  }
  return groups.map((g) => g.row);
}

/** Volume split, VWAP and count. Unknown-side volume is counted in the total but not in the split. */
export function tradeStats(trades: readonly TapeTrade[]): TradeStats {
  let buyVolume = 0;
  let sellVolume = 0;
  let unknownVolume = 0;
  let notional = 0;
  for (const tr of trades) {
    notional += tr.price * tr.size;
    if (tr.side === "buy") buyVolume += tr.size;
    else if (tr.side === "sell") sellVolume += tr.size;
    else unknownVolume += tr.size;
  }
  const totalVolume = buyVolume + sellVolume + unknownVolume;
  const classified = buyVolume + sellVolume;
  return {
    count: trades.length,
    buyVolume,
    sellVolume,
    unknownVolume,
    totalVolume,
    vwap: totalVolume > 0 ? notional / totalVolume : null,
    buyShare: classified > 0 ? buyVolume / classified : null,
  };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Default number of tape rows shown. */
export const DEFAULT_MAX_ROWS = 60;

export interface TapeOptions {
  maxRows: number;
  aggregate: boolean;
  largeTradeMultiple: number;
  /** Merge window for aggregation (ms). */
  windowMs?: number;
}

export interface TapeRow {
  key: string;
  t: number;
  price: number;
  size: number;
  count: number;
  side: TradeSide | null;
  source?: string;
  /** Price move versus the previous print; null for the first print. */
  arrow: "up" | "down" | "flat" | null;
  notional: number;
  large: boolean;
}

export interface TapeModel {
  /** Newest first. */
  rows: TapeRow[];
  stats: TradeStats;
  medianSize: number;
  /** Largest size among the shown rows (for the size bars). */
  maxRowSize: number;
  /** Trades that had a usable time, price and size. */
  valid: number;
}

/** Everything the tape shows, derived from raw trades in one pass. */
export function buildTape(input: readonly TapeTrade[], opts: TapeOptions): TapeModel {
  const normalized = normalizeTrades(input);
  const sides = tickRuleSides(normalized);
  const resolved: TapeTrade[] = normalized.map((tr, i) => ({ ...tr, side: sides[i] ?? null }));
  const stats = tradeStats(resolved);
  const medianSize = median(resolved.map((t) => t.size));
  const chron = opts.aggregate
    ? aggregateTrades(resolved, opts.windowMs ?? 100)
    : resolved.map((t) => ({ ...t, count: 1 }));
  // NaN is an invalid request, not "no rows": fall back to the default.
  const requested = Number.isNaN(opts.maxRows) ? DEFAULT_MAX_ROWS : opts.maxRows;
  const limit = Math.max(1, Math.floor(requested));
  const start = Math.max(0, chron.length - limit);
  const rows: TapeRow[] = [];
  for (let i = chron.length - 1; i >= start; i--) {
    const row = chron[i];
    const prev = i > 0 ? chron[i - 1] : null;
    const arrow: TapeRow["arrow"] =
      prev == null ? null : row.price > prev.price ? "up" : row.price < prev.price ? "down" : "flat";
    rows.push({
      key: `${row.t}-${i}-${row.id ?? ""}`,
      t: row.t,
      price: row.price,
      size: row.size,
      count: row.count,
      side: row.side,
      source: row.source,
      arrow,
      notional: row.price * row.size,
      large:
        opts.largeTradeMultiple > 0 && medianSize > 0 && row.size >= opts.largeTradeMultiple * medianSize,
    });
  }
  return {
    rows,
    stats,
    medianSize,
    maxRowSize: rows.reduce((m, r) => Math.max(m, r.size), 0),
    valid: normalized.length,
  };
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** Local wall-clock time with milliseconds: "14:05:07.045". */
export function formatTapeTime(t: number): string {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** Price with 2 decimals for quotes ≥ 1, up to 8 for sub-unit prices. */
export function formatPrice(price: number | null | undefined): string {
  if (!isFiniteNumber(price)) return "—";
  const maxFrac = Math.abs(price) >= 1 ? 2 : 8;
  return price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: maxFrac });
}

/** Compact size / notional for tables and tooltips. */
export function formatQty(v: number | null | undefined): string {
  return formatCompact(v, 4);
}
