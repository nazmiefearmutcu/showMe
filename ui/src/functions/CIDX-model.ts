/**
 * CIDX view-model: the payload shape from the backend, symbol parsing, and the
 * conversions the pane needs (chart points, constituent rows, CSV rows).
 *
 * Pure functions only, so the honesty rules are unit-tested without a DOM:
 * a null stays null (never a zero), and a benchmark that is absent is absent.
 */
import type { TsPoint } from "@/viz";

export const CIDX_METHODS = [
  "equal",
  "price",
  "market_cap",
  "float_adjusted",
  "capped_market_cap",
  "inverse_vol",
  "min_variance",
  "risk_parity",
  "fundamental",
  "momentum",
] as const;
export type CidxMethod = (typeof CIDX_METHODS)[number];

export const CIDX_METHOD_LABELS: Record<CidxMethod, string> = {
  equal: "Equal weight",
  price: "Price weighted",
  market_cap: "Market-cap weighted",
  float_adjusted: "Float-adjusted",
  capped_market_cap: "Capped market cap",
  inverse_vol: "Inverse volatility",
  min_variance: "Minimum variance",
  risk_parity: "Risk parity",
  fundamental: "Fundamental weighted",
  momentum: "Momentum tilted",
};

/** Methods whose weights need reference data the pane cannot infer. */
export const CIDX_STATIC_METHODS: readonly CidxMethod[] = [
  "market_cap",
  "float_adjusted",
  "capped_market_cap",
];

export const CIDX_REBALANCES = ["monthly", "quarterly", "annual", "none"] as const;
export type CidxRebalance = (typeof CIDX_REBALANCES)[number];
export const CIDX_REBALANCE_LABELS: Record<CidxRebalance, string> = {
  monthly: "Monthly",
  quarterly: "Quarterly",
  annual: "Annual",
  none: "Buy and hold",
};

export const CIDX_CAPS = ["0.1", "0.2", "0.25", "0.35", "0.5"] as const;
export const CIDX_BENCHMARKS = ["SPY", "QQQ", "IWM", "VTI", "EFA", "AGG"] as const;

export interface CidxPoint {
  date: string;
  value: number;
}

export interface CidxConstituent {
  symbol: string;
  weight: number;
  price: number;
  shares: number;
  market_cap: number | null;
  shares_float: number | null;
}

export interface CidxRebalanceRow {
  date: string;
  method: string;
  constituents: number;
  fallback: string | null;
  reason: string | null;
  status?: string;
}

export interface CidxMetrics {
  total_return: number | null;
  cagr: number | null;
  volatility: number | null;
  max_drawdown: number | null;
  benchmark_total_return: number | null;
  /** Index minus benchmark total return on the overlapping dates only (newer backends). */
  excess_total_return?: number | null;
  excess_cagr: number | null;
  tracking_error: number | null;
  beta: number | null;
  correlation: number | null;
}

export interface CidxReport {
  status: string;
  reason: string | null;
  as_of: string;
  method?: string;
  method_label?: string;
  rebalance?: string;
  benchmark?: string;
  symbols?: string[];
  level: CidxPoint[];
  benchmark_level: CidxPoint[] | null;
  constituents: CidxConstituent[];
  rebalances: CidxRebalanceRow[];
  metrics: CidxMetrics;
  gaps: { dropped_dates: string[]; dropped_count: number };
  warnings: string[];
  methodology?: string;
  index_start?: string;
  index_end?: string;
}

/** Split a free-text symbol list on commas, spaces or semicolons; upper-case and de-duplicate. */
export function parseSymbols(draft: string): string[] {
  const out: string[] = [];
  for (const token of draft.toUpperCase().split(/[\s,;]+/)) {
    if (token && !out.includes(token)) out.push(token);
  }
  return out;
}

function dayMs(date: string): number {
  return Date.parse(`${date}T00:00:00Z`);
}

/** Backend points to chart points; a missing value stays null (a gap), never zero. */
export function toTsPoints(points: CidxPoint[] | null | undefined): TsPoint[] {
  if (!points) return [];
  return points.map((p) => ({
    t: dayMs(p.date),
    v: typeof p.value === "number" && Number.isFinite(p.value) ? p.value : null,
  }));
}

export function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Rows for the CSV export: one row per constituent, nulls left empty. */
export const CONSTITUENT_CSV_HEADER = [
  "symbol",
  "weight",
  "price",
  "shares",
  "market_cap",
  "shares_float",
] as const;

export function constituentCsvRows(rows: CidxConstituent[]): (string | number)[][] {
  return rows.map((r) => [
    r.symbol,
    r.weight,
    r.price,
    r.shares,
    r.market_cap ?? "",
    r.shares_float ?? "",
  ]);
}

/** Whether the pane has a series to draw. */
export function hasLevel(report: CidxReport | undefined): boolean {
  return !!report && report.status === "ok" && report.level.length > 0;
}
