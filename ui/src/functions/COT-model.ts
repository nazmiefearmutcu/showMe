/**
 * COT — pure view model for the Commitments of Traders pane.
 *
 * The backend (cot.py) owns every number. This module only reshapes served rows
 * for the kit: a null stays a null (a gap in a chart, an em dash in a table), a
 * change is shown only when the backend computed it, and percentile bands are
 * drawn only where a percentile exists.
 */
import type { TsBand, TsMarker, TsSeries } from "@/viz";

export type CotReportType = "legacy" | "disaggregated" | "tff";
export type CotLookback = "1Y" | "3Y" | "5Y" | "MAX";

export const REPORT_OPTIONS: { value: CotReportType; label: string; title: string }[] = [
  {
    value: "legacy",
    label: "Legacy",
    title: "Legacy futures-only report: commercial vs non-commercial",
  },
  {
    value: "disaggregated",
    label: "Disagg.",
    title: "Disaggregated futures-only report: producer/merchant vs managed money",
  },
  {
    value: "tff",
    label: "TFF",
    title: "Traders in Financial Futures: dealer vs leveraged funds",
  },
];

export const LOOKBACK_OPTIONS: { value: CotLookback; label: string; title: string }[] = [
  { value: "1Y", label: "1Y", title: "Last 52 weekly reports" },
  { value: "3Y", label: "3Y", title: "Last 156 weekly reports" },
  { value: "5Y", label: "5Y", title: "Last 260 weekly reports" },
  { value: "MAX", label: "MAX", title: "Longest history the CFTC serves" },
];

export const DEFAULT_MARKET = "088691";
export const PERCENTILE_EXTREME_HIGH = 80;
export const PERCENTILE_EXTREME_LOW = 20;

export interface CotHistoryRow {
  date: string;
  market?: string | null;
  commodity?: string | null;
  open_interest: number | null;
  open_interest_chg: number | null;
  commercial_long: number | null;
  commercial_short: number | null;
  commercial_net: number | null;
  commercial_net_chg: number | null;
  speculative_long: number | null;
  speculative_short: number | null;
  speculative_net: number | null;
  speculative_net_chg: number | null;
  nonreportable_long: number | null;
  nonreportable_short: number | null;
  nonreportable_net: number | null;
  spread: number | null;
  commercial_net_pctl?: number | null;
  speculative_net_pctl?: number | null;
  open_interest_pctl?: number | null;
}

export interface CotGroupRead {
  net: number | null;
  net_change: number | null;
  percentile: number | null;
  sample_weeks: number;
  window_weeks: number;
  bias: string;
  reading: string;
}

export interface CotSentiment {
  commercial: CotGroupRead;
  speculative: CotGroupRead;
  open_interest: {
    value: number | null;
    change: number | null;
    percentile: number | null;
    sample_weeks: number;
    window_weeks: number;
  };
  history_weeks: number;
  note: string | null;
}

export interface CotSearchMatch {
  code: string;
  market: string;
  commodity: string;
}

export interface CotPayload {
  status?: string;
  reason?: string | null;
  mode?: "report" | "search";
  report_type?: CotReportType;
  report_label?: string;
  lookback?: CotLookback;
  lookback_weeks?: number;
  market?: { code: string; name: string | null; commodity: string | null } | null;
  search?: CotSearchMatch[];
  history?: CotHistoryRow[];
  latest?: CotHistoryRow | null;
  sentiment?: CotSentiment | null;
  as_of?: string | null;
  not_published?: boolean;
  cache_state?: string | null;
  source?: string;
  percentile_window_weeks?: number;
  min_percentile_weeks?: number;
  group_labels?: Record<"commercial" | "speculative" | "nonreportable", string>;
  methodology?: string;
  next_actions?: string[];
}

/** UTC midnight of an ISO date (YYYY-MM-DD) as epoch ms, or null when it does not parse. */
export function dateToMs(date: string | null | undefined): number | null {
  if (!date) return null;
  const ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : null;
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Net positions and open interest on the chart's two axes. Nulls stay gaps. */
export function buildHistorySeries(history: readonly CotHistoryRow[]): TsSeries[] {
  const points = (pick: (row: CotHistoryRow) => unknown) =>
    history
      .map((row) => {
        const t = dateToMs(row.date);
        return t == null ? null : { t, v: finiteOrNull(pick(row)) };
      })
      .filter((p): p is { t: number; v: number | null } => p !== null);
  return [
    {
      id: "speculative_net",
      label: "Speculative net",
      points: points((r) => r.speculative_net),
      kind: "line",
      axis: "left",
    },
    {
      id: "commercial_net",
      label: "Commercial net",
      points: points((r) => r.commercial_net),
      kind: "line",
      axis: "left",
    },
    {
      id: "open_interest",
      label: "Open interest",
      points: points((r) => r.open_interest),
      kind: "bar",
      axis: "right",
    },
  ];
}

/** A marker wherever a net position crosses zero against the previous known week. */
export function zeroFlipMarkers(
  history: readonly CotHistoryRow[],
  field: "speculative_net" | "commercial_net",
): TsMarker[] {
  const markers: TsMarker[] = [];
  let previous: number | null = null;
  for (const row of history) {
    const current = finiteOrNull(row[field]);
    const t = dateToMs(row.date);
    if (current == null || t == null) continue;
    if (
      previous != null &&
      previous !== 0 &&
      current !== 0 &&
      Math.sign(previous) !== Math.sign(current)
    ) {
      markers.push({ t, label: "flip" });
    }
    previous = current;
  }
  return markers;
}

/** Shaded runs where a percentile sits in an extreme band (>= high or <= low). */
export function extremeBands(
  history: readonly CotHistoryRow[],
  field: "commercial_net_pctl" | "speculative_net_pctl",
  low = PERCENTILE_EXTREME_LOW,
  high = PERCENTILE_EXTREME_HIGH,
): TsBand[] {
  const bands: TsBand[] = [];
  let run: { from: number; to: number; side: "high" | "low" } | null = null;
  const flush = () => {
    if (run) {
      bands.push({
        from: run.from,
        to: run.to,
        label: run.side === "high" ? "extreme long" : "extreme short",
      });
      run = null;
    }
  };
  for (const row of history) {
    const pct = finiteOrNull(row[field]);
    const t = dateToMs(row.date);
    if (pct == null || t == null) {
      flush();
      continue;
    }
    const side: "high" | "low" | null = pct >= high ? "high" : pct <= low ? "low" : null;
    if (side == null) {
      flush();
      continue;
    }
    if (run && run.side === side) {
      run.to = t;
    } else {
      flush();
      run = { from: t, to: t, side };
    }
  }
  flush();
  return bands;
}

/** The last `count` finite percentile values, oldest first, for a sparkline. */
export function percentileTrend(
  history: readonly CotHistoryRow[],
  field: keyof CotHistoryRow,
  count = 52,
): number[] {
  const values: number[] = [];
  for (const row of history) {
    const v = finiteOrNull(row[field]);
    if (v != null) values.push(v);
  }
  return values.slice(-count);
}

/** Newest-first rows for the report table. */
export function reportRows(history: readonly CotHistoryRow[]): CotHistoryRow[] {
  return [...history].reverse();
}

export const CSV_HEADER = [
  "date",
  "open_interest",
  "open_interest_chg",
  "commercial_long",
  "commercial_short",
  "commercial_net",
  "commercial_net_chg",
  "speculative_long",
  "speculative_short",
  "speculative_net",
  "speculative_net_chg",
  "nonreportable_net",
  "spread",
  "commercial_net_pctl",
  "speculative_net_pctl",
  "open_interest_pctl",
] as const satisfies readonly (keyof CotHistoryRow)[];

/** CSV table rows for export, chronological, nulls left blank. */
export function csvRows(history: readonly CotHistoryRow[]): (number | string | null)[][] {
  return history.map((row) => CSV_HEADER.map((key) => row[key] ?? null));
}

/** Tone for a positioning read: contrarian and trend biases both read as directional. */
export function readTone(read: { reading: string }): "positive" | "negative" | "neutral" {
  if (/bullish/.test(read.reading)) return "positive";
  if (/bearish/.test(read.reading)) return "negative";
  return "neutral";
}

/** Percentile with one decimal, or an em dash when it is not computed. */
export function formatPercentile(p: number | null | undefined): string {
  return typeof p === "number" && Number.isFinite(p) ? `${p.toFixed(1)}` : "—";
}

/** Signed weekly change with a sign, or an em dash when the change is unknown. */
export function formatChange(v: number | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  const rounded = Math.round(v);
  return `${rounded > 0 ? "+" : ""}${rounded.toLocaleString("en-US")}`;
}

/** Whole-number contracts with grouping, or an em dash for a gap. */
export function formatContracts(v: number | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  return Math.round(v).toLocaleString("en-US");
}
