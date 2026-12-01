/**
 * FIIF — pure helpers for the India institutional flows pane.
 *
 * The backend (backend/showme/engine/functions/equity/fiif.py) serves every number.
 * This module only shapes it for the chart, the table and the CSV export, and keeps
 * a gap a gap: a null leg renders as an em dash, never as zero.
 */
import type { BarSeries, TsPoint, TsSeries } from "@/viz";

export type FiifLookback = "20D" | "60D" | "1Y" | "MAX";

export const LOOKBACK_OPTIONS: { value: FiifLookback; label: string; title: string }[] = [
  { value: "20D", label: "20D", title: "Last 20 stored sessions" },
  { value: "60D", label: "60D", title: "Last 60 stored sessions" },
  { value: "1Y", label: "1Y", title: "Last 260 stored sessions" },
  { value: "MAX", label: "MAX", title: "Every stored session" },
];

export const DEFAULT_LOOKBACK: FiifLookback = "60D";
export const UNIT_LABEL = "INR crore";
export const ROLLING_WINDOWS = [5, 20] as const;

export interface FiifRow {
  date: string;
  fii_buy: number | null;
  fii_sell: number | null;
  fii_net: number | null;
  dii_buy: number | null;
  dii_sell: number | null;
  dii_net: number | null;
  combined_net: number | null;
  fii_cum: number | null;
  dii_cum: number | null;
  /** NIFTY 50 close-to-close return on the session, percent; absent or null is a gap. */
  index_return_pct?: number | null;
}

export interface FiifIndexOverlay {
  symbol?: string;
  label?: string;
  source?: string;
  status?: string;
  reason?: string | null;
  as_of?: string | null;
}

export interface FiifRolling {
  sessions_collected: number;
  windows: number[];
  fii_net_5d: number | null;
  fii_net_20d: number | null;
  dii_net_5d: number | null;
  dii_net_20d: number | null;
}

export interface FiifPayload {
  status?: string;
  reason?: string | null;
  unit?: string;
  lookback?: string;
  source?: string;
  as_of?: string | null;
  latest?: FiifRow | null;
  history?: FiifRow[];
  history_sessions?: number;
  collecting_since?: string | null;
  rolling?: FiifRolling;
  index?: FiifIndexOverlay;
  cache_state?: string | null;
  fetched_at?: string | null;
  methodology?: string;
  next_actions?: string[];
}

export const CSV_HEADER = [
  "date",
  "fii_buy",
  "fii_sell",
  "fii_net",
  "dii_buy",
  "dii_sell",
  "dii_net",
  "combined_net",
  "fii_cum",
  "dii_cum",
] as const;

const NUMBER_FORMAT = new Intl.NumberFormat("en-IN", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Signed rupee-crore value with two decimals and Indian digit grouping; a gap is an em dash. */
export function formatCrore(value: number | null | undefined, signed = false): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const body = NUMBER_FORMAT.format(Math.abs(value));
  if (value < 0) return `−${body}`;
  return signed && value > 0 ? `+${body}` : body;
}

export function netTone(
  value: number | null | undefined,
): "positive" | "negative" | "neutral" {
  if (value == null || !Number.isFinite(value) || value === 0) return "neutral";
  return value > 0 ? "positive" : "negative";
}

/** Caption for a rolling sum: the count of sessions still needed, or the window it covers. */
export function rollingCaption(
  value: number | null | undefined,
  sessionsCollected: number,
  window: number,
): string {
  // "Stored" because the app may have missed a trading day; the window is the last N sessions it stored.
  if (value != null && Number.isFinite(value)) return `last ${window} stored sessions`;
  const missing = Math.max(0, window - sessionsCollected);
  return missing > 0
    ? `collecting · ${sessionsCollected}/${window} sessions`
    : "a leg is missing";
}

/** Chronological rows for the table export; nulls are left blank in the CSV. */
export function csvRows(rows: readonly FiifRow[]): (number | string | null)[][] {
  return rows.map((r) => [
    r.date,
    r.fii_buy,
    r.fii_sell,
    r.fii_net,
    r.dii_buy,
    r.dii_sell,
    r.dii_net,
    r.combined_net,
    r.fii_cum,
    r.dii_cum,
  ]);
}

export interface FlowChartModel {
  categories: string[];
  series: BarSeries[];
}

/** True when at least one session carries a NIFTY 50 return, so the overlay line has data to draw. */
export function hasIndexOverlay(rows: readonly FiifRow[]): boolean {
  return rows.some((r) => r.index_return_pct != null && Number.isFinite(r.index_return_pct));
}

/**
 * Diverging net-flow bars (FII and DII side by side, negative below zero) with the NIFTY 50
 * daily return as a line on the right axis, so flows and the index share one session axis.
 * The right axis is the percent scale only; the cumulative crore lines live in their own
 * chart (see cumulativeSeries). Gaps stay gaps.
 */
export function flowChartModel(rows: readonly FiifRow[]): FlowChartModel {
  return {
    categories: rows.map((r) => r.date),
    series: [
      {
        id: "fii_net",
        label: "FII/FPI net",
        values: rows.map((r) => r.fii_net),
        kind: "bar",
      },
      { id: "dii_net", label: "DII net", values: rows.map((r) => r.dii_net), kind: "bar" },
      {
        id: "index_return",
        label: "NIFTY 50 daily return (%)",
        values: rows.map((r) => r.index_return_pct ?? null),
        kind: "line",
        axis: "right",
      },
    ],
  };
}

/**
 * Cumulative FII/FPI and DII net as time series for the cumulative chart, on the crore
 * scale. They are kept off the flow chart's right axis, which carries the NIFTY 50 percent
 * return, so the percent line is never drawn on a scale sized by cumulative crore.
 * A session without a cumulative value is a gap, never a zero.
 */
export function cumulativeSeries(rows: readonly FiifRow[]): TsSeries[] {
  const points = (pick: (r: FiifRow) => number | null | undefined): TsPoint[] =>
    rows.flatMap((r) => {
      const t = Date.parse(`${r.date}T00:00:00Z`);
      if (!Number.isFinite(t)) return [];
      const v = pick(r);
      return [{ t, v: v != null && Number.isFinite(v) ? v : null }];
    });
  return [
    { id: "fii_cum", label: "FII/FPI cumulative", points: points((r) => r.fii_cum), kind: "line" },
    { id: "dii_cum", label: "DII cumulative", points: points((r) => r.dii_cum), kind: "line" },
  ];
}

/** Table rows newest first, for reading; the export stays chronological. */
export function newestFirst(rows: readonly FiifRow[]): FiifRow[] {
  return [...rows].reverse();
}
