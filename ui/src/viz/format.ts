/**
 * showMe viz kit — number and time formatting shared by every chart.
 *
 * Axis labels scale to a unit (K / M / B / T) chosen once per axis from the
 * largest tick, so one axis never mixes "950K" with "1.2M". Values that a
 * chart cannot place (null, NaN, ±Infinity) are formatted as "—" and are
 * never coerced to 0.
 */

export interface UnitScale {
  /** Divide raw values by this before printing. */
  divisor: number;
  /** Appended to every scaled label ("", "K", "M", "B", "T"). */
  suffix: string;
}

const UNITS: UnitScale[] = [
  { divisor: 1e12, suffix: "T" },
  { divisor: 1e9, suffix: "B" },
  { divisor: 1e6, suffix: "M" },
  { divisor: 1e3, suffix: "K" },
];

/** Pick one unit for an axis from its largest absolute value. */
export function unitFor(maxAbs: number): UnitScale {
  if (!Number.isFinite(maxAbs)) return { divisor: 1, suffix: "" };
  const abs = Math.abs(maxAbs);
  for (const u of UNITS) if (abs >= u.divisor) return u;
  return { divisor: 1, suffix: "" };
}

/**
 * Decimals that print a tick step exactly, so neighbouring ticks stay
 * distinct and true (a 2.5 step needs 1 decimal: 0 / 2.5 / 5 / 7.5, never
 * 0 / 3 / 5 / 8; a 0.25 step needs 2).
 */
export function decimalsForStep(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 2;
  for (let d = 0; d <= 8; d++) {
    const scaled = step * Math.pow(10, d);
    if (Math.abs(scaled - Math.round(scaled)) < 1e-6 * Math.max(1, scaled)) return d;
  }
  return 8;
}

export function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** Format with a fixed unit and decimals: 1234567 → "1.23M". */
export function formatScaled(v: number | null | undefined, unit: UnitScale, decimals: number): string {
  if (!isFiniteNumber(v)) return "—";
  /* zero has no unit: "0", never "0K" */
  if (v === 0) return (0).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  const scaled = v / unit.divisor;
  return `${scaled.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}${unit.suffix}`;
}

/** Compact standalone value (tooltips, KPI tiles): 0.000123, 12.4, 3.2K, 1.05B. */
export function formatCompact(v: number | null | undefined, maxDecimals = 2): string {
  if (!isFiniteNumber(v)) return "—";
  const abs = Math.abs(v);
  if (abs >= 1e3) {
    const u = unitFor(abs);
    return formatScaled(v, u, abs / u.divisor >= 100 ? 1 : 2);
  }
  const decimals = abs === 0 ? 0 : abs >= 100 ? Math.min(maxDecimals, 2) : abs >= 1 ? maxDecimals : abs >= 0.01 ? 4 : 6;
  return v.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: decimals });
}

/** Percent from a ratio (0.0123 → "+1.23%"), sign optional. */
export function formatPct(ratio: number | null | undefined, decimals = 2, signed = true): string {
  if (!isFiniteNumber(ratio)) return "—";
  const pct = ratio * 100;
  const sign = signed && pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(decimals)}%`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Date label at the granularity the axis step implies (epoch ms in, UTC calendar). */
export function formatTimeTick(tMs: number, stepMs: number): string {
  const d = new Date(tMs);
  const p2 = (n: number) => String(n).padStart(2, "0");
  if (stepMs < 86_400_000) return `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
  if (stepMs < 28 * 86_400_000) return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  if (stepMs < 365 * 86_400_000) return `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}`;
  return String(d.getUTCFullYear());
}

/** Full date for tooltips: "2026-11-29" or "2026-11-29 14:05" for intraday data. */
export function formatTimeFull(tMs: number, intraday: boolean): string {
  const d = new Date(tMs);
  const p2 = (n: number) => String(n).padStart(2, "0");
  const date = `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
  return intraday ? `${date} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}` : date;
}

/** Parse "2026-11-29", ISO timestamps, epoch seconds or epoch ms to epoch ms (null when unreadable). */
export function toEpochMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e11 ? v * 1000 : v;
  if (typeof v === "string" && v.trim()) {
    const s = v.trim();
    if (/^\d+(\.\d+)?$/.test(s)) return toEpochMs(Number(s));
    const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : s);
    return Number.isFinite(ms) ? ms : null;
  }
  if (v instanceof Date && Number.isFinite(v.getTime())) return v.getTime();
  return null;
}
