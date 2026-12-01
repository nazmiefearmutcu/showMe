/**
 * Reads rows, time series and single fields out of a function result.
 *
 * Function outputs differ in shape (rows at the top level, under data, or a bare
 * array). These helpers accept any of them and never invent a value: a missing or
 * non-numeric point becomes null, which the charts draw as a gap.
 */
import type { TsPoint } from "@/viz";

export type Row = Record<string, unknown>;

export interface ResultLike {
  rows?: unknown;
  data?: unknown;
  series?: unknown;
}

const TIME_KEYS = [
  "date",
  "time",
  "timestamp",
  "datetime",
  "as_of",
  "period",
  "t",
  "ts",
  "day",
  "month",
];

/** Rows of a result: `rows`, then `data.rows`, then `data` itself when it is an array of objects. */
export function extractRows(result: ResultLike | null | undefined): Row[] {
  if (!result) return [];
  const direct = asRowArray(result.rows);
  if (direct.length) return direct;
  const data = result.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const nested = asRowArray((data as Row).rows);
    if (nested.length) return nested;
    const series = asRowArray((data as Row).series);
    if (series.length) return series;
    return [];
  }
  return asRowArray(data);
}

function asRowArray(value: unknown): Row[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (row): row is Row => row !== null && typeof row === "object" && !Array.isArray(row),
  );
}

/** A finite number, or null. Numeric strings are accepted; NaN, Infinity and blanks are not. */
export function numericValue(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Largest instant a JavaScript Date can hold (ECMA-262). Beyond it toISOString throws. */
const MAX_EPOCH_MS = 8.64e15;

/**
 * Epoch milliseconds from an ISO string, a date string or an epoch number (seconds or ms).
 * Returns null for anything that is not a real, representable instant.
 */
export function timeValue(value: unknown): number | null {
  let ms: number;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    ms = value < 1e12 ? value * 1000 : value;
  } else if (typeof value === "string" && value.trim() !== "") {
    ms = Date.parse(value);
    if (Number.isNaN(ms)) return null;
  } else {
    return null;
  }
  return Math.abs(ms) <= MAX_EPOCH_MS ? ms : null;
}

export interface SeriesExtract {
  points: TsPoint[];
  timeKey: string;
  valueKey: string;
  gaps: number;
}

export type SeriesResult =
  { ok: true; series: SeriesExtract } | { ok: false; reason: string };

/**
 * Builds chart points from rows. The value column is `field` when given, otherwise
 * the first numeric column that is not the time column. Rows without a usable time
 * are dropped; rows with a usable time but a missing value keep a null (a gap).
 */
export function extractSeries(rows: Row[], field = ""): SeriesResult {
  if (rows.length === 0) return { ok: false, reason: "The function returned no rows." };
  const keys = Object.keys(rows[0]);
  const timeKey = keys.find(
    (k) => TIME_KEYS.includes(k.toLowerCase()) && timeValue(rows[0][k]) !== null,
  );
  if (!timeKey) return { ok: false, reason: "No date or time column in the result." };
  if (field && !keys.includes(field)) {
    return { ok: false, reason: `Column "${field}" is not in the result.` };
  }
  const valueKey =
    field || keys.find((k) => k !== timeKey && numericValue(rows[0][k]) !== null);
  if (!valueKey) return { ok: false, reason: "No numeric column in the result." };
  let gaps = 0;
  const points: TsPoint[] = [];
  for (const row of rows) {
    const t = timeValue(row[timeKey]);
    if (t === null) continue;
    const v = numericValue(row[valueKey]);
    if (v === null) gaps += 1;
    points.push({ t, v });
  }
  points.sort((a, b) => a.t - b.t);
  if (points.length === 0) return { ok: false, reason: "No row has a usable date." };
  return { ok: true, series: { points, timeKey, valueKey, gaps } };
}

/** One value from a result: `data[field]`, else the first row's column. Null when absent. */
export function pickField(result: ResultLike | null | undefined, field: string): unknown {
  if (!result || !field) return null;
  const data = result.data;
  if (data && typeof data === "object" && !Array.isArray(data) && field in (data as Row)) {
    const value = (data as Row)[field];
    return value === undefined ? null : value;
  }
  const rows = extractRows(result);
  if (rows.length && field in rows[0]) return rows[0][field] ?? null;
  return null;
}

/**
 * A fundamental block's field from an FA output. FA returns its ratios under `ratios`
 * (return_on_equity, gross_margin, ...), so a plain key is looked up there as well as at the top
 * level. A dotted path such as "ratios.current_ratio" is followed as written. Missing keys give
 * null, never a guess.
 */
export function pickFundamental(result: ResultLike | null | undefined, field: string): unknown {
  const key = field.trim();
  if (!result || !key) return null;
  if (key.includes(".")) {
    let node: unknown = result.data;
    for (const part of key.split(".")) {
      if (!node || typeof node !== "object" || Array.isArray(node)) return null;
      node = (node as Row)[part];
    }
    return node === undefined ? null : node;
  }
  const top = pickField(result, key);
  if (top !== null) return top;
  const data = result.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const ratios = (data as Row).ratios;
    if (ratios && typeof ratios === "object" && !Array.isArray(ratios)) {
      const value = (ratios as Row)[key];
      return value === undefined ? null : value;
    }
  }
  return null;
}

/**
 * One key statistic from a DES output. DES groups its overview stats as
 * `key_stats.groups[].items[]` with `key`, `value` and `unit`; the first item whose key matches
 * is returned. A key the provider did not return, or a missing group, gives null, never a guess.
 */
export function pickKeyStat(result: ResultLike | null | undefined, key: string): unknown {
  const wanted = key.trim();
  const data = result?.data;
  if (!wanted || !data || typeof data !== "object" || Array.isArray(data)) return null;
  const stats = (data as Row).key_stats;
  if (!stats || typeof stats !== "object" || Array.isArray(stats)) return null;
  const groups = (stats as Row).groups;
  if (!Array.isArray(groups)) return null;
  for (const group of groups) {
    if (!group || typeof group !== "object") continue;
    const items = (group as Row).items;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      if ((item as Row).key === wanted) return (item as Row).value ?? null;
    }
  }
  return null;
}

/** Value and column names of the first rows, for a table that shows the first few columns. */
export function tableColumns(rows: Row[], maxColumns = 6): string[] {
  if (rows.length === 0) return [];
  return Object.keys(rows[0])
    .filter((k) =>
      rows.some(
        (r) => r[k] === null || ["string", "number", "boolean"].includes(typeof r[k]),
      ),
    )
    .slice(0, maxColumns);
}

/** Display text for a cell: finite numbers as given, booleans as yes or no, and missing values as an em dash. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "—";
  if (typeof value === "boolean") return value ? "yes" : "no";
  return String(value);
}
