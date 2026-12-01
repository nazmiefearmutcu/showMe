/**
 * DEXP pure helpers: selection rules, series shaping, axis assignment,
 * change columns and saved-set parsing. No DOM, no network.
 *
 * Honesty rules: a missing observation stays null (a gap), never zero;
 * change and year-earlier values are only shown when both observations
 * exist; stored selections are re-validated before use.
 */
import { lastRecession } from "./ECST-model";
import type { TsPoint } from "@/viz/timeseries";
import { formatCompact } from "@/viz/format";

export const MAX_SERIES = 8;

export const RANGE_OPTIONS = ["1Y", "3Y", "5Y", "10Y", "20Y", "50Y", "MAX"] as const;
export type DexpRange = (typeof RANGE_OPTIONS)[number];

export const PROVIDER_CODES = [
  "dbnomics",
  "ecb",
  "worldbank",
  "eurostat",
  "bls",
  "fred",
  "ons",
  "statcan",
  "bcb",
  "eia",
  "ilostat",
  "unesco",
  "owid",
  "wto",
] as const;
export type DexpProvider = (typeof PROVIDER_CODES)[number];

/** Used until the providers call answers; mirrors the backend PROVIDERS table. */
export const PROVIDER_FALLBACK_LABELS: Record<DexpProvider, string> = {
  dbnomics: "DBnomics (IMF, OECD, Eurostat, ECB, BIS, ILO, China NBS)",
  ecb: "ECB Data Portal (SDMX)",
  worldbank: "World Bank indicators",
  eurostat: "Eurostat",
  bls: "US BLS",
  fred: "FRED (St. Louis Fed, incl. Fed H.15)",
  ons: "UK ONS",
  statcan: "Statistics Canada",
  bcb: "Banco Central do Brasil (SGS)",
  eia: "US EIA",
  ilostat: "ILO ILOSTAT (labour, SDMX)",
  unesco: "UNESCO UIS (education)",
  owid: "Our World in Data (grapher)",
  wto: "WTO trade statistics (key required)",
};

/** Providers whose series take an ISO3 country (or OWID entity) in the Country field. */
export const COUNTRY_PROVIDERS: readonly string[] = ["worldbank", "ilostat", "unesco", "owid"];

/** Providers that answer a free-text search in the backend explorer. */
export const SEARCHABLE_PROVIDERS: readonly string[] = ["dbnomics", "worldbank", "fred", "statcan"];

export interface DexpObservation {
  date: string;
  value: number | null;
}

export interface DexpCard {
  key: string;
  label: string;
  value: number | null;
  pct?: number | null;
  unit?: string | null;
  as_of?: string | null;
}

/** One selected series. `key` is unique within a selection. */
export interface DexpSeriesRef {
  key: string;
  provider: string;
  seriesId: string;
  label: string;
  unit: string | null;
  country?: string;
  filters?: string;
}

export interface SavedSet {
  name: string;
  range: DexpRange;
  series: Omit<DexpSeriesRef, "key">[];
}

export function seriesKey(
  provider: string,
  seriesId: string,
  country?: string,
  filters?: string,
): string {
  return [provider, seriesId, country ?? "", filters ?? ""].join("|");
}

export type AddOutcome = "added" | "duplicate" | "full";

/** Adds a series unless it is already selected or the selection is full. */
export function addSeries(
  list: readonly DexpSeriesRef[],
  ref: DexpSeriesRef,
): { list: DexpSeriesRef[]; outcome: AddOutcome } {
  if (list.some((item) => item.key === ref.key))
    return { list: [...list], outcome: "duplicate" };
  if (list.length >= MAX_SERIES) return { list: [...list], outcome: "full" };
  return { list: [...list, ref], outcome: "added" };
}

export function removeSeries(list: readonly DexpSeriesRef[], key: string): DexpSeriesRef[] {
  return list.filter((item) => item.key !== key);
}

/** Builds a series reference from loose input, or null when the provider or id is blank. */
export function makeSeriesRef(input: {
  provider: string;
  seriesId: string;
  label?: string | null;
  unit?: string | null;
  country?: string | null;
  filters?: string | null;
}): DexpSeriesRef | null {
  const provider = input.provider.trim();
  const seriesId = input.seriesId.trim();
  if (!provider || !seriesId) return null;
  const country = input.country?.trim() || undefined;
  const filters = input.filters?.trim() || undefined;
  return {
    key: seriesKey(provider, seriesId, country, filters),
    provider,
    seriesId,
    label: (input.label ?? "").trim() || seriesId,
    unit: input.unit?.trim() || null,
    country,
    filters,
  };
}

/** Observations (ascending by date) to chart points. Unreadable dates are dropped; gaps stay null. */
export function toTsPoints(
  observations: readonly DexpObservation[] | null | undefined,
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

export interface AxisPlan {
  /** Axis per series key. */
  axes: Record<string, "left" | "right">;
  /** Units in order of first appearance, after the first two (they share the right axis). */
  sharedUnits: string[];
  /** The unit labelled on the right axis, when a second unit exists. */
  rightUnit: string | null;
}

/**
 * Axis per series, grouped by unit. With dual axes on, the first unit sits on
 * the left axis and the second unit on the right. A third or later unit is also
 * drawn on the right, and `sharedUnits` lists it so the pane can say so. Series
 * without a unit stay on the left. With dual off, everything shares the left axis.
 */
export function planAxes(
  refs: readonly { key: string; unit: string | null }[],
  dual: boolean,
): AxisPlan {
  const units: string[] = [];
  for (const ref of refs) {
    if (ref.unit != null && !units.includes(ref.unit)) units.push(ref.unit);
  }
  const axes: Record<string, "left" | "right"> = {};
  const leftUnit = units[0] ?? null;
  const rightUnit = dual ? (units[1] ?? null) : null;
  for (const ref of refs) {
    const onRight =
      dual && ref.unit != null && ref.unit !== leftUnit && units.indexOf(ref.unit) >= 1;
    axes[ref.key] = onRight ? "right" : "left";
  }
  return {
    axes,
    sharedUnits: dual ? units.slice(2) : [],
    rightUnit,
  };
}

/** Axis per series; see planAxes for the grouping rule. */
export function assignAxes(
  refs: readonly { key: string; unit: string | null }[],
  dual: boolean,
): Record<string, "left" | "right"> {
  return planAxes(refs, dual).axes;
}

export interface ChangeRow {
  date: string;
  value: number | null;
  change: number | null;
}

/** Newest-first rows with the change on the previous present value. Gaps carry a null change. */
export function changeRows(observations: readonly DexpObservation[]): ChangeRow[] {
  const ascending = [...observations].sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : 0,
  );
  const rows: ChangeRow[] = [];
  let previous: number | null = null;
  for (const item of ascending) {
    const value =
      typeof item.value === "number" && Number.isFinite(item.value) ? item.value : null;
    const change = value != null && previous != null ? value - previous : null;
    rows.push({ date: item.date, value, change });
    if (value != null) previous = value;
  }
  return rows.reverse();
}

/** Union of dates across series with each series' value on that date (null when absent). */
export function mergeByDate(
  sets: readonly { label: string; observations: readonly DexpObservation[] }[],
): { header: string[]; rows: (string | number | null)[][] } {
  const dates = new Set<string>();
  const maps = sets.map((set) => {
    const map = new Map<string, number | null>();
    for (const item of set.observations) {
      dates.add(item.date);
      map.set(
        item.date,
        typeof item.value === "number" && Number.isFinite(item.value) ? item.value : null,
      );
    }
    return map;
  });
  const sorted = [...dates].sort();
  const rows = sorted.map((date) => [date, ...maps.map((map) => map.get(date) ?? null)]);
  return { header: ["date", ...sets.map((set) => set.label)], rows };
}

export function formatCardValue(
  value: number | null | undefined,
  unit?: string | null,
): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const text = formatCompact(value, 2);
  return unit ? `${text} ${unit}` : text;
}

export function formatSignedNumber(value: number | null | undefined, decimals = 2): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${sign}${Math.abs(value).toLocaleString("en-US", { maximumFractionDigits: decimals })}`;
}

/** Percent change from a percent value (already x100), e.g. 2.5 -> "+2.50%". */
export function formatPercentPoints(
  value: number | null | undefined,
  decimals = 2,
): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${formatSignedNumber(value, decimals)}%`;
}

const DATE_RANGES = new Set<string>(RANGE_OPTIONS);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Stored selection, re-validated: unknown shapes are dropped, the cap is enforced. */
export function parseSelection(raw: string | null | undefined): DexpSeriesRef[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: DexpSeriesRef[] = [];
  for (const item of parsed) {
    if (!isObject(item)) continue;
    const ref = makeSeriesRef({
      provider: typeof item.provider === "string" ? item.provider : "",
      seriesId: typeof item.seriesId === "string" ? item.seriesId : "",
      label: typeof item.label === "string" ? item.label : null,
      unit: typeof item.unit === "string" ? item.unit : null,
      country: typeof item.country === "string" ? item.country : null,
      filters: typeof item.filters === "string" ? item.filters : null,
    });
    if (ref) {
      const next = addSeries(out, ref);
      if (next.outcome === "added") out.push(ref);
    }
  }
  return out;
}

export function serialiseSelection(list: readonly DexpSeriesRef[]): string {
  return JSON.stringify(
    list.map(({ provider, seriesId, label, unit, country, filters }) => ({
      provider,
      seriesId,
      label,
      unit,
      country,
      filters,
    })),
  );
}

/** Saved sets, re-validated. Names are trimmed and must be non-empty; duplicates by name are dropped. */
export function parseSavedSets(raw: string | null | undefined): SavedSet[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: SavedSet[] = [];
  for (const item of parsed) {
    if (!isObject(item) || typeof item.name !== "string") continue;
    const name = item.name.trim();
    if (!name || out.some((set) => set.name === name)) continue;
    const range =
      typeof item.range === "string" && DATE_RANGES.has(item.range)
        ? (item.range as DexpRange)
        : "10Y";
    const series = parseSelection(
      Array.isArray(item.series) ? JSON.stringify(item.series) : null,
    );
    out.push({
      name,
      range,
      series: series.map((s) => ({
        provider: s.provider,
        seriesId: s.seriesId,
        label: s.label,
        unit: s.unit,
        country: s.country,
        filters: s.filters,
      })),
    });
  }
  return out;
}

export function serialiseSavedSets(sets: readonly SavedSet[]): string {
  return JSON.stringify(sets);
}

// ---------------------------------------------------------------- Eurostat and StatCan selectors (macro05)

/** Countries offered by the Eurostat selector. A code is a Eurostat geo code (EA20 is the HICP euro area, EA21 the current one). */
export const EUROSTAT_GEOS: readonly { code: string; label: string }[] = [
  { code: "EU27_2020", label: "EU27" },
  { code: "EA21", label: "Euro area (EA21)" },
  { code: "EA20", label: "Euro area (EA20, HICP)" },
  { code: "DE", label: "Germany" },
  { code: "FR", label: "France" },
  { code: "IT", label: "Italy" },
  { code: "ES", label: "Spain" },
  { code: "NL", label: "Netherlands" },
  { code: "PL", label: "Poland" },
  { code: "SE", label: "Sweden" },
];

/** Frequencies offered by the Eurostat selector. An empty code keeps the dataset or preset default. */
export const EUROSTAT_FREQS: readonly { code: string; label: string }[] = [
  { code: "A", label: "Annual" },
  { code: "Q", label: "Quarterly" },
  { code: "M", label: "Monthly" },
];

/** Canadian regions for the StatCan selector (names as the presets' province_vectors use them). */
export const STATCAN_REGIONS: readonly string[] = [
  "Canada",
  "Newfoundland and Labrador",
  "Prince Edward Island",
  "Nova Scotia",
  "New Brunswick",
  "Quebec",
  "Ontario",
  "Manitoba",
  "Saskatchewan",
  "Alberta",
  "British Columbia",
  "Yukon",
  "Northwest Territories",
  "Nunavut",
];

/**
 * Merge a Eurostat geo / freq selection into a comma-separated filter string.
 * Dimensions the user typed stay as they are; a non-empty selection replaces the
 * same dimension. Parts without "=" are kept untouched, so nothing typed is lost.
 */
export function withEurostatSelection(
  filters: string | null | undefined,
  selection: { geo?: string | null; freq?: string | null },
): string {
  // A null value is a bare word the user typed (no "="); it is kept as written.
  const pairs: [string, string | null][] = [];
  for (const raw of (filters ?? "").split(/[,;&]/)) {
    const part = raw.trim();
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq <= 0) pairs.push([part, null]);
    else pairs.push([part.slice(0, eq).trim(), part.slice(eq + 1).trim()]);
  }
  const overrides: [string, string | null | undefined][] = [
    ["geo", selection.geo],
    ["freq", selection.freq],
  ];
  for (const [dim, value] of overrides) {
    const chosen = value?.trim();
    if (!chosen) continue;
    const at = pairs.findIndex(([key]) => key === dim);
    if (at >= 0) pairs[at] = [dim, chosen];
    else pairs.push([dim, chosen]);
  }
  return pairs.map(([key, value]) => (value === null ? key : `${key}=${value}`)).join(",");
}

export interface PresetInput {
  provider: string;
  series_id: string;
  label: string;
  options?: { country?: string; filters?: string; province_vectors?: Record<string, string> } & Record<string, unknown>;
}

export interface PresetSelection {
  eurostatGeo?: string | null;
  eurostatFreq?: string | null;
  statcanRegion?: string | null;
}

export interface PresetTarget {
  seriesId: string;
  label: string;
  country: string | null;
  filters: string | null;
}

/**
 * Resolve a preset against the current selectors. Eurostat presets take the chosen
 * geo and frequency; StatCan presets with province vectors swap the vector for the
 * chosen region. Returns null when the preset has no series for that region (the
 * pane then disables its Add button instead of guessing one).
 */
export function resolvePresetTarget(preset: PresetInput, selection: PresetSelection = {}): PresetTarget | null {
  if (preset.provider === "eurostat") {
    const geo = selection.eurostatGeo?.trim() || null;
    const freq = selection.eurostatFreq?.trim() || null;
    const filters = withEurostatSelection(preset.options?.filters ?? "", { geo, freq }) || null;
    const presetGeo = /(?:^|,)geo=([^,]+)/.exec(preset.options?.filters ?? "")?.[1] ?? null;
    const suffix = geo && geo !== presetGeo ? ` · ${geo}` : "";
    return { seriesId: preset.series_id, label: preset.label + suffix, country: null, filters };
  }
  const vectors = preset.options?.province_vectors;
  if (preset.provider === "statcan") {
    const region = selection.statcanRegion?.trim() || "Canada";
    if (vectors) {
      const vector = vectors[region];
      if (!vector) return null;
      const suffix = region !== "Canada" ? ` · ${region}` : "";
      return { seriesId: vector, label: preset.label + suffix, country: null, filters: null };
    }
    // A national-only StatCan preset answers for Canada only; it must not be added under another region.
    if (region !== "Canada") return null;
  }
  const country = preset.options?.country?.trim() || null;
  const filters = preset.options?.filters?.trim() || null;
  return { seriesId: preset.series_id, label: preset.label, country, filters };
}

/** Recession dates the DEXP fetch returns beside a series (FRED USREC, keyless). */
export interface DexpRecessions {
  status: string;
  source?: string | null;
  reason?: string | null;
  as_of?: string | null;
  periods?: { start: string; end: string }[];
}

/** One selected series with the observations the chart and CSV both read. */
export interface SelectionSeries {
  label: string;
  provider: string;
  seriesId: string;
  unit: string | null;
  source: string | null;
  asOf: string | null;
  observations: readonly DexpObservation[];
}

export const SELECTION_CSV_HEADER: readonly string[] = [
  "series",
  "provider",
  "series_id",
  "unit",
  "date",
  "value",
  "source",
  "as_of",
];

/**
 * Long-format rows for every selected series: one row per observation, gaps kept as
 * empty values (null), never zero. Series order is the selection order.
 */
export function selectionCsvRows(items: readonly SelectionSeries[]): (string | number | null)[][] {
  const rows: (string | number | null)[][] = [];
  for (const item of items) {
    for (const obs of item.observations) {
      rows.push([
        item.label,
        item.provider,
        item.seriesId,
        item.unit ?? "",
        obs.date,
        obs.value,
        item.source ?? "",
        item.asOf ?? "",
      ]);
    }
  }
  return rows;
}

/** One line stating what the recession shading means for this chart, or why it is absent. */
export function recessionNote(recessions: DexpRecessions | null | undefined, shown: boolean): string {
  if (!shown) return "Recession shading off.";
  if (!recessions) return "Recession dates not loaded for this series.";
  if (recessions.status !== "ok") {
    return `Recession dates unavailable${recessions.reason ? `: ${recessions.reason}` : ""}.`;
  }
  const base = `US recessions (NBER dates, FRED USREC) through ${recessions.as_of ?? "unknown"}, shaded as a reference for any series.`;
  const last = lastRecession(recessions.periods ?? [], recessions.as_of ?? null);
  if (!last) return `${base} No recession period in the window.`;
  const span = last.trough
    ? `Last peak ${last.peak}, last trough ${last.trough}`
    : `Recession since ${last.peak}, ongoing (no trough yet)`;
  return `${base} ${span}. Peak is the month before the first recession month; trough is the last recession month.`;
}
