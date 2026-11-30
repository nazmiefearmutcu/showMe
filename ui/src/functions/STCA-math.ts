/**
 * STCA pure helpers: topics, province lists, request parameters and number
 * formatting for the Statistics Canada pane. No React, no network.
 *
 * The province lists mirror the backend presets (explorer/presets.py): a
 * series answers only the provinces it carries, and the pane offers exactly
 * those so the user never asks for a province the WDS cannot give.
 */

export type StcaTopic = "gdp" | "cpi" | "labour" | "housing";

export interface StcaPresetChoice {
  key: string;
  label: string;
}

export interface StcaTopicDef {
  id: StcaTopic;
  label: string;
  presets: readonly StcaPresetChoice[];
}

export const STCA_TOPICS: readonly StcaTopicDef[] = [
  {
    id: "gdp",
    label: "GDP",
    presets: [
      { key: "statcan-gdp", label: "Monthly, Canada (SAAR, chained 2017 dollars)" },
      { key: "statcan-gdp-provincial", label: "Annual, by province (basic prices)" },
    ],
  },
  {
    id: "cpi",
    label: "CPI",
    presets: [{ key: "statcan-cpi", label: "CPI, all items (Canada)" }],
  },
  {
    id: "labour",
    label: "Labour force",
    presets: [
      {
        key: "statcan-labour-force",
        label: "Labour force, 15 and over, seasonally adjusted",
      },
    ],
  },
  {
    id: "housing",
    label: "Housing starts",
    presets: [{ key: "statcan-housing-starts", label: "Housing starts, SAAR (all areas)" }],
  },
];

export const STCA_RANGES = ["5Y", "10Y", "20Y", "50Y", "MAX"] as const;
export type StcaRange = (typeof STCA_RANGES)[number];
export const DEFAULT_STCA_RANGE: StcaRange = "10Y";
export const DEFAULT_STCA_PRESET = "statcan-gdp";

const CANADA = "Canada";
const PROVINCES_WITH_TERRITORIES: readonly string[] = [
  CANADA,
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
const PROVINCES_WITHOUT_TERRITORIES: readonly string[] = PROVINCES_WITH_TERRITORIES.slice(
  0,
  11,
);

/** Provinces a preset carries. An empty list means the series is national (Canada) only. */
export function provincesFor(presetKey: string): readonly string[] {
  switch (presetKey) {
    case "statcan-gdp-provincial":
      return PROVINCES_WITH_TERRITORIES;
    case "statcan-labour-force":
    case "statcan-housing-starts":
      return PROVINCES_WITHOUT_TERRITORIES;
    default:
      return [];
  }
}

export function topicOf(presetKey: string): StcaTopicDef {
  return (
    STCA_TOPICS.find((topic) => topic.presets.some((preset) => preset.key === presetKey)) ??
    STCA_TOPICS[0]
  );
}

/** A province the chosen preset carries, else Canada. */
export function resolveProvince(presetKey: string, requested: string): string {
  const provinces = provincesFor(presetKey);
  if (provinces.length === 0) return CANADA;
  return provinces.includes(requested) ? requested : CANADA;
}

export interface SeriesRequest {
  preset: string;
  province: string;
  range: StcaRange;
  /** A vector typed or picked from the finder; when set the preset is not sent. */
  vector?: string | null;
}

/** Request parameters for the STCA series mode. */
export function seriesParams(request: SeriesRequest): Record<string, unknown> {
  if (request.vector) {
    return { mode: "series", vector: request.vector, date_range: request.range };
  }
  const province = resolveProvince(request.preset, request.province);
  const params: Record<string, unknown> = {
    mode: "series",
    preset: request.preset,
    date_range: request.range,
  };
  if (provincesFor(request.preset).length > 0) params.province = province;
  return params;
}

/** Request parameters for the vector finder; null when the query is too short to search. */
export function findParams(query: string): Record<string, unknown> | null {
  const text = query.trim().replace(/\s+/g, " ");
  if (text.length < 3) return null;
  return { mode: "find", query: text };
}

/** A vector id as the backend shows it (v41690973). Anything else is not a vector. */
export function isVectorId(value: string): boolean {
  return /^v\d{1,12}$/i.test(value.trim());
}

const VALUE_FORMAT = new Intl.NumberFormat("en-CA", { maximumFractionDigits: 2 });

/** A value with thousands separators, or an em dash for a gap. Never zero for a gap. */
export function formatStcaValue(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return VALUE_FORMAT.format(value);
}

/** A signed change with an explicit sign, or an em dash for a gap. */
export function formatStcaChange(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const text = VALUE_FORMAT.format(Math.abs(value));
  if (value > 0) return `+${text}`;
  if (value < 0) return `−${text}`;
  return text;
}

/** The dashed table number for display, or an em dash when the WDS did not name one. */
export function tableLabel(table: string | null | undefined): string {
  return table && table.length > 0 ? table : "—";
}

export interface ObservationLike {
  date: string;
  value: number | null;
}

/** Chart points from observations; a gap stays a gap (v: null). */
export function toPoints(
  observations: readonly ObservationLike[] | null | undefined,
): { t: number; v: number | null }[] {
  if (!observations) return [];
  const points: { t: number; v: number | null }[] = [];
  for (const item of observations) {
    const t = Date.parse(item.date);
    if (!Number.isFinite(t)) continue;
    points.push({
      t,
      v: typeof item.value === "number" && Number.isFinite(item.value) ? item.value : null,
    });
  }
  return points;
}

/** A Statistics Canada table number as typed (14-10-0287, 14100287, with or without dashes). */
export function isTableNumber(value: string): boolean {
  const digits = value.trim().replace(/-/g, "");
  return /^\d{8}$/.test(digits);
}

/** The dashed table number for a typed value, or null when it is not a table number. */
export function normaliseTable(value: string): string | null {
  const digits = value.trim().replace(/-/g, "");
  if (!/^\d{8}$/.test(digits)) return null;
  return `${digits.slice(0, 2)}-${digits.slice(2, 4)}-${digits.slice(4)}`;
}

/** Request parameters for the cube mode (a table's dimensions and members). */
export function cubeParams(table: string): Record<string, unknown> | null {
  const normal = normaliseTable(table);
  if (normal === null) return null;
  return { mode: "cube", table: normal };
}

/**
 * The filter text the backend parses, from one member chosen per dimension.
 * A dimension left on its first member is not sent; the answer names it as a default.
 */
export function filterText(selections: Readonly<Record<string, string>>): string {
  return Object.entries(selections)
    .filter(([, member]) => member.length > 0)
    .map(([dimension, member]) => `${dimension} = ${member}`)
    .join("; ");
}

/** Request parameters for the table series (a table with member filters). */
export function tableSeriesParams(
  table: string,
  selections: Readonly<Record<string, string>>,
  range: StcaRange,
): Record<string, unknown> | null {
  const normal = normaliseTable(table);
  if (normal === null) return null;
  const params: Record<string, unknown> = { mode: "series", table: normal, date_range: range };
  const filters = filterText(selections);
  if (filters) params.filters = filters;
  return params;
}
