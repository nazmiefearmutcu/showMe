/**
 * showMe viz kit — categorical bar layout (pure, no DOM).
 *
 * Everything the BarChart paints is decided here first: which values are
 * drawable (nulls and non-finite numbers become gaps, never zeros), how
 * grouped / stacked / diverging / mirror bars stack, where a numeric marker
 * falls between numeric categories, the value domain with a zero baseline,
 * the plot geometry, and the label-thinning and value-format rules. The
 * component only turns these rectangles into canvas calls.
 */
import {
  formatCompact,
  formatScaled,
  isFiniteNumber,
  unitFor,
  type UnitScale,
} from "./format";
import { plotRect, type Rect } from "./axes";
import {
  bandScale,
  extent,
  linearTicks,
  niceDomain,
  valueScale,
  type BandScale,
  type Domain,
  type ValueScale,
} from "./ticks";

export type BarMode = "grouped" | "stacked" | "diverging" | "mirror";
export type BarOrientation = "vertical" | "horizontal";

export interface BarSeries {
  id: string;
  label: string;
  values: (number | null)[];
  color?: string;
  /** "bar" (default) or "line" drawn over the bars. */
  kind?: "bar" | "line";
  /** Bars always use the primary scale; a line on "right" uses a secondary scale. */
  axis?: "left" | "right";
}

export interface BarMarker {
  /** Category label, or a numeric position resolved between numeric categories. */
  at: number | string;
  label: string;
  color?: string;
}

export interface ValueFormat {
  suffix?: string;
  multiplier?: number;
  decimals?: number;
}

/** Pixels per character for the label-width estimate (10px mono). */
export const LABEL_CHAR_PX = 6.5;
const VERTICAL_LEFT = 56;
const SECONDARY_RIGHT = 56;
const PLAIN_RIGHT = 8;
const TOP = 8;
const BOTTOM = 22;
const BAND_PADDING = 0.25;
const MAX_LABEL_GUTTER = 200;
const MIN_LABEL_GUTTER = 48;

/** Finite number, or null (gaps are never zeros). */
export function finiteOrNull(v: unknown): number | null {
  return isFiniteNumber(v) ? v : null;
}

/** Parse a category label as a number; NaN for blanks and non-numeric labels. */
export function parseCategoryNumber(label: string): number {
  const s = label.trim();
  if (s === "") return Number.NaN;
  return Number(s);
}

/** Index of a category given as label or index; -1 when absent. */
export function resolveCategory(categories: readonly string[], ref: number | string | undefined): number {
  if (ref === undefined) return -1;
  if (typeof ref === "number") return Number.isInteger(ref) && ref >= 0 && ref < categories.length ? ref : -1;
  return categories.indexOf(ref);
}

/**
 * Fractional category index for a numeric value between numeric categories:
 * with [95, 100, 105] and 101.3 the result is 1.26. Requires at least two
 * numeric categories, strictly monotonic (either direction); null when the
 * value lies outside the categories or they cannot be ordered.
 */
export function markerPosition(categories: readonly string[], value: number): number | null {
  if (!Number.isFinite(value) || categories.length < 2) return null;
  const nums = categories.map(parseCategoryNumber);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const step = nums[1] - nums[0];
  if (step === 0) return null;
  for (let i = 1; i < nums.length - 1; i++) {
    const d = nums[i + 1] - nums[i];
    if (d === 0 || Math.sign(d) !== Math.sign(step)) return null;
  }
  for (let i = 0; i < nums.length - 1; i++) {
    const a = nums[i];
    const b = nums[i + 1];
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    if (value < lo || value > hi) continue;
    return i + (value - a) / (b - a);
  }
  return null;
}

/** Marker position: an exact category label first, then a numeric value. */
export function resolveMarkerPosition(categories: readonly string[], at: number | string): number | null {
  if (typeof at === "number") return markerPosition(categories, at);
  const exact = categories.indexOf(at);
  if (exact >= 0) return exact;
  const n = parseCategoryNumber(at);
  return Number.isFinite(n) ? markerPosition(categories, n) : null;
}

export interface BarSegment {
  /** Index into the bar series passed to barSegments. */
  series: number;
  category: number;
  /** The raw (finite) value. */
  value: number;
  /** Value-space start and end of the bar (v0 → v1). */
  v0: number;
  v1: number;
}

/**
 * Value-space extents for every drawable bar.
 * - grouped: each bar from zero to its value, side by side.
 * - stacked: positives stack up from zero, negatives stack down, separately.
 * - diverging: the first series only, from zero (colour by sign is the caller's choice).
 * - mirror: series 0 runs down / left (−|v|), series 1 up / right (+|v|); others ignored.
 */
export function barSegments(
  values: readonly (readonly (number | null)[])[],
  categoryCount: number,
  mode: BarMode,
): BarSegment[] {
  const used = mode === "diverging" ? values.slice(0, 1) : mode === "mirror" ? values.slice(0, 2) : values;
  const posTop = new Array<number>(categoryCount).fill(0);
  const negTop = new Array<number>(categoryCount).fill(0);
  const out: BarSegment[] = [];
  used.forEach((row, s) => {
    for (let c = 0; c < categoryCount; c++) {
      const raw = finiteOrNull(row[c]);
      if (raw == null) continue;
      let v0 = 0;
      let v1 = raw;
      if (mode === "stacked") {
        if (raw >= 0) {
          v0 = posTop[c];
          v1 = v0 + raw;
          posTop[c] = v1;
        } else {
          v0 = negTop[c];
          v1 = v0 + raw;
          negTop[c] = v1;
        }
      } else if (mode === "mirror") {
        v1 = s === 0 ? -Math.abs(raw) : Math.abs(raw);
      }
      out.push({ series: s, category: c, value: raw, v0, v1 });
    }
  });
  return out;
}

/** Value domain of the segments, always including the zero baseline. */
export function segmentDomain(segments: readonly BarSegment[]): Domain {
  let min = 0;
  let max = 0;
  for (const s of segments) {
    min = Math.min(min, s.v0, s.v1);
    max = Math.max(max, s.v0, s.v1);
  }
  return min === max ? { min: 0, max: 1 } : { min, max };
}

/** Finite min / max across line series (null when there is nothing to draw). */
export function lineDomain(values: readonly (readonly (number | null)[])[]): Domain | null {
  return extent(values.flatMap((row) => row));
}

export interface BarRect {
  series: number;
  category: number;
  value: number;
  /** Start of the bar across the category axis (x for vertical, y for horizontal). */
  band0: number;
  /** Thickness across the category axis. */
  bandSize: number;
  /** Pixel positions of the value-space start and end along the value axis. */
  val0: number;
  val1: number;
}

/**
 * Pixel rectangles for segments. Grouped bars share a band, one sub-slot per
 * bar series with a small gap; the other modes use the full band.
 */
export function barRects(
  segments: readonly BarSegment[],
  opts: { mode: BarMode; seriesCount: number; band: BandScale; toPx: (v: number) => number },
): BarRect[] {
  const grouped = opts.mode === "grouped";
  const slots = Math.max(1, opts.seriesCount);
  const slot = grouped ? opts.band.bandwidth / slots : opts.band.bandwidth;
  const gap = grouped ? Math.min(3, slot * 0.15) : 0;
  return segments.map((seg) => {
    const band0 = grouped
      ? opts.band.x(seg.category) + seg.series * slot + gap / 2
      : opts.band.x(seg.category);
    return {
      series: seg.series,
      category: seg.category,
      value: seg.value,
      band0,
      bandSize: Math.max(0, grouped ? slot - gap : opts.band.bandwidth),
      val0: opts.toPx(seg.v0),
      val1: opts.toPx(seg.v1),
    };
  });
}

export interface LinePoint {
  /** Pixel position along the category axis. */
  cat: number;
  /** Pixel position along the value axis. */
  val: number;
}

/** Line runs for one series: consecutive finite points, split at every gap. */
export function lineRuns(
  values: readonly (number | null)[],
  categoryCount: number,
  catPx: (i: number) => number,
  valPx: (v: number) => number,
): LinePoint[][] {
  const runs: LinePoint[][] = [];
  let run: LinePoint[] = [];
  for (let i = 0; i < categoryCount; i++) {
    const v = finiteOrNull(values[i]);
    if (v == null) {
      if (run.length) runs.push(run);
      run = [];
      continue;
    }
    run.push({ cat: catPx(i), val: valPx(v) });
  }
  if (run.length) runs.push(run);
  return runs;
}

export interface BarGeometry {
  rect: Rect;
  band: BandScale;
  /** Primary value scale (bars, and lines on the left). */
  value: ValueScale;
  /** Secondary scale for lines on the right (vertical orientation only). */
  secondary: ValueScale | null;
  primaryDomain: Domain;
  secondaryDomain: Domain | null;
}

/**
 * Plot geometry. Vertical: value axis on the left, optional secondary axis on
 * the right, categories along the bottom. Horizontal: categories run down the
 * left (gutter sized to the longest label, capped), value axis along the bottom.
 */
export function barGeometry(args: {
  size: { width: number; height: number };
  orientation: BarOrientation;
  categories: readonly string[];
  domain: Domain;
  secondaryDomain?: Domain | null;
}): BarGeometry {
  const { size, orientation, categories } = args;
  const n = categories.length;
  const primaryDomain = niceDomain(args.domain);
  const secondaryDomain = args.secondaryDomain ? niceDomain(args.secondaryDomain) : null;
  if (orientation === "vertical") {
    const rect = plotRect(size, {
      left: VERTICAL_LEFT,
      right: secondaryDomain ? SECONDARY_RIGHT : PLAIN_RIGHT,
      top: TOP,
      bottom: BOTTOM,
    });
    const range: [number, number] = [rect.y + rect.h, rect.y];
    return {
      rect,
      band: bandScale(n, [rect.x, rect.x + rect.w], BAND_PADDING),
      value: valueScale(primaryDomain, range),
      secondary: secondaryDomain ? valueScale(secondaryDomain, range) : null,
      primaryDomain,
      secondaryDomain,
    };
  }
  const widest = estimateLabelWidth(categories);
  const left = Math.min(MAX_LABEL_GUTTER, Math.max(MIN_LABEL_GUTTER, widest + 12));
  const rect = plotRect(size, { left, right: PLAIN_RIGHT, top: TOP, bottom: BOTTOM });
  return {
    rect,
    band: bandScale(n, [rect.y, rect.y + rect.h], BAND_PADDING),
    value: valueScale(primaryDomain, [rect.x, rect.x + rect.w]),
    secondary: null,
    primaryDomain,
    secondaryDomain: null,
  };
}

/** Pixel width estimate of the longest label (no canvas needed). */
export function estimateLabelWidth(labels: readonly string[], charPx = LABEL_CHAR_PX): number {
  let longest = 0;
  for (const l of labels) longest = Math.max(longest, l.length);
  return longest * charPx;
}

/** Shorten a label with an ellipsis so it fits in maxPx. */
export function fitLabel(label: string, maxPx: number, charPx = LABEL_CHAR_PX): string {
  const max = Math.floor(maxPx / charPx);
  if (label.length <= max) return label;
  if (max <= 1) return "";
  return `${label.slice(0, max - 1)}…`;
}

/** Every k-th label so neighbouring labels never collide (k >= 1). */
export function labelStep(widestPx: number, spacingPx: number, gapPx = 8): number {
  return Math.max(1, Math.ceil((widestPx + gapPx) / Math.max(1, spacingPx)));
}

/** Short standalone value for tooltips and bar labels: "1.2M", "+3.40%", "—". */
export function formatBarValue(v: number | null | undefined, fmt?: ValueFormat): string {
  if (!isFiniteNumber(v)) return "—";
  const scaled = v * (fmt?.multiplier ?? 1);
  const suffix = fmt?.suffix ?? "";
  if (fmt?.decimals != null) {
    const d = Math.max(0, Math.min(8, Math.round(fmt.decimals)));
    const text = scaled.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
    return `${text}${suffix}`;
  }
  return `${formatCompact(scaled)}${suffix}`;
}

/** Decimals that keep neighbouring ticks of this step distinct (step 1 → 0, 0.5 → 1, 0.01 → 2). */
export function stepDecimals(step: number): number {
  if (!Number.isFinite(step) || step <= 0 || step >= 1) return 0;
  return Math.min(8, Math.ceil(-Math.log10(step) - 1e-9));
}

/**
 * Axis label formatter for a value domain: one unit for the whole axis
 * (K / M / B / T from the largest tick) unless a suffix is given, with
 * decimals that keep neighbouring ticks distinct.
 */
export function axisLabelFormatter(domain: Domain, fmt?: ValueFormat): (v: number) => string {
  const mult = fmt?.multiplier ?? 1;
  const suffix = fmt?.suffix ?? "";
  const ticks = linearTicks(domain, 5);
  const maxAbs = Math.max(0, ...ticks.values.map((v) => Math.abs(v * mult)));
  const unit: UnitScale = suffix ? { divisor: 1, suffix: "" } : unitFor(maxAbs);
  const decimals = fmt?.decimals ?? stepDecimals((ticks.step * mult) / unit.divisor);
  return (v: number) => `${formatScaled(v * mult, unit, decimals)}${suffix}`;
}

/**
 * Whether a value label fits next to a bar: vertical bars need the label to be
 * no wider than the bar; horizontal bars need room for one text line.
 */
export function valueLabelFits(orientation: BarOrientation, labelPx: number, bandSizePx: number): boolean {
  return orientation === "vertical" ? bandSizePx >= labelPx + 4 : bandSizePx >= 10;
}
