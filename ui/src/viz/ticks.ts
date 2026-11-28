/**
 * showMe viz kit — scales and tick generation.
 *
 * Linear and log value scales with "nice" ticks, a time scale whose ticks
 * fall on calendar boundaries (hours, days, months, years), and a band scale
 * for categorical axes. Pure functions; no DOM.
 */

export interface Domain {
  min: number;
  max: number;
}

/** 1, 2, 2.5, 5 × 10^k step closest to raw. */
export function niceStep(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / pow;
  const mult = n >= 7.5 ? 10 : n >= 3.5 ? 5 : n >= 2.25 ? 2.5 : n >= 1.5 ? 2 : 1;
  return mult * pow;
}

/** Extend a domain so it starts and ends on nice ticks; a flat domain gets padding. */
export function niceDomain(domain: Domain, count = 5): Domain {
  let { min, max } = domain;
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1 };
  if (min === max) {
    const pad = min === 0 ? 1 : Math.abs(min) * 0.05;
    min -= pad;
    max += pad;
  }
  const step = niceStep((max - min) / Math.max(1, count));
  return { min: Math.floor(min / step) * step, max: Math.ceil(max / step) * step };
}

export interface Ticks {
  values: number[];
  step: number;
}

/** Nice linear ticks inside [min, max]. */
export function linearTicks(domain: Domain, count = 5): Ticks {
  const { min, max } = domain;
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return { values: [min], step: 1 };
  const step = niceStep((max - min) / Math.max(1, count));
  const first = Math.ceil(min / step - 1e-9) * step;
  const values: number[] = [];
  for (let v = first; v <= max + step * 1e-9 && values.length < 200; v += step) {
    values.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  }
  return { values, step };
}

/** Decade (and 2×, 5× when sparse) ticks for a strictly positive domain. */
export function logTicks(domain: Domain): Ticks {
  const lo = Math.max(domain.min, Number.MIN_VALUE);
  const hi = Math.max(domain.max, lo * 10);
  const d0 = Math.floor(Math.log10(lo));
  const d1 = Math.ceil(Math.log10(hi));
  const mults = d1 - d0 <= 2 ? [1, 2, 5] : [1];
  const values: number[] = [];
  for (let d = d0; d <= d1; d++) {
    for (const m of mults) {
      const v = m * Math.pow(10, d);
      if (v >= lo && v <= hi) values.push(v);
    }
  }
  return { values, step: 10 };
}

export interface ValueScale {
  domain: Domain;
  range: [number, number];
  log: boolean;
  toPx: (v: number) => number;
  fromPx: (px: number) => number;
  ticks: (count?: number) => Ticks;
}

/** Map a domain onto pixel range [r0, r1] (r0 may exceed r1 for y axes). */
export function valueScale(domain: Domain, range: [number, number], log = false): ValueScale {
  const useLog = log && domain.min > 0 && domain.max > 0;
  const [r0, r1] = range;
  if (useLog) {
    const l0 = Math.log10(domain.min);
    const l1 = Math.log10(domain.max);
    const span = l1 - l0 || 1;
    return {
      domain,
      range,
      log: true,
      toPx: (v) => r0 + ((Math.log10(Math.max(v, Number.MIN_VALUE)) - l0) / span) * (r1 - r0),
      fromPx: (px) => Math.pow(10, l0 + ((px - r0) / (r1 - r0)) * span),
      ticks: () => logTicks(domain),
    };
  }
  const span = domain.max - domain.min || 1;
  return {
    domain,
    range,
    log: false,
    toPx: (v) => r0 + ((v - domain.min) / span) * (r1 - r0),
    fromPx: (px) => domain.min + ((px - r0) / (r1 - r0)) * span,
    ticks: (count = 5) => linearTicks(domain, count),
  };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const TIME_STEPS: { ms: number; unit: "minute" | "hour" | "day" | "month" | "year"; n: number }[] = [
  { ms: MINUTE, unit: "minute", n: 1 },
  { ms: 5 * MINUTE, unit: "minute", n: 5 },
  { ms: 15 * MINUTE, unit: "minute", n: 15 },
  { ms: 30 * MINUTE, unit: "minute", n: 30 },
  { ms: HOUR, unit: "hour", n: 1 },
  { ms: 3 * HOUR, unit: "hour", n: 3 },
  { ms: 6 * HOUR, unit: "hour", n: 6 },
  { ms: 12 * HOUR, unit: "hour", n: 12 },
  { ms: DAY, unit: "day", n: 1 },
  { ms: 2 * DAY, unit: "day", n: 2 },
  { ms: 7 * DAY, unit: "day", n: 7 },
  { ms: 14 * DAY, unit: "day", n: 14 },
  { ms: 30 * DAY, unit: "month", n: 1 },
  { ms: 91 * DAY, unit: "month", n: 3 },
  { ms: 182 * DAY, unit: "month", n: 6 },
  { ms: 365 * DAY, unit: "year", n: 1 },
  { ms: 2 * 365 * DAY, unit: "year", n: 2 },
  { ms: 5 * 365 * DAY, unit: "year", n: 5 },
  { ms: 10 * 365 * DAY, unit: "year", n: 10 },
  { ms: 25 * 365 * DAY, unit: "year", n: 25 },
];

/** Calendar-aligned time ticks (UTC) for [t0, t1], about `count` of them. */
export function timeTicks(t0: number, t1: number, count = 6): Ticks {
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) return { values: [t0], step: DAY };
  const target = (t1 - t0) / Math.max(1, count);
  const step = TIME_STEPS.find((s) => s.ms >= target) ?? TIME_STEPS[TIME_STEPS.length - 1];
  const values: number[] = [];
  if (step.unit === "month" || step.unit === "year") {
    const d = new Date(t0);
    let y = d.getUTCFullYear();
    let m = step.unit === "year" ? 0 : Math.floor(d.getUTCMonth() / step.n) * step.n;
    if (step.unit === "year") y = Math.floor(y / step.n) * step.n;
    for (let guard = 0; guard < 400; guard++) {
      const t = Date.UTC(y, m, 1);
      if (t > t1) break;
      if (t >= t0) values.push(t);
      if (step.unit === "year") y += step.n;
      else {
        m += step.n;
        if (m >= 12) {
          y += Math.floor(m / 12);
          m %= 12;
        }
      }
    }
  } else {
    const first = Math.ceil(t0 / step.ms) * step.ms;
    for (let t = first; t <= t1 && values.length < 400; t += step.ms) values.push(t);
  }
  return { values, step: step.ms };
}

export interface BandScale {
  bandwidth: number;
  step: number;
  /** Left edge of category i's band. */
  x: (i: number) => number;
  /** Centre of category i's band. */
  center: (i: number) => number;
  /** Category index under a pixel, or -1. */
  indexAt: (px: number) => number;
}

/** Evenly spaced bands for n categories across [r0, r1] with inner padding (0..1). */
export function bandScale(n: number, range: [number, number], padding = 0.2): BandScale {
  const [r0, r1] = range;
  const step = n > 0 ? (r1 - r0) / n : 0;
  const bandwidth = step * (1 - Math.min(0.9, Math.max(0, padding)));
  const inset = (step - bandwidth) / 2;
  return {
    bandwidth,
    step,
    x: (i) => r0 + i * step + inset,
    center: (i) => r0 + i * step + step / 2,
    indexAt: (px) => {
      if (step <= 0) return -1;
      const i = Math.floor((px - r0) / step);
      return i >= 0 && i < n ? i : -1;
    },
  };
}

/** Min / max over finite values (null when there are none). */
export function extent(values: Iterable<number | null | undefined>): Domain | null {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const v of values) {
    if (typeof v !== "number" || !Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return Number.isFinite(min) ? { min, max } : null;
}
