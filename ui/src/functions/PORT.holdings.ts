/**
 * Pure helpers behind the PORT holdings map, sector donut and performer cards.
 *
 * Honesty rules: a missing number stays null. A position without a valid market
 * value is left out of weights and sector totals and counted as `excluded`, and
 * a missing day change or cost basis never becomes 0% in a colour or a ranking.
 */

/** The fields of a PORT position these helpers read. Extra fields are ignored. */
export interface HoldingLike {
  symbol: string;
  quantity?: number;
  avg_cost?: number | null;
  entry_price?: number | null;
  market_value?: number | null;
  unrealized_pnl?: number | null;
  /** Previous-close based day change in percent (backend row field). */
  day_change_pct?: number | null;
  /** Sector from the instrument profile; null/absent means unclassified. */
  sector?: string | null;
}

export type HoldingsColorMode = "weight" | "day" | "pnl";

export const UNCLASSIFIED_SECTOR = "Unclassified";

export function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Exposure used for sizing and sector totals: the absolute market value. A short
 * carries a negative market value but is still book exposure, so it is sized by
 * its magnitude instead of being dropped as unpriced. Null when missing or zero.
 */
export function valuedMarketValue(p: HoldingLike): number | null {
  const mv = finiteOrNull(p.market_value);
  return mv != null && mv !== 0 ? Math.abs(mv) : null;
}

/** +1 for a long (or unknown direction), -1 for a short (negative quantity). */
export function positionSign(p: HoldingLike): 1 | -1 {
  const qty = finiteOrNull(p.quantity);
  return qty != null && qty < 0 ? -1 : 1;
}

/** Cost basis = quantity x average entry price; null when either is missing. */
export function costBasis(p: HoldingLike): number | null {
  const qty = finiteOrNull(p.quantity);
  const avg = finiteOrNull(p.entry_price ?? p.avg_cost);
  if (qty == null || avg == null) return null;
  const cost = qty * avg;
  return Number.isFinite(cost) ? cost : null;
}

/**
 * Unrealized return as a ratio (0.12 = +12%) on the absolute cost basis. The
 * backend P&L is already signed for the position, so a short reads correctly.
 * Null without a non-zero cost basis.
 */
export function unrealizedReturn(p: HoldingLike): number | null {
  const pnl = finiteOrNull(p.unrealized_pnl);
  const cost = costBasis(p);
  if (pnl == null || cost == null || cost === 0) return null;
  return pnl / Math.abs(cost);
}

/**
 * Day change as a ratio (0.0123 = +1.23%), seen from the position: a short gains
 * when the price falls, so its sign is flipped. Null when no previous close was
 * available.
 */
export function dayReturn(p: HoldingLike): number | null {
  const pct = finiteOrNull(p.day_change_pct);
  return pct == null ? null : (positionSign(p) * pct) / 100;
}

/**
 * The sector filter to apply: the selected sector while it still exists on the
 * book, otherwise null. A stale selection must not silently empty the table.
 */
export function activeSectorFilter(
  selected: string | null,
  sectors: readonly string[],
): string | null {
  return selected != null && sectors.includes(selected) ? selected : null;
}

export interface HoldingsTile {
  /** Unique per symbol: a symbol held in several accounts is one tile. */
  id: string;
  label: string;
  value: number;
  change: number | null;
  sublabel: string | null;
  /** Number of position rows (accounts) folded into this tile. */
  rows: number;
}

export interface HoldingsTreemap {
  tiles: HoldingsTile[];
  /** Positions with no valid market value, left off the map. */
  excluded: number;
  /** Sum of valued market values used as the weight denominator. */
  total: number;
}

/**
 * Weighted average of per-row ratios for one symbol. A null row makes the tile's
 * colour null, because an average over part of the holding would understate it.
 */
function aggregateRatio(
  rows: readonly HoldingLike[],
  ratio: (p: HoldingLike) => number | null,
  weight: (p: HoldingLike) => number | null,
): number | null {
  let sum = 0;
  let wsum = 0;
  for (const p of rows) {
    const r = ratio(p);
    const w = weight(p);
    if (r == null || w == null) return null;
    sum += r * w;
    wsum += w;
  }
  return wsum > 0 ? sum / wsum : null;
}

/**
 * Tiles sized by market value, one per symbol (positions in several accounts are
 * folded together, so ids never repeat). Colour follows the mode: day change,
 * unrealized return, or no colour in weight mode (weight is the tile size, so it
 * is not also a colour). A null colour value renders as a neutral tile, not a zero.
 */
export function buildHoldingsTreemap(
  positions: readonly HoldingLike[],
  mode: HoldingsColorMode,
): HoldingsTreemap {
  let excluded = 0;
  let total = 0;
  const groups = new Map<string, { symbol: string; rows: HoldingLike[] }>();
  for (const p of positions) {
    const mv = valuedMarketValue(p);
    if (mv == null) {
      excluded += 1;
      continue;
    }
    total += mv;
    const group = groups.get(p.symbol) ?? { symbol: p.symbol, rows: [] };
    group.rows.push(p);
    groups.set(p.symbol, group);
  }
  const tiles: HoldingsTile[] = [...groups.values()].map((group) => {
    const value = group.rows.reduce((acc, p) => acc + (valuedMarketValue(p) ?? 0), 0);
    const share = total > 0 ? value / total : 0;
    let change: number | null = null;
    if (mode === "day") {
      change = aggregateRatio(group.rows, dayReturn, valuedMarketValue);
    } else if (mode === "pnl") {
      change = aggregateRatio(group.rows, unrealizedReturn, (p) => {
        const cost = costBasis(p);
        return cost == null || cost === 0 ? null : Math.abs(cost);
      });
    }
    return {
      id: group.symbol,
      label: group.symbol,
      value,
      change: mode === "weight" ? null : change,
      sublabel: `${(share * 100).toFixed(1)}%`,
      rows: group.rows.length,
    };
  });
  return { tiles, excluded, total };
}

export interface SectorSlice {
  id: string;
  label: string;
  value: number;
  count: number;
}

/**
 * Market value by sector, largest first. Positions with no sector fall into
 * "Unclassified" so the donut still sums to the valued book.
 */
export function buildSectorSlices(positions: readonly HoldingLike[]): SectorSlice[] {
  const buckets = new Map<string, SectorSlice>();
  for (const p of positions) {
    const mv = valuedMarketValue(p);
    if (mv == null) continue;
    const name =
      typeof p.sector === "string" && p.sector.trim()
        ? p.sector.trim()
        : UNCLASSIFIED_SECTOR;
    const bucket = buckets.get(name) ?? { id: name, label: name, value: 0, count: 0 };
    bucket.value += mv;
    bucket.count += 1;
    buckets.set(name, bucket);
  }
  return [...buckets.values()].sort((a, b) => b.value - a.value);
}

export interface Performer {
  symbol: string;
  value: number;
}

export interface Performers {
  bestDay: Performer | null;
  worstDay: Performer | null;
  bestHolding: Performer | null;
  worstHolding: Performer | null;
}

function extreme(
  rows: readonly HoldingLike[],
  value: (p: HoldingLike) => number | null,
  pick: "max" | "min",
): Performer | null {
  let best: Performer | null = null;
  for (const p of rows) {
    const v = value(p);
    if (v == null) continue;
    if (best == null || (pick === "max" ? v > best.value : v < best.value)) {
      best = { symbol: p.symbol, value: v };
    }
  }
  return best;
}

/** Best and worst day (ratio) and best and worst unrealized holding (ratio). Null where no row has the value. */
export function buildPerformers(positions: readonly HoldingLike[]): Performers {
  return {
    bestDay: extreme(positions, dayReturn, "max"),
    worstDay: extreme(positions, dayReturn, "min"),
    bestHolding: extreme(positions, unrealizedReturn, "max"),
    worstHolding: extreme(positions, unrealizedReturn, "min"),
  };
}

/** Distinct sector names present on the book, sorted, for the blotter filter. */
export function sectorOptions(positions: readonly HoldingLike[]): string[] {
  const names = new Set<string>();
  for (const p of positions) {
    names.add(
      typeof p.sector === "string" && p.sector.trim()
        ? p.sector.trim()
        : UNCLASSIFIED_SECTOR,
    );
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

/** Sector name used for filtering, matching buildSectorSlices. */
export function sectorKey(p: HoldingLike): string {
  return typeof p.sector === "string" && p.sector.trim()
    ? p.sector.trim()
    : UNCLASSIFIED_SECTOR;
}

/** Rows of the blotter as CSV cells; a missing number is an empty cell, never 0. */
export const POSITIONS_CSV_HEADER = [
  "symbol",
  "sector",
  "asset_class",
  "quantity",
  "avg_cost",
  "last",
  "market_value",
  "unrealized_pnl",
  "unrealized_return_pct",
  "day_change_pct",
] as const;

export function positionsCsvRows(positions: readonly HoldingLike[]): (string | number)[][] {
  const cell = (v: number | null | undefined): string | number =>
    v == null || !Number.isFinite(v) ? "" : v;
  return positions.map((p) => {
    const r = unrealizedReturn(p);
    const last = finiteOrNull(
      (p as { last?: unknown }).last ?? (p as { current_price?: unknown }).current_price,
    );
    return [
      p.symbol,
      sectorKey(p),
      String((p as { asset_class?: unknown }).asset_class ?? ""),
      cell(finiteOrNull(p.quantity)),
      cell(finiteOrNull(p.entry_price ?? p.avg_cost)),
      cell(last),
      cell(finiteOrNull(p.market_value)),
      cell(finiteOrNull(p.unrealized_pnl)),
      cell(r == null ? null : r * 100),
      cell(finiteOrNull(p.day_change_pct)),
    ];
  });
}
