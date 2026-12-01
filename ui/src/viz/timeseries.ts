/**
 * showMe viz kit — pure maths behind TimeSeriesChart.
 *
 * Gaps are first-class: a null or non-finite value stays a gap (it breaks a
 * line, is skipped by every extent, and reads "—" in a tooltip) and is never
 * coerced to zero. Everything here is DOM-free so it can be tested exactly.
 */
import { formatCompact, isFiniteNumber, unitFor, type UnitScale } from "./format";
import { niceDomain, type Domain } from "./ticks";

export interface TsPoint {
  /** Epoch milliseconds. */
  t: number;
  /** Value, or null for a gap. */
  v: number | null;
}

export interface TsSeries {
  id: string;
  label: string;
  points: TsPoint[];
  color?: string;
  kind?: "line" | "area" | "step" | "bar" | "scatter";
  axis?: "left" | "right";
  dashed?: boolean;
  width?: number;
  hidden?: boolean;
  /**
   * Shade the area between this series and the visible series with this id, over the
   * time stamps both share (a fan band). The pair's own lines are still drawn.
   */
  fillTo?: string;
  /** The series' own unit as the provider states it ("USD", "%", "Millions of USD"). Shown on the axis and tooltip. */
  unit?: string;
  /** Provider name for the tooltip's source line ("FRED", "DBnomics"). */
  source?: string;
}

/** Shaded span behind the data (recessions, stress periods). */
export interface TsBand {
  from: number;
  to: number;
  label?: string;
  color?: string;
}

export interface TsRefLine {
  value: number;
  label?: string;
  color?: string;
  axis?: "left" | "right";
}

/** Vertical event marker (earnings, rate decisions). */
export interface TsMarker {
  t: number;
  label: string;
  color?: string;
}

export interface TsValueFormat {
  suffix?: string;
  multiplier?: number;
  decimals?: number;
}

export type TsNormalize = "none" | "percent" | "index100";
export type TsKind = NonNullable<TsSeries["kind"]>;
export type TsPreset = "1M" | "3M" | "YTD" | "1Y" | "5Y" | "ALL";

/** Visible x window in epoch ms. */
export interface TsRange {
  t0: number;
  t1: number;
}

export interface PaneDomain {
  domain: Domain;
  /** True when the domain is drawn on a log scale. */
  log: boolean;
}

const DAY_MS = 86_400_000;
const PRESET_MONTHS: Record<Exclude<TsPreset, "YTD" | "ALL">, number> = {
  "1M": 1,
  "3M": 3,
  "1Y": 12,
  "5Y": 60,
};

export function isPlottable(v: unknown): v is number {
  return isFiniteNumber(v);
}

/** Drop points with unusable times, make non-finite values gaps, sort by time. */
export function cleanPoints(points: readonly TsPoint[]): TsPoint[] {
  const out: TsPoint[] = [];
  for (const p of points) {
    if (!isFiniteNumber(p.t)) continue;
    out.push({ t: p.t, v: isPlottable(p.v) ? p.v : null });
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * Rebase a clean series. "percent" gives % change from the first finite value,
 * "index100" rebases that value to 100. The change is measured against the
 * magnitude of the base, so a negative base (a loss-making line) still rises
 * when its value rises. A zero or missing base yields gaps rather than invented numbers.
 */
export function normalizeSeries(points: readonly TsPoint[], mode: TsNormalize): TsPoint[] {
  if (mode === "none") return points.map((p) => ({ t: p.t, v: isPlottable(p.v) ? p.v : null }));
  const base = points.find((p) => isPlottable(p.v))?.v;
  if (!isPlottable(base) || base === 0) return points.map((p) => ({ t: p.t, v: null }));
  return points.map((p) => {
    if (!isPlottable(p.v)) return { t: p.t, v: null };
    // Percent change divides by |base| so the sign follows the move; the index is a plain ratio to base.
    return { t: p.t, v: mode === "percent" ? ((p.v - base) / Math.abs(base)) * 100 : (p.v / base) * 100 };
  });
}

/** Time extent of the finite values across all lists (null when there are none). */
export function dataBounds(lists: readonly (readonly TsPoint[])[]): TsRange | null {
  let t0 = Number.POSITIVE_INFINITY;
  let t1 = Number.NEGATIVE_INFINITY;
  for (const pts of lists) {
    for (const p of pts) {
      if (!isPlottable(p.v)) continue;
      if (p.t < t0) t0 = p.t;
      if (p.t > t1) t1 = p.t;
    }
  }
  if (!Number.isFinite(t0) || !Number.isFinite(t1)) return null;
  if (t1 - t0 < 1) {
    t0 -= DAY_MS / 2;
    t1 += DAY_MS / 2;
  }
  return { t0, t1 };
}

/** Keep a range inside bounds with a minimum span; a range wider than the data becomes the data. */
export function clampRange(range: TsRange, bounds: TsRange, minSpan = 1): TsRange {
  const boundSpan = bounds.t1 - bounds.t0;
  if (!(boundSpan > 0)) return { t0: bounds.t0, t1: bounds.t1 };
  if (!isFiniteNumber(range.t0) || !isFiniteNumber(range.t1)) return { t0: bounds.t0, t1: bounds.t1 };
  const lo = Math.min(Math.max(minSpan, 1), boundSpan);
  const span = Math.min(boundSpan, Math.max(lo, range.t1 - range.t0));
  const t0 = Math.min(Math.max(range.t0, bounds.t0), bounds.t1 - span);
  return { t0, t1: t0 + span };
}

/**
 * Zoom about an anchor time. factor < 1 zooms in, > 1 zooms out; the anchor
 * keeps its relative position inside the window, as with a cursor-centred wheel zoom.
 */
export function zoomRange(
  range: TsRange,
  anchorT: number,
  factor: number,
  bounds: TsRange,
  minSpan = 1,
): TsRange {
  const span = range.t1 - range.t0;
  if (!(factor > 0) || !Number.isFinite(factor) || !isFiniteNumber(anchorT) || !(span > 0)) {
    return clampRange(range, bounds, minSpan);
  }
  const ratio = Math.min(1, Math.max(0, (anchorT - range.t0) / span));
  const next = span * factor;
  const t0 = anchorT - ratio * next;
  return clampRange({ t0, t1: t0 + next }, bounds, minSpan);
}

/** Shift a range by deltaT milliseconds, clamped to the data bounds. */
export function panRange(range: TsRange, deltaT: number, bounds: TsRange): TsRange {
  if (!isFiniteNumber(deltaT)) return clampRange(range, bounds);
  return clampRange({ t0: range.t0 + deltaT, t1: range.t1 + deltaT }, bounds);
}

/** Median gap between distinct times (0 when there are fewer than two). */
export function medianSpacing(times: readonly number[]): number {
  const sorted = times.filter(isFiniteNumber).slice().sort((a, b) => a - b);
  const diffs: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const d = sorted[i] - sorted[i - 1];
    if (d > 0) diffs.push(d);
  }
  if (diffs.length === 0) return 0;
  diffs.sort((a, b) => a - b);
  const mid = diffs.length >> 1;
  return diffs.length % 2 === 1 ? diffs[mid] : (diffs[mid - 1] + diffs[mid]) / 2;
}

/** Sorted union of every point time across the lists (gaps included). */
export function mergedTimes(lists: readonly (readonly TsPoint[])[]): number[] {
  const set = new Set<number>();
  for (const pts of lists) for (const p of pts) if (isFiniteNumber(p.t)) set.add(p.t);
  return Array.from(set).sort((a, b) => a - b);
}

/** Index of the point whose time is nearest t in a time-sorted array (-1 when empty). */
export function nearestIndex(points: readonly { t: number }[], t: number): number {
  const n = points.length;
  if (n === 0) return -1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t < t) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && t - points[lo - 1].t <= points[lo].t - t) return lo - 1;
  return lo;
}

/** The point nearest t, provided it lies within tolMs (null otherwise). Its v may be a gap. */
export function pointNear(points: readonly TsPoint[], t: number, tolMs: number): TsPoint | null {
  const i = nearestIndex(points, t);
  if (i < 0) return null;
  const p = points[i];
  return Math.abs(p.t - t) <= tolMs ? p : null;
}

/**
 * The instant `months` calendar months before t (UTC), keeping the time of day.
 * The day of month is clamped to the target month's length, so 31 March less
 * one month is 28 February rather than rolling over into March.
 */
export function monthsBefore(t: number, months: number): number {
  const d = new Date(t);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  const firstOfTarget = new Date(Date.UTC(year, month - months, 1));
  const tY = firstOfTarget.getUTCFullYear();
  const tM = firstOfTarget.getUTCMonth();
  const lastDay = new Date(Date.UTC(tY, tM + 1, 0)).getUTCDate();
  const day = Math.min(d.getUTCDate(), lastDay);
  const timeOfDay = t - Date.UTC(year, month, d.getUTCDate());
  return Date.UTC(tY, tM, day) + timeOfDay;
}

/** Calendar presets measured back from the end of the data; YTD starts 1 January (UTC). */
export function presetRange(preset: TsPreset, bounds: TsRange): TsRange {
  if (preset === "ALL") return { t0: bounds.t0, t1: bounds.t1 };
  const start =
    preset === "YTD"
      ? Date.UTC(new Date(bounds.t1).getUTCFullYear(), 0, 1)
      : monthsBefore(bounds.t1, PRESET_MONTHS[preset]);
  return clampRange({ t0: start, t1: bounds.t1 }, bounds);
}

/**
 * Extent of the values that fall inside range, padded for drawing.
 * Linear domains are padded and snapped to nice ticks; log domains are used
 * only when every value is positive, otherwise the scale falls back to linear.
 * includeZero keeps the zero baseline in view (bars).
 */
export function visibleDomain(
  lists: readonly (readonly TsPoint[])[],
  range: TsRange,
  opts: { log?: boolean; includeZero?: boolean } = {},
): PaneDomain | null {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const pts of lists) {
    for (const p of pts) {
      if (!isPlottable(p.v) || p.t < range.t0 || p.t > range.t1) continue;
      if (p.v < min) min = p.v;
      if (p.v > max) max = p.v;
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  if (opts.log && min > 0) {
    const flat = min === max;
    return { domain: { min: flat ? min / 1.5 : min / 1.1, max: flat ? max * 1.5 : max * 1.1 }, log: true };
  }
  const pad = max > min ? (max - min) * 0.08 : Math.max(Math.abs(min) * 0.05, 1);
  const lo = opts.includeZero && min >= 0 ? 0 : min - pad;
  const hi = opts.includeZero && max <= 0 ? 0 : max + pad;
  return { domain: niceDomain({ min: lo, max: hi }), log: false };
}

/** Last finite value of a series (the legend readout), or null. */
export function lastFinite(points: readonly TsPoint[]): number | null {
  for (let i = points.length - 1; i >= 0; i--) {
    const v = points[i].v;
    if (isPlottable(v)) return v;
  }
  return null;
}

/** Series kind after the chart-wide type switch is applied. */
export function effectiveKind(series: { kind?: TsKind }, override: TsKind | null): TsKind {
  return override ?? series.kind ?? "line";
}

/** Tooltip / legend text for one value under the active normalisation. */
export function formatSeriesValue(v: number | null, mode: TsNormalize, fmt?: TsValueFormat): string {
  if (!isPlottable(v)) return "—";
  if (mode === "percent") return `${v > 0 ? "+" : ""}${v.toFixed(2)}%`;
  if (mode === "index100") return v.toFixed(2);
  const scaled = v * (fmt?.multiplier ?? 1);
  const suffix = fmt?.suffix ?? "";
  if (fmt?.decimals != null) {
    const d = Math.min(8, Math.max(0, Math.floor(fmt.decimals)));
    const digits = { minimumFractionDigits: d, maximumFractionDigits: d };
    return `${scaled.toLocaleString("en-US", digits)}${suffix}`;
  }
  return `${formatCompact(scaled)}${suffix}`;
}

/** The chart types the T key and the type switch cycle through, in order. */
export const CHART_TYPE_CYCLE = ["line", "area", "bar", "scatter"] as const;
export type CycleKind = (typeof CHART_TYPE_CYCLE)[number];

/** Next chart type after `current` in the cycle (a step or unknown kind starts at line). */
export function nextChartType(current: string): CycleKind {
  const i = CHART_TYPE_CYCLE.indexOf(current as CycleKind);
  return CHART_TYPE_CYCLE[(i < 0 ? 0 : i + 1) % CHART_TYPE_CYCLE.length];
}

/** Human label of a chart type for the live announcement and the switch. */
export function chartTypeLabel(kind: string): string {
  return kind === "area" ? "Area" : kind === "bar" ? "Bar" : kind === "scatter" ? "Scatter" : "Line";
}

/**
 * Scale for a value axis, chosen from the largest magnitude on it: thousands,
 * millions, billions or trillions (K / M / B / T), or a power of ten for values
 * too small for those words (below one thousandth, shown as "×1e-6"). The name
 * is what the axis title says; "" means the values are printed as they are.
 */
export function axisScale(maxAbs: number): { unit: UnitScale; name: string } {
  if (!Number.isFinite(maxAbs) || maxAbs === 0) return { unit: { divisor: 1, suffix: "" }, name: "" };
  const abs = Math.abs(maxAbs);
  if (abs < 1e-3) {
    const e = Math.floor(Math.log10(abs));
    const e3 = Math.floor(e / 3) * 3;
    return { unit: { divisor: Math.pow(10, e3), suffix: "" }, name: `× 1e${e3}` };
  }
  const unit = unitFor(abs);
  const names: Record<string, string> = { K: "thousands", M: "millions", B: "billions", T: "trillions" };
  return { unit, name: names[unit.suffix] ?? "" };
}

/**
 * Axis title for one side: the scale name and the series' unit, e.g. "billions · USD".
 * Empty when neither applies, so the axis is drawn as before.
 */
export function axisTitle(scaleName: string, units: readonly string[]): string {
  const unique = Array.from(new Set(units.map((u) => u.trim()).filter(Boolean)));
  const unitText = unique.join(", ");
  if (scaleName && unitText) return `${scaleName} · ${unitText}`;
  return scaleName || unitText;
}

/** Appends a series' own unit to a value when the value is a plain level (no %, no index, no suffix). */
export function withUnit(text: string, mode: TsNormalize, fmt: TsValueFormat | undefined, unit?: string): string {
  if (!unit || text === "—" || mode !== "none" || fmt?.suffix) return text;
  return `${text} ${unit}`;
}

/**
 * Tooltip value at full precision (exact-value readout): a plain level keeps its
 * digits (up to six decimals, grouped), with the series unit after it. Explicit
 * formats (suffix, fixed decimals) and normalised modes use the normal formatter.
 */
export function formatExactValue(v: number | null, mode: TsNormalize, fmt?: TsValueFormat, unit?: string): string {
  if (!isPlottable(v)) return "—";
  if (mode !== "none" || fmt?.suffix || fmt?.decimals != null) return formatSeriesValue(v, mode, fmt);
  const text = (v * (fmt?.multiplier ?? 1)).toLocaleString("en-US", { maximumFractionDigits: 6 });
  return unit ? `${text} ${unit}` : text;
}
