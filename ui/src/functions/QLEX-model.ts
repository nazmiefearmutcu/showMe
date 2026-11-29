/**
 * QLEX pure helpers: catalogue types, the searchable module tree, generated
 * parameter forms (values in, validated payload out), the result shapes the
 * table / chart / JSON / CSV views read, and CSV rows.
 *
 * Nothing here fetches or invents a number: a value that is absent stays null
 * and renders as a dash.
 */
import type { SurfaceData } from "@/viz";

export const QLEX_SOURCE_NOTE = "Computed locally from the inputs typed here; no network.";
export const QLEX_SERIES_LIMIT = 25;
export const DASH = "—";

export type ParamKind = "number" | "integer" | "choice" | "list";

export interface CatalogueParam {
  name: string;
  label: string;
  kind: ParamKind;
  default: string | number | null;
  required: boolean;
  unit: string;
  description: string;
  min?: number;
  max?: number;
  choices?: string[];
}

export interface CatalogueEndpoint {
  id: string;
  module: string;
  title: string;
  description: string;
  params: CatalogueParam[];
  assumptions: string[];
  source: string;
}

export interface CatalogueModule {
  id: string;
  title: string;
  count: number;
}

export interface Catalogue {
  modules: CatalogueModule[];
  endpoints: CatalogueEndpoint[];
  count: number;
}

export interface ResultSeries {
  name: string;
  unit: string;
  x_label: string;
  points: Array<[number, number | null]>;
}

export interface ResultError {
  param: string;
  message: string;
}

export interface RunResult {
  status: string;
  endpoint: string;
  title?: string;
  module?: string;
  inputs?: Record<string, unknown>;
  outputs: Record<string, unknown>;
  rows: Array<Record<string, unknown>>;
  series: ResultSeries[];
  warnings: string[];
  errors: ResultError[];
  assumptions: string[];
  source: string;
  as_of: string | null;
}

/** Module tree node: a module with the endpoints that match the search. */
export interface ModuleGroup {
  id: string;
  title: string;
  endpoints: CatalogueEndpoint[];
}

/** Case-insensitive search over the endpoint id, title, description and module title. */
export function filterEndpoints(
  endpoints: readonly CatalogueEndpoint[],
  modules: readonly CatalogueModule[],
  query: string,
): CatalogueEndpoint[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...endpoints];
  const moduleTitle = new Map(modules.map((m) => [m.id, m.title]));
  return endpoints.filter((e) =>
    [e.id, e.title, e.description, moduleTitle.get(e.module) ?? e.module].some((text) =>
      text.toLowerCase().includes(q),
    ),
  );
}

/** Groups matching endpoints under their module, in catalogue module order; empty modules are dropped. */
export function groupByModule(
  endpoints: readonly CatalogueEndpoint[],
  modules: readonly CatalogueModule[],
): ModuleGroup[] {
  return modules
    .map((m) => ({
      id: m.id,
      title: m.title,
      endpoints: endpoints.filter((e) => e.module === m.id),
    }))
    .filter((g) => g.endpoints.length > 0);
}

/** Initial text values for an endpoint's form: defaults as text, required inputs blank. */
export function initialValues(endpoint: CatalogueEndpoint): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of endpoint.params) {
    out[p.name] = p.default === null || p.default === undefined ? "" : String(p.default);
  }
  return out;
}

export type PayloadResult =
  | { ok: true; params: Record<string, string | number> }
  | { ok: false; errors: ResultError[] };

/**
 * Turns form text into the run payload. Numbers are parsed here and checked against the
 * schema bounds so a bad field is named before the request is sent; the server validates
 * again. A blank optional field is omitted so the server default applies.
 */
export function buildPayload(
  endpoint: CatalogueEndpoint,
  values: Record<string, string>,
): PayloadResult {
  const params: Record<string, string | number> = {};
  const errors: ResultError[] = [];
  for (const p of endpoint.params) {
    const raw = (values[p.name] ?? "").trim();
    if (raw === "") {
      if (p.required) errors.push({ param: p.name, message: `${p.label} is required.` });
      continue;
    }
    if (p.kind === "choice") {
      if (p.choices && !p.choices.includes(raw)) {
        errors.push({
          param: p.name,
          message: `${p.label} must be one of: ${p.choices.join(", ")}.`,
        });
      } else {
        params[p.name] = raw;
      }
      continue;
    }
    if (p.kind === "list") {
      params[p.name] = raw;
      continue;
    }
    const num = Number(raw);
    if (!Number.isFinite(num)) {
      errors.push({ param: p.name, message: `${p.label} must be a number.` });
      continue;
    }
    if (p.kind === "integer" && !Number.isInteger(num)) {
      errors.push({ param: p.name, message: `${p.label} must be a whole number.` });
      continue;
    }
    if (p.min !== undefined && num < p.min) {
      errors.push({ param: p.name, message: `${p.label} must be at least ${p.min}.` });
      continue;
    }
    if (p.max !== undefined && num > p.max) {
      errors.push({ param: p.name, message: `${p.label} must be at most ${p.max}.` });
      continue;
    }
    params[p.name] = num;
  }
  return errors.length ? { ok: false, errors } : { ok: true, params };
}

/** Number text for the table: a finite number in fixed notation, a dash for null or non-numeric. */
export function fmtValue(value: unknown, decimals = 6): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" && Number.isFinite(value)) {
    const abs = Math.abs(value);
    if (abs !== 0 && (abs >= 1e9 || abs < 1e-4)) return value.toExponential(4);
    return Number(value.toFixed(decimals)).toString();
  }
  if (typeof value === "string" && value !== "") return value;
  return DASH;
}

export interface OutputRow {
  metric: string;
  value: string;
}

/** Scalar outputs as metric rows, in a stable order. */
export function outputRows(outputs: Record<string, unknown>): OutputRow[] {
  return Object.keys(outputs)
    .sort()
    .map((metric) => ({ metric, value: fmtValue(outputs[metric]) }));
}

/** Column keys of a row table: the union of row keys in first-seen order, capped. */
export function rowColumns(rows: readonly Record<string, unknown>[], cap = 12): string[] {
  const seen: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.includes(key)) seen.push(key);
      if (seen.length >= cap) return seen;
    }
  }
  return seen;
}

/**
 * Numeric-x line data for the kit's SurfaceView "lines" view. All series are placed on the
 * union of their x values (sorted); a series with no value at an x gets a null gap. Returns
 * null when there is nothing to draw.
 */
export function lineData(series: readonly ResultSeries[]): SurfaceData | null {
  const usable = series
    .slice(0, QLEX_SERIES_LIMIT)
    .filter((s) => s.points.some(([, y]) => y !== null && Number.isFinite(y)));
  if (usable.length === 0) return null;
  const xs = Array.from(
    new Set(
      usable.flatMap((s) => s.points.map(([x]) => x).filter((x) => Number.isFinite(x))),
    ),
  ).sort((a, b) => a - b);
  if (xs.length < 2) return null;
  const at = new Map<string, Map<number, number | null>>();
  usable.forEach((s, i) => {
    const m = new Map<number, number | null>();
    for (const [x, y] of s.points) {
      if (Number.isFinite(x)) m.set(x, y === null || !Number.isFinite(y) ? null : y);
    }
    at.set(String(i), m);
  });
  const z = usable.map((_, i) => xs.map((x) => at.get(String(i))?.get(x) ?? null));
  return {
    x: xs,
    y: usable.map((_, i) => i),
    z,
    xLabel: usable[0]?.x_label || "x",
    yLabel: "series",
    zLabel: usable[0]?.unit || "value",
    yTickLabels: usable.map((s) => s.name),
  };
}

/** Flat CSV rows and header: the row table when present, else one row per x across the series. */
export function csvTable(result: RunResult): { header: string[]; rows: unknown[][] } {
  if (result.rows.length > 0) {
    const header = rowColumns(result.rows, 50);
    return { header, rows: result.rows.map((row) => header.map((k) => row[k] ?? null)) };
  }
  if (result.series.length > 0) {
    const data = lineData(result.series);
    if (data) {
      const names = data.yTickLabels ?? [];
      return {
        header: [data.xLabel, ...names],
        rows: data.x.map((x, ix) => [x, ...data.z.map((row) => row[ix] ?? null)]),
      };
    }
  }
  const outs = outputRows(result.outputs);
  return { header: ["metric", "value"], rows: outs.map((r) => [r.metric, r.value]) };
}

/** True when the endpoint returned something a view can show. */
export function hasContent(result: RunResult): boolean {
  return (
    Object.keys(result.outputs).length > 0 ||
    result.rows.length > 0 ||
    result.series.length > 0
  );
}

/** Human title for a run status, used in the notice above the results. */
export function statusNotice(status: string): string | null {
  if (status === "ok") return null;
  if (status === "input_error") return "Check the highlighted inputs";
  if (status === "insufficient_data") return "Not enough data for this run";
  if (status === "fit_failed") return "The fit did not converge";
  return `Run ended with status ${status}`;
}
