/**
 * EUST model: the indicator, frequency and country catalogue the Eurostat pane offers,
 * plus the pure helpers that turn selections into request parameters and chart points.
 *
 * Nothing here holds a number. The backend answers with observations, and a gap stays
 * null all the way to the chart (a break, never a zero).
 */
import type { TsPoint } from "@/viz/timeseries";

export const INDICATOR_OPTIONS = [
  {
    value: "gdp_growth",
    label: "GDP growth",
    unit: "% change on previous period",
    freqs: ["Q", "A"],
    defaultFreq: "Q",
  },
  {
    value: "unemployment",
    label: "Unemployment",
    unit: "%",
    freqs: ["M", "Q", "A"],
    defaultFreq: "M",
  },
  {
    value: "hicp",
    label: "HICP inflation",
    unit: "%",
    freqs: ["M", "A"],
    defaultFreq: "M",
  },
  {
    value: "population",
    label: "Population",
    unit: "persons",
    freqs: ["A"],
    defaultFreq: "A",
  },
] as const;
export type IndicatorId = (typeof INDICATOR_OPTIONS)[number]["value"];
export const INDICATOR_IDS = INDICATOR_OPTIONS.map((item) => item.value) as IndicatorId[];

export const FREQ_OPTIONS = [
  { value: "A", label: "Annual" },
  { value: "Q", label: "Quarterly" },
  { value: "M", label: "Monthly" },
] as const;
export type FreqId = (typeof FREQ_OPTIONS)[number]["value"];
export const FREQ_IDS = FREQ_OPTIONS.map((item) => item.value) as FreqId[];

export const RANGE_IDS = ["5Y", "10Y", "20Y", "MAX"] as const;
export type RangeId = (typeof RANGE_IDS)[number];

/** Countries and aggregates offered as chips. Eurostat geo codes. */
export const GEO_OPTIONS: readonly { code: string; label: string }[] = [
  { code: "EU27_2020", label: "EU27" },
  { code: "EA21", label: "Euro area" },
  { code: "DE", label: "Germany" },
  { code: "FR", label: "France" },
  { code: "IT", label: "Italy" },
  { code: "ES", label: "Spain" },
  { code: "NL", label: "Netherlands" },
  { code: "PL", label: "Poland" },
  { code: "SE", label: "Sweden" },
];
export const MAX_GEOS = 5;
export const DEFAULT_GEOS = "EU27_2020,DE";
const GEO_PATTERN = /^[A-Z0-9_]{2,12}$/;

export function indicatorOption(id: string) {
  return INDICATOR_OPTIONS.find((item) => item.value === id) ?? INDICATOR_OPTIONS[0];
}

export function geoLabel(code: string): string {
  return GEO_OPTIONS.find((item) => item.code === code)?.label ?? code;
}

/** Comma-separated text to a list of valid geo codes: upper-cased, de-duplicated, in order. */
export function parseGeoSelection(raw: string | null | undefined): string[] {
  const seen: string[] = [];
  for (const part of String(raw ?? "").split(",")) {
    const code = part.trim().toUpperCase();
    if (GEO_PATTERN.test(code) && !seen.includes(code)) seen.push(code);
  }
  return seen;
}

export type ToggleOutcome = "added" | "removed" | "full" | "last";

/** Chip toggle. At most MAX_GEOS countries; at least one stays selected. */
export function toggleGeo(
  selected: readonly string[],
  code: string,
): { next: string[]; outcome: ToggleOutcome } {
  if (selected.includes(code)) {
    if (selected.length === 1) return { next: [...selected], outcome: "last" };
    return { next: selected.filter((item) => item !== code), outcome: "removed" };
  }
  if (selected.length >= MAX_GEOS) return { next: [...selected], outcome: "full" };
  return { next: [...selected, code], outcome: "added" };
}

/** The frequency to send: the requested one when the indicator publishes it, else the indicator default. */
export function frequencyFor(indicator: IndicatorId, requested: string): FreqId {
  const option = indicatorOption(indicator);
  const allowed = option.freqs as readonly string[];
  return (allowed.includes(requested) ? requested : option.defaultFreq) as FreqId;
}

export interface EustParamsInput {
  indicator: IndicatorId;
  freq: string;
  geos: readonly string[];
  range: RangeId;
}

export function buildEustParams(input: EustParamsInput): Record<string, unknown> {
  return {
    indicator: input.indicator,
    freq: frequencyFor(input.indicator, input.freq),
    geos: input.geos.join(","),
    date_range: input.range,
  };
}

export interface EustObservation {
  date: string;
  value: number | null;
}

/** Observations to chart points, ascending by date. Unreadable dates are dropped; gaps stay null. */
export function toPoints(
  observations: readonly EustObservation[] | null | undefined,
): TsPoint[] {
  if (!observations) return [];
  const points: TsPoint[] = [];
  for (const item of observations) {
    const t = Date.parse(item.date);
    if (!Number.isFinite(t)) continue;
    const v =
      typeof item.value === "number" && Number.isFinite(item.value) ? item.value : null;
    points.push({ t, v });
  }
  return points.sort((a, b) => a.t - b.t);
}

/** Latest numeric observation (value and period), or null when the series has none. */
export function latestValue(
  observations: readonly EustObservation[] | null | undefined,
): { date: string; value: number } | null {
  if (!observations) return null;
  for (let i = observations.length - 1; i >= 0; i -= 1) {
    const item = observations[i];
    if (typeof item.value === "number" && Number.isFinite(item.value)) {
      return { date: item.date, value: item.value };
    }
  }
  return null;
}

/** The value one step before the latest numeric one, for the change column. */
export function previousValue(
  observations: readonly EustObservation[] | null | undefined,
): { date: string; value: number } | null {
  const latest = latestValue(observations);
  if (!latest || !observations) return null;
  const at = observations.findIndex(
    (item) => item.date === latest.date && item.value === latest.value,
  );
  for (let i = at - 1; i >= 0; i -= 1) {
    const item = observations[i];
    if (typeof item.value === "number" && Number.isFinite(item.value)) {
      return { date: item.date, value: item.value };
    }
  }
  return null;
}

/** "—" for a missing value, otherwise a fixed-decimal number (tabular figures are set in CSS). */
export function formatValue(value: number | null | undefined, digits: number): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return value.toFixed(digits);
}

export function formatChange(latest: number | null, previous: number | null): string {
  if (latest == null || previous == null) return "—";
  const delta = latest - previous;
  return `${delta >= 0 ? "+" : ""}${delta.toFixed(2)}`;
}

/** The change column: persons as a whole-number count, other indicators as a signed decimal. */
export function formatChangeFor(indicator: IndicatorId, latest: number | null, previous: number | null): string {
  if (indicator !== "population" || latest == null || previous == null) return formatChange(latest, previous);
  const delta = Math.round(latest - previous);
  return `${delta >= 0 ? "+" : ""}${delta.toLocaleString("en-US")}`;
}

export function formatPeriodValue(indicator: IndicatorId, value: number): string {
  if (indicator === "population") return Math.round(value).toLocaleString("en-US");
  return value.toFixed(2);
}
