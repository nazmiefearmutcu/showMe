/**
 * ECST — pure data model behind the economic statistics pane.
 *
 * Everything here is DOM-free and tested directly: latest / change / year-on-year /
 * five-year statistics, the chart series (main, single compare, overlays) with the
 * axis each one sits on, recession bands, and the merged observation table used for
 * CSV export. Gaps stay gaps: a missing value is null, never zero, and no statistic
 * is computed across a missing latest value.
 */
import type { TsBand, TsPoint, TsSeries } from "@/viz";

export const DAY_MS = 86_400_000;
/** A prior-year observation must sit this close to the same calendar date. */
const YOY_TOLERANCE_MS = 10 * DAY_MS;

/** One observation as the chart and the table see it. */
export interface ObsPoint {
  date: string;
  value: number | null;
}

export interface EcstLatest {
  date: string;
  value: number;
}

export interface EcstStats {
  latest: EcstLatest | null;
  prev: EcstLatest | null;
  /** latest - previous observation. */
  change: number | null;
  /** change as a percent of the previous value's magnitude. */
  changePct: number | null;
  /** Percent change against the observation one calendar year earlier. */
  yoy: number | null;
  /** The prior-year date the y/y value was taken against. */
  yoyBase: string | null;
  min5y: number | null;
  max5y: number | null;
  /** Share (0-100) of the last five years' observations at or below the latest value. */
  pct5y: number | null;
  /** Observations inside the five-year window. */
  n5y: number;
}

export function numeric(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const n = Number(value.replace(/[%,]/g, ""));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Epoch ms of a "YYYY-MM-DD" date at UTC midnight (null when unreadable). */
export function dateMs(date: string | null | undefined): number | null {
  if (!date) return null;
  const t = Date.parse(`${date.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(t) ? t : null;
}

export function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function yearsBefore(ms: number, years: number): number {
  const d = new Date(ms);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return d.getTime();
}

interface Valid {
  date: string;
  t: number;
  value: number;
}

/** Observations with a usable date and value, oldest first. */
function validObs(obs: readonly ObsPoint[]): Valid[] {
  const out: Valid[] = [];
  for (const o of obs) {
    const t = dateMs(o.date);
    const v = numeric(o.value);
    if (t == null || v == null) continue;
    out.push({ date: o.date.slice(0, 10), t, value: v });
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * Headline statistics for the stat cards.
 *
 * `yoyMeaningful` is false when the series is already a year-over-year transform: the
 * y/y card then says so instead of taking a y/y of a y/y.
 */
export function computeStats(
  obs: readonly ObsPoint[],
  options: { yoyMeaningful?: boolean } = {},
): EcstStats {
  const valid = validObs(obs);
  const empty: EcstStats = {
    latest: null,
    prev: null,
    change: null,
    changePct: null,
    yoy: null,
    yoyBase: null,
    min5y: null,
    max5y: null,
    pct5y: null,
    n5y: 0,
  };
  if (valid.length === 0) return empty;

  const last = valid[valid.length - 1];
  const latest: EcstLatest = { date: last.date, value: last.value };
  const prevPoint = valid.length >= 2 ? valid[valid.length - 2] : null;
  const prev: EcstLatest | null = prevPoint
    ? { date: prevPoint.date, value: prevPoint.value }
    : null;
  const change = prev ? latest.value - prev.value : null;
  const changePct =
    prev && prev.value !== 0 ? (change! / Math.abs(prev.value)) * 100 : null;

  let yoy: number | null = null;
  let yoyBase: string | null = null;
  if (options.yoyMeaningful !== false) {
    const target = yearsBefore(last.t, 1);
    let best: Valid | null = null;
    for (const p of valid) {
      if (p.t >= last.t) continue;
      const gap = Math.abs(p.t - target);
      if (gap > YOY_TOLERANCE_MS) continue;
      if (!best || gap < Math.abs(best.t - target)) best = p;
    }
    if (best && best.value !== 0) {
      yoy = (latest.value / best.value - 1) * 100;
      yoyBase = best.date;
    }
  }

  const windowStart = yearsBefore(last.t, 5);
  const window5 = valid.filter((p) => p.t >= windowStart);
  let min5y: number | null = null;
  let max5y: number | null = null;
  let pct5y: number | null = null;
  if (window5.length > 0) {
    min5y = Math.min(...window5.map((p) => p.value));
    max5y = Math.max(...window5.map((p) => p.value));
    if (window5.length >= 2) {
      const atOrBelow = window5.filter((p) => p.value <= latest.value).length;
      pct5y = (atOrBelow / window5.length) * 100;
    }
  }

  return {
    latest,
    prev,
    change,
    changePct,
    yoy,
    yoyBase,
    min5y,
    max5y,
    pct5y,
    n5y: window5.length,
  };
}

/** Rows to chart points: a missing or unreadable value stays null (a gap). */
export function toPoints(
  rows: readonly { date?: string | null; value: unknown }[],
): TsPoint[] {
  const out: TsPoint[] = [];
  for (const r of rows) {
    const t = dateMs(r.date ?? null);
    if (t == null) continue;
    out.push({ t, v: numeric(r.value) });
  }
  return out;
}

export interface ChartInput {
  main: { id: string; label: string; unit: string; rows: readonly ObsPoint[] };
  /** The single `compare_with` series, read from each row's compare_value. */
  compareWith?: {
    id: string;
    label: string;
    unit: string;
    rows: readonly { date: string; compare_value?: unknown }[];
  } | null;
  /** Extra overlay series from `compare_series`, already filtered to readable ones. */
  overlays: readonly {
    id: string;
    label: string;
    unit: string;
    rows: readonly { date: string; value: unknown }[];
  }[];
}

/**
 * Chart series in plotting order. A series whose unit matches the main series shares
 * the left axis; any other series (a different unit, or an unknown one) gets the right
 * axis. An unknown unit is never assumed to match the main series' scale.
 */
export function buildChartSeries(input: ChartInput): TsSeries[] {
  const mainUnit = input.main.unit;
  const axisFor = (unit: string): "left" | "right" =>
    unit && unit === mainUnit ? "left" : "right";
  const out: TsSeries[] = [
    {
      id: input.main.id,
      label: input.main.label,
      points: toPoints(input.main.rows),
      kind: "line",
      axis: "left",
      unit: input.main.unit || undefined,
    },
  ];
  if (input.compareWith) {
    out.push({
      id: input.compareWith.id,
      label: input.compareWith.label,
      points: toPoints(
        input.compareWith.rows.map((r) => ({ date: r.date, value: r.compare_value })),
      ),
      kind: "line",
      axis: axisFor(input.compareWith.unit),
      dashed: true,
      unit: input.compareWith.unit || undefined,
    });
  }
  for (const o of input.overlays) {
    out.push({
      id: o.id,
      label: o.label,
      points: toPoints(o.rows),
      kind: "line",
      axis: axisFor(o.unit),
      unit: o.unit || undefined,
    });
  }
  return out;
}

/**
 * Default normalisation for the chart.
 *
 * The kit draws only two value axes. Levels stay exact (tooltips show the observed
 * value) while at most one series sits on the right axis. When two or more series sit
 * on the right axis they can have different scales, so the default rebases to 100
 * (index: first value of each series in view). The header switch can still show levels.
 */
export { chooseNormalize } from "./series-overlays";

/**
 * Recession bands for the chart. A period runs from the first day of its first month
 * to the last day of its last month, so the band reaches one day past `end`.
 */
export function recessionBands(
  periods: readonly { start: string; end: string }[] | null | undefined,
): TsBand[] {
  if (!periods) return [];
  const out: TsBand[] = [];
  for (const p of periods) {
    const from = dateMs(p.start);
    const to = dateMs(p.end);
    if (from == null || to == null || to < from) continue;
    out.push({ from, to: to + DAY_MS, label: "Recession" });
  }
  return out;
}

export interface LastRecession {
  /**
   * Year-month of the NBER peak: the month before the first recession month of the latest
   * period (the expansion ends at the peak, and the recession begins the month after).
   */
  peak: string;
  /**
   * Year-month of the NBER trough: the last recession month of the latest period (USREC
   * flags the trough month itself). Null when that period still runs into the latest USREC
   * month, which means the recession has no trough yet.
   */
  trough: string | null;
}

/** The year-month one calendar month before the given `YYYY-MM...` month, as `YYYY-MM`. */
function previousYearMonth(yearMonth: string): string {
  const year = Number(yearMonth.slice(0, 4));
  const month = Number(yearMonth.slice(5, 7));
  const index = year * 12 + (month - 1) - 1;
  const prevYear = Math.floor(index / 12);
  const prevMonth = (index % 12) + 1;
  return `${prevYear}-${String(prevMonth).padStart(2, "0")}`;
}

/**
 * The most recent recession period, as NBER-style year-month labels. The latest period is
 * the one with the latest start among the readable periods. A USREC run starts in the
 * first recession month, so the NBER peak is the month before it; the trough is the run's
 * last month. Returns null when no period is readable.
 */
export function lastRecession(
  periods: readonly { start: string; end: string }[] | null | undefined,
  asOf?: string | null,
): LastRecession | null {
  if (!periods) return null;
  let latest: { start: string; end: string; from: number } | null = null;
  for (const p of periods) {
    const from = dateMs(p.start);
    const to = dateMs(p.end);
    if (from == null || to == null || to < from) continue;
    if (latest == null || from > latest.from) latest = { start: p.start, end: p.end, from };
  }
  if (latest == null) return null;
  // A run that still reaches the latest USREC month has no trough yet: it is ongoing.
  const ongoing = asOf != null && latest.end.slice(0, 7) === asOf.slice(0, 7);
  return {
    peak: previousYearMonth(latest.start.slice(0, 7)),
    trough: ongoing ? null : latest.end.slice(0, 7),
  };
}

/**
 * Merged table for CSV export: one row per date seen in any series, one column per
 * series. A date a series did not observe is an empty cell, never a zero. Values are
 * the raw series values, not the normalised view.
 */
export function exportTable(series: readonly TsSeries[]): {
  header: string[];
  rows: (string | number | null)[][];
} {
  const times = new Set<number>();
  const lookups = series.map((s) => {
    const byT = new Map<number, number | null>();
    for (const p of s.points) {
      times.add(p.t);
      byT.set(p.t, p.v);
    }
    return byT;
  });
  const sorted = [...times].sort((a, b) => a - b);
  const rows = sorted.map((t) => [isoDate(t), ...lookups.map((m) => m.get(t) ?? null)]);
  return { header: ["date", ...series.map((s) => s.label)], rows };
}
