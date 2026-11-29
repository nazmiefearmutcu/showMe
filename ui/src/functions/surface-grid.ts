/**
 * Pure helpers for the GC3D surface: grid assembly for the shared SurfaceView,
 * distribution metrics over finite cells, long-format CSV rows and spread
 * tracks. No DOM and no React here.
 *
 * Honesty: a missing observation is a gap (null in the grid, counted as
 * excluded in the metrics), never a zero. Nothing is interpolated.
 */
import type { SurfaceData } from "@/viz";

export type GC3DDataset = "nominal" | "real" | "breakeven" | "forward";

export const GC3D_DATASETS: ReadonlyArray<{
  value: GC3DDataset;
  label: string;
  title: string;
}> = [
  { value: "nominal", label: "Nominal", title: "Treasury par yields (FRED DGS*)" },
  { value: "real", label: "Real", title: "TIPS real yields (FRED DFII*, 5Y to 30Y)" },
  {
    value: "breakeven",
    label: "Breakeven",
    title: "Nominal minus real per tenor (FRED DGS* minus DFII*)",
  },
  {
    value: "forward",
    label: "Forward",
    title: "Simple forwards between consecutive tenors, derived from FRED par yields",
  },
];

export interface SurfacePoint {
  date?: string;
  tenor?: string;
  tenor_years?: number;
  value?: number;
  yield?: number;
}

export interface GridMetrics {
  /** Cells in the shown grid (rows x columns). */
  total: number;
  /** Finite cells that feed the statistics. */
  count: number;
  /** Cells left out: gaps and any non-finite value. */
  excluded: number;
  min: number | null;
  max: number | null;
  mean: number | null;
  median: number | null;
  /** Sample standard deviation (n - 1). */
  std: number | null;
  /** Population skewness m3 / m2^1.5. */
  skew: number | null;
  /** Population excess kurtosis m4 / m2^2 - 3. */
  kurtosis: number | null;
}

const DAY_MS = 86_400_000;

/** The metric of a point: `value`, falling back to the legacy `yield` field. */
export function pointValue(point: SurfacePoint): number | null {
  if (typeof point.value === "number" && Number.isFinite(point.value)) return point.value;
  if (typeof point.yield === "number" && Number.isFinite(point.yield)) return point.yield;
  return null;
}

export function datasetUnit(dataset: GC3DDataset): string {
  return dataset === "breakeven" ? "pp" : "%";
}

/** Numeric day index for a YYYY-MM-DD date (0 when unparseable). */
function dayIndex(date: string): number {
  const ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.floor(ms / DAY_MS) : 0;
}

/**
 * Assemble the shared SurfaceData grid: rows are dates (ascending), columns are
 * tenors ordered by maturity (or forward midpoint). Missing cells stay null.
 */
export function buildSurfaceData(
  surface: SurfacePoint[],
  dataset: GC3DDataset,
): SurfaceData | null {
  const years = new Map<string, number>();
  const values = new Map<string, number>();
  const dates = new Set<string>();
  for (const p of surface) {
    if (!p.date || !p.tenor) continue;
    const value = pointValue(p);
    if (value == null) continue;
    if (!years.has(p.tenor)) {
      years.set(p.tenor, typeof p.tenor_years === "number" ? p.tenor_years : 0);
    }
    values.set(`${p.date}|${p.tenor}`, value);
    dates.add(p.date);
  }
  const tenors = [...years.keys()].sort(
    (a, b) => (years.get(a) ?? 0) - (years.get(b) ?? 0),
  );
  const rowDates = [...dates].sort();
  if (tenors.length === 0 || rowDates.length === 0) return null;

  const unit = datasetUnit(dataset);
  return {
    x: tenors.map((t) => years.get(t) ?? 0),
    y: rowDates.map(dayIndex),
    z: rowDates.map((d) => tenors.map((t) => values.get(`${d}|${t}`) ?? null)),
    xLabel: dataset === "forward" ? "Forward period" : "Tenor",
    yLabel: "Date",
    zLabel: `${GC3D_DATASETS.find((d) => d.value === dataset)?.label ?? dataset} (${unit})`,
    xTickLabels: tenors,
    yTickLabels: rowDates,
    zFormat: { suffix: unit === "pp" ? " pp" : "%", decimals: 3 },
  };
}

/** Summary statistics over the finite cells of a grid; gaps are excluded and counted. */
export function gridMetrics(z: (number | null)[][]): GridMetrics {
  let total = 0;
  const finite: number[] = [];
  for (const row of z) {
    for (const cell of row) {
      total += 1;
      if (typeof cell === "number" && Number.isFinite(cell)) finite.push(cell);
    }
  }
  const count = finite.length;
  const base = { total, count, excluded: total - count };
  if (count === 0) {
    return {
      ...base,
      min: null,
      max: null,
      mean: null,
      median: null,
      std: null,
      skew: null,
      kurtosis: null,
    };
  }
  const sorted = [...finite].sort((a, b) => a - b);
  const mean = finite.reduce((s, v) => s + v, 0) / count;
  const mid = Math.floor(count / 2);
  const median = count % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const v of finite) {
    const d = v - mean;
    m2 += d * d;
    m3 += d * d * d;
    m4 += d * d * d * d;
  }
  m2 /= count;
  m3 /= count;
  m4 /= count;
  const sampleVar = count > 1 ? (m2 * count) / (count - 1) : null;
  return {
    ...base,
    min: sorted[0],
    max: sorted[count - 1],
    mean,
    median,
    std: sampleVar == null ? null : Math.sqrt(sampleVar),
    skew: m2 > 0 ? m3 / Math.pow(m2, 1.5) : null,
    kurtosis: m2 > 0 ? m4 / (m2 * m2) - 3 : null,
  };
}

export interface LongCsv {
  header: string[];
  rows: (string | number)[][];
}

/** Long format: one row per observed cell (date, tenor, tenor_years, value, units). */
export function longCsv(surface: SurfacePoint[], dataset: GC3DDataset): LongCsv {
  const unit = datasetUnit(dataset);
  const rows: (string | number)[][] = [];
  for (const p of [...surface].sort((a, b) =>
    (a.date ?? "") < (b.date ?? "")
      ? -1
      : (a.date ?? "") > (b.date ?? "")
        ? 1
        : (a.tenor_years ?? 0) - (b.tenor_years ?? 0),
  )) {
    const value = pointValue(p);
    if (!p.date || !p.tenor || value == null) continue;
    rows.push([p.date, p.tenor, p.tenor_years ?? "", value, unit]);
  }
  return { header: ["date", "tenor", "tenor_years", "value", "units"], rows };
}

export interface TrackPoint {
  date: string;
  value: number;
}

/** Per-date spread longTenor minus shortTenor; dates missing either leg are skipped. */
export function spreadTrack(
  surface: SurfacePoint[],
  longTenor: string,
  shortTenor: string,
): TrackPoint[] {
  const byDate = new Map<string, Map<string, number>>();
  for (const p of surface) {
    const value = pointValue(p);
    if (!p.date || !p.tenor || value == null) continue;
    let row = byDate.get(p.date);
    if (!row) {
      row = new Map<string, number>();
      byDate.set(p.date, row);
    }
    row.set(p.tenor, value);
  }
  const out: TrackPoint[] = [];
  for (const [date, row] of byDate) {
    const long = row.get(longTenor);
    const short = row.get(shortTenor);
    if (long == null || short == null) continue;
    out.push({ date, value: long - short });
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** Per-tenor track of the dataset metric over the dates it is observed. */
export function tenorTrack(surface: SurfacePoint[], tenor: string): TrackPoint[] {
  const out: TrackPoint[] = [];
  for (const p of surface) {
    const value = pointValue(p);
    if (p.tenor === tenor && p.date && value != null) out.push({ date: p.date, value });
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** Look-back presets in calendar days. */
export const LOOKBACK_PRESETS = [
  { value: 30, label: "1M" },
  { value: 90, label: "3M" },
  { value: 180, label: "6M" },
  { value: 365, label: "1Y" },
  { value: 730, label: "2Y" },
  { value: 1825, label: "5Y" },
] as const;

export const LOOKBACK_IDS: number[] = LOOKBACK_PRESETS.map((o) => o.value);
