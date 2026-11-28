/**
 * showMe viz kit — pure maths for matrix heatmaps.
 *
 * Builders turn raw series into the matrices a heatmap draws (monthly and
 * yearly return calendars, correlation matrices), resolve the colour domain,
 * map values to colours and lay the cells out on the canvas. No DOM, so
 * every rule here is unit-tested. A missing value is always a gap (null),
 * never a zero.
 */
import { isFiniteNumber } from "./format";
import { divergingColor, sequentialColor, type VizTheme } from "./theme";
import { extent } from "./ticks";

export type HeatScale = "diverging" | "sequential";
export type CellLabelMode = "auto" | "always" | "never";

export interface HeatDomain {
  min: number;
  max: number;
}

export interface ValueFormat {
  /** Appended to every printed value ("%", "bp"). */
  suffix?: string;
  /** Applied before printing (100 turns a ratio into a percent). */
  multiplier?: number;
  /** Fraction digits, 0..6. Defaults to 2. */
  decimals?: number;
  /** Prefix positive values with "+". */
  signed?: boolean;
}

export interface TimedValue {
  /** Epoch ms (or epoch seconds / ISO-like numbers; callers normalise first). */
  t: number;
  v: number | null;
}

export interface Matrix {
  rows: string[];
  cols: string[];
  values: (number | null)[][];
}

export interface CorrelationSeries {
  id: string;
  points: readonly TimedValue[];
}

export interface CorrelationMatrix {
  labels: string[];
  values: (number | null)[][];
}

export const MONTH_LABELS: readonly string[] = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
export const YEAR_COLUMN = "Year";
/** Fewest overlapping observations a correlation may be computed from. */
export const MIN_CORRELATION_OVERLAP = 3;
/** Calendar rows kept for a return grid (the most recent years win). */
const MAX_YEAR_ROWS = 150;
/** Gap, in px, drawn before a column marked as emphasised (e.g. a Year total). */
export const COLUMN_SEPARATOR_PX = 8;

/** Coerce anything that is not a finite number to a gap. */
export function finiteOrNull(v: unknown): number | null {
  return isFiniteNumber(v) ? v : null;
}

/** Rectangular, finite copy of a matrix: missing or non-finite cells become null. */
export function normalizeGrid(
  rows: readonly string[],
  cols: readonly string[],
  values: readonly (readonly (number | null | undefined)[])[],
): (number | null)[][] {
  return rows.map((_, r) => cols.map((_, c) => finiteOrNull(values[r]?.[c])));
}

function monthIndex(t: number): number {
  const d = new Date(t);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
}

function sortedValid(points: readonly TimedValue[]): { t: number; v: number }[] {
  const out: { t: number; v: number }[] = [];
  for (const p of points) {
    if (!isFiniteNumber(p.t) || !isFiniteNumber(p.v)) continue;
    out.push({ t: p.t, v: p.v });
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * Calendar of monthly returns: one row per year (ascending), columns Jan..Dec
 * plus "Year". Equity input: a month's return is its last level over the
 * previous month's last level, so a month whose predecessor has no data is a
 * gap. Returns input: daily or periodic returns are compounded inside each
 * month. "Year" compounds the months of that year that have a return, so a
 * partial year is a year-to-date figure. All values are ratios (0.0123 = 1.23%).
 */
export function monthlyReturnsMatrix(points: readonly TimedValue[], input: "equity" | "returns"): Matrix {
  const cols = [...MONTH_LABELS, YEAR_COLUMN];
  const valid = sortedValid(points);
  if (valid.length === 0) return { rows: [], cols, values: [] };

  const monthReturn = new Map<number, number>();
  if (input === "equity") {
    const level = new Map<number, number>();
    for (const p of valid) level.set(monthIndex(p.t), p.v); // ascending, so the last write is the month end
    for (const [idx, end] of level) {
      const prev = level.get(idx - 1);
      // A ratio needs a positive predecessor; a negative level is not an equity value.
      if (prev !== undefined && prev > 0 && end >= 0) monthReturn.set(idx, end / prev - 1);
    }
  } else {
    const growth = new Map<number, number>();
    const invalid = new Set<number>();
    for (const p of valid) {
      const idx = monthIndex(p.t);
      // A simple return at or below -100% is impossible: the month cannot be attributed, so it is a gap.
      if (p.v <= -1) {
        invalid.add(idx);
        continue;
      }
      growth.set(idx, (growth.get(idx) ?? 1) * (1 + p.v));
    }
    for (const [idx, g] of growth) if (!invalid.has(idx)) monthReturn.set(idx, g - 1);
  }

  const firstYear = Math.floor(monthIndex(valid[0].t) / 12);
  const lastYear = Math.floor(monthIndex(valid[valid.length - 1].t) / 12);
  const start = Math.max(firstYear, lastYear - MAX_YEAR_ROWS + 1);
  const rows: string[] = [];
  const values: (number | null)[][] = [];
  for (let y = start; y <= lastYear; y++) {
    const row: (number | null)[] = [];
    let compounded = 1;
    let any = false;
    for (let m = 0; m < 12; m++) {
      const r = monthReturn.get(y * 12 + m);
      row.push(r ?? null);
      if (r !== undefined) {
        compounded *= 1 + r;
        any = true;
      }
    }
    row.push(any ? compounded - 1 : null);
    rows.push(String(y));
    values.push(row);
  }
  return { rows, cols, values };
}

/**
 * Per-timestamp returns of one series. Returns are used as given. Prices give
 * a return only between two directly adjacent observations: a missing price
 * breaks the chain, so no return is stretched across a gap and labelled as one period.
 */
function returnsByTime(points: readonly TimedValue[], input: "prices" | "returns"): Map<number, number> {
  const out = new Map<number, number>();
  if (input === "returns") {
    for (const p of sortedValid(points)) if (p.v > -1) out.set(p.t, p.v);
    return out;
  }
  const ordered = points.filter((p) => isFiniteNumber(p.t)).sort((a, b) => a.t - b.t);
  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1].v;
    const cur = ordered[i].v;
    if (!isFiniteNumber(prev) || !isFiniteNumber(cur) || prev <= 0) continue;
    out.set(ordered[i].t, cur / prev - 1);
  }
  return out;
}

/** Pearson correlation; null when fewer than MIN_CORRELATION_OVERLAP pairs or a side is constant. */
export function pearson(xs: readonly number[], ys: readonly number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < MIN_CORRELATION_OVERLAP) return null;
  // Exact test for a constant side: rounding in the mean would otherwise leave a tiny, meaningless variance.
  const constant = (a: readonly number[]) => a.slice(0, n).every((x) => x === a[0]);
  if (constant(xs) || constant(ys)) return null;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i];
    my += ys[i];
  }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  const denom = Math.sqrt(sxx * syy);
  if (!(denom > 0) || !Number.isFinite(denom)) return null;
  return Math.max(-1, Math.min(1, sxy / denom));
}

/**
 * Pearson correlation matrix of return series. Returns are aligned by exact
 * timestamp and each pair uses only the timestamps both series have (pairwise
 * complete). Diagonal is 1; a pair with too little overlap or no variance is null.
 */
export function correlationMatrix(
  series: readonly CorrelationSeries[],
  input: "prices" | "returns",
): CorrelationMatrix {
  const n = series.length;
  const maps = series.map((s) => returnsByTime(s.points, input));
  const values: (number | null)[][] = Array.from({ length: n }, () => new Array<number | null>(n).fill(null));
  for (let i = 0; i < n; i++) {
    values[i][i] = 1;
    for (let j = i + 1; j < n; j++) {
      const xs: number[] = [];
      const ys: number[] = [];
      const other = maps[j];
      for (const [t, x] of maps[i]) {
        const y = other.get(t);
        if (y === undefined) continue;
        xs.push(x);
        ys.push(y);
      }
      const r = pearson(xs, ys);
      values[i][j] = r;
      values[j][i] = r;
    }
  }
  return { labels: series.map((s) => s.id), values };
}

/**
 * Colour domain for a set of values. A given finite domain wins. Diverging is
 * symmetric around zero by the largest magnitude. Sequential spans the data
 * (padded when flat). Returns null when there is no finite value.
 */
export function heatDomain(
  values: Iterable<number | null | undefined>,
  scale: HeatScale,
  domain?: HeatDomain,
): HeatDomain | null {
  if (domain && isFiniteNumber(domain.min) && isFiniteNumber(domain.max) && domain.max > domain.min) {
    return { min: domain.min, max: domain.max };
  }
  const ext = extent(values);
  if (!ext) return null;
  if (scale === "diverging") {
    const m = Math.max(Math.abs(ext.min), Math.abs(ext.max));
    return m > 0 ? { min: -m, max: m } : { min: -1, max: 1 };
  }
  if (ext.max > ext.min) return ext;
  const pad = ext.min === 0 ? 1 : Math.abs(ext.min) * 0.05;
  return { min: ext.min - pad, max: ext.max + pad };
}

/**
 * Cell colour. Diverging: negatives scale to the theme's negative colour by
 * v / domain.min, positives to the positive colour by v / domain.max, so an
 * asymmetric domain still keeps zero neutral. Sequential: the viridis ramp
 * across the domain. Non-finite values return "transparent".
 */
export function heatColor(
  v: number | null | undefined,
  scale: HeatScale,
  domain: HeatDomain,
  theme: Pick<VizTheme, "positive" | "negative">,
): string {
  if (!isFiniteNumber(v)) return "transparent";
  if (scale === "diverging") {
    let t = 0;
    if (v < 0) t = domain.min < 0 ? v / -domain.min : 0;
    else t = domain.max > 0 ? v / domain.max : 0;
    return divergingColor(Math.max(-1, Math.min(1, t)), theme);
  }
  const span = domain.max - domain.min;
  return sequentialColor(span > 0 ? (v - domain.min) / span : 0.5);
}

/** Printed value: multiplier, fixed decimals, optional sign and suffix. Gaps print "—". */
export function formatHeatValue(v: number | null | undefined, fmt: ValueFormat = {}): string {
  if (!isFiniteNumber(v)) return "—";
  const decimals = Math.max(0, Math.min(6, Math.round(fmt.decimals ?? 2)));
  const scaled = Number((v * (fmt.multiplier ?? 1)).toFixed(decimals));
  const shown = scaled === 0 ? 0 : scaled; // no "-0.00"
  const text = shown.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  const sign = fmt.signed && shown > 0 ? "+" : "";
  return `${sign}${text}${fmt.suffix ?? ""}`;
}

/** Rough text width in px for a monospace label at `px` font size (used before measuring). */
export function estimateTextWidth(text: string, px = 10): number {
  return text.length * px * 0.62;
}

/** Every `stride`-th label so that neighbouring labels keep at least `minPx` apart. */
export function labelStride(pxPerItem: number, minPx: number): number {
  if (!(pxPerItem > 0)) return 1;
  return Math.max(1, Math.ceil(minPx / pxPerItem));
}

/** Whether a cell prints its value: "auto" only when the text fits the cell. */
export function showCellLabels(
  mode: CellLabelMode,
  cellW: number,
  cellH: number,
  labelWidth: number,
): boolean {
  if (mode === "always") return true;
  if (mode === "never") return false;
  return cellW >= Math.max(28, labelWidth + 6) && cellH >= 14;
}

export interface HeatGeometry {
  rows: number;
  cols: number;
  /** Left edge of the grid (row labels sit in the gutter before it). */
  left: number;
  /** Top edge of the grid (column labels sit above it). */
  top: number;
  cellW: number;
  cellH: number;
  /** Left edge of each column; emphasised columns sit after a separator gap. */
  colX: number[];
  /** Right and bottom edges of the drawn grid. */
  right: number;
  bottom: number;
}

export interface HeatGeometryOptions {
  rowLabelWidth?: number;
  colLabelHeight?: number;
  /** Per column: draw a separator before it (index 0 is ignored). */
  gapBefore?: readonly boolean[];
}

/** Cell layout for a canvas of `size`. Cells fill the space and never drop below 1px. */
export function heatGeometry(
  size: { width: number; height: number },
  rows: number,
  cols: number,
  opts: HeatGeometryOptions = {},
): HeatGeometry {
  const left = Math.min(180, Math.max(12, Math.ceil(opts.rowLabelWidth ?? 0) + 10));
  const top = opts.colLabelHeight ?? 18;
  const right = 6;
  const bottom = 6;
  const gaps = opts.gapBefore ?? [];
  let separators = 0;
  for (let c = 1; c < cols; c++) if (gaps[c]) separators++;
  const availW = size.width - left - right - separators * COLUMN_SEPARATOR_PX;
  const availH = size.height - top - bottom;
  const cellW = cols > 0 ? Math.max(1, Math.floor(availW / cols)) : 0;
  const cellH = rows > 0 ? Math.max(1, Math.floor(availH / rows)) : 0;
  const colX: number[] = [];
  let x = left;
  for (let c = 0; c < cols; c++) {
    if (c > 0 && gaps[c]) x += COLUMN_SEPARATOR_PX;
    colX.push(x);
    x += cellW;
  }
  return {
    rows,
    cols,
    left,
    top,
    cellW,
    cellH,
    colX,
    right: cols > 0 ? colX[cols - 1] + cellW : left,
    bottom: top + rows * cellH,
  };
}

/** Cell under a canvas point, or null in gutters, separators and outside the grid. */
export function heatCellAt(geo: HeatGeometry, px: number, py: number): { r: number; c: number } | null {
  if (geo.cellW <= 0 || geo.cellH <= 0) return null;
  if (py < geo.top || py >= geo.bottom || px < geo.left || px >= geo.right) return null;
  const r = Math.floor((py - geo.top) / geo.cellH);
  if (r < 0 || r >= geo.rows) return null;
  for (let c = 0; c < geo.colX.length; c++) {
    const x0 = geo.colX[c];
    if (px >= x0 && px < x0 + geo.cellW) return { r, c };
  }
  return null;
}
