/**
 * showMe viz kit — distribution maths for the histogram and risk readouts.
 *
 * Pure functions only (no DOM), so every rule is unit-tested: binning,
 * moments, percentiles and historical VaR / CVaR. Losses are positive numbers
 * (a negative VaR means even the tail is a gain). Non-finite inputs are
 * ignored, never counted as zeros.
 */

export interface HistogramBins {
  /** n + 1 ascending edges; the last bin's upper edge is inclusive. */
  edges: number[];
  counts: number[];
  /** Width of every bin (uniform). */
  width: number;
  /** Finite observations that were binned. */
  n: number;
}

export interface Moments {
  n: number;
  mean: number | null;
  /** Sample standard deviation (n - 1). */
  std: number | null;
  /** Biased (population) moment skewness, g1. */
  skew: number | null;
  /** Biased (population) excess kurtosis, g2 (normal = 0). */
  excessKurtosis: number | null;
}

const MIN_AUTO_BINS = 5;
const MAX_AUTO_BINS = 80;
const MAX_EXPLICIT_BINS = 500;

/** Finite entries only, in their original order. */
export function finiteValues(values: readonly number[]): number[] {
  return values.filter((v) => Number.isFinite(v));
}

function sortedFinite(values: readonly number[]): number[] {
  return finiteValues(values).sort((a, b) => a - b);
}

/** Linear-interpolation quantile (type 7) of a non-empty ascending array, p in [0, 1]. */
function quantileSorted(sorted: readonly number[], p: number): number {
  const q = Math.min(1, Math.max(0, p));
  const h = (sorted.length - 1) * q;
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (h - lo);
}

/** Percentile (p as a probability in [0, 1]) with linear interpolation; null for no finite values. */
export function percentile(values: readonly number[], p: number): number | null {
  if (!Number.isFinite(p)) return null;
  const xs = sortedFinite(values);
  return xs.length === 0 ? null : quantileSorted(xs, p);
}

function binCount(xs: number[], bins: number | "auto"): number {
  if (typeof bins === "number" && Number.isFinite(bins)) {
    return Math.max(1, Math.min(MAX_EXPLICIT_BINS, Math.round(bins)));
  }
  const n = xs.length;
  const iqr = quantileSorted(xs, 0.75) - quantileSorted(xs, 0.25);
  const span = xs[n - 1] - xs[0];
  const width = 2 * iqr * Math.pow(n, -1 / 3); // Freedman–Diaconis bin width
  // Sturges as the fallback when the IQR is zero (many identical values).
  const k = width > 0 ? Math.ceil(span / width) : Math.ceil(Math.log2(n) + 1);
  return Math.max(MIN_AUTO_BINS, Math.min(MAX_AUTO_BINS, k));
}

/** Equal-width bins over the finite values. A flat sample gets one bin centred on its value. */
export function histogramBins(values: readonly number[], bins: number | "auto" = "auto"): HistogramBins {
  const xs = sortedFinite(values);
  const n = xs.length;
  if (n === 0) return { edges: [], counts: [], width: 0, n: 0 };
  const min = xs[0];
  const max = xs[n - 1];
  if (max === min) return { edges: [min - 0.5, min + 0.5], counts: [n], width: 1, n };
  const k = binCount(xs, bins);
  const width = (max - min) / k;
  const edges = Array.from({ length: k + 1 }, (_, i) => (i === k ? max : min + i * width));
  const counts = new Array<number>(k).fill(0);
  for (const x of xs) {
    const i = Math.min(k - 1, Math.floor((x - min) / width));
    counts[i] += 1;
  }
  return { edges, counts, width, n };
}

/** n, mean, sample std, skew and excess kurtosis. Undefined moments are null, never 0. */
export function moments(values: readonly number[]): Moments {
  const xs = finiteValues(values);
  const n = xs.length;
  if (n === 0) return { n: 0, mean: null, std: null, skew: null, excessKurtosis: null };
  let sum = 0;
  for (const x of xs) sum += x;
  const mean = sum / n;
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const x of xs) {
    const d = x - mean;
    const d2 = d * d;
    m2 += d2;
    m3 += d2 * d;
    m4 += d2 * d2;
  }
  m2 /= n;
  m3 /= n;
  m4 /= n;
  return {
    n,
    mean,
    std: n > 1 ? Math.sqrt((m2 * n) / (n - 1)) : null,
    skew: m2 > 0 ? m3 / Math.pow(m2, 1.5) : null,
    excessKurtosis: m2 > 0 ? m4 / (m2 * m2) - 3 : null,
  };
}

function validLevel(level: number): boolean {
  return Number.isFinite(level) && level > 0 && level < 1;
}

/**
 * Historical Value-at-Risk at confidence `level` (e.g. 0.95). Returns the loss
 * as a positive number: VaR = −quantile(returns, 1 − level). A negative result
 * means even the tail is a gain. Null for an invalid level or no data.
 */
export function historicalVaR(values: readonly number[], level: number): number | null {
  if (!validLevel(level)) return null;
  const q = percentile(values, 1 - level);
  return q === null ? null : -q;
}

/**
 * Historical Expected Shortfall (CVaR) at confidence `level`: the mean loss
 * (positive number) over the observations at or beyond the VaR quantile.
 * Always at least as large as historicalVaR for the same level.
 */
export function historicalCVaR(values: readonly number[], level: number): number | null {
  if (!validLevel(level)) return null;
  const xs = sortedFinite(values);
  if (xs.length === 0) return null;
  const q = quantileSorted(xs, 1 - level);
  let sum = 0;
  let count = 0;
  for (const x of xs) {
    if (x > q) break;
    sum += -x;
    count++;
  }
  return count > 0 ? sum / count : null;
}

/** Normal density at x. */
export function normalPdf(x: number, mean: number, std: number): number {
  const z = (x - mean) / std;
  return Math.exp(-0.5 * z * z) / (std * Math.sqrt(2 * Math.PI));
}
