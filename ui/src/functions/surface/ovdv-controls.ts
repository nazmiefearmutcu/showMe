/**
 * OVDV control strip: built from the OVDV seed manifest, not hand-written.
 *
 * The four strip controls (DTE min, DTE max, strike window, IV method) are read
 * from `manifest.inputs` for their label, description, control kind, options and
 * bounds, and from `manifest.defaults` for the seed default. Pure functions only.
 * An unset control sends nothing, so the backend's seed default applies and the
 * caption says so.
 */
import type { FunctionManifest, InputSpec } from "@/manifest/types";
import { sourceCaption } from "./control-source";

export const OVDV_STRIP_NAMES = [
  "dte_min",
  "dte_max",
  "strike_window_pct",
  "iv_method",
  "risk_reversal_25d",
  "butterfly_25d",
] as const;
export type OvdvStripName = (typeof OVDV_STRIP_NAMES)[number];

export interface OvdvStripControl {
  name: OvdvStripName;
  /** Label straight from the seed (e.g. "DTE min", "IV method"). */
  label: string;
  /** Help text straight from the seed. */
  description: string;
  kind: "number" | "select";
  /** Select options as the seed declares them (values sent to the backend). */
  options: string[];
  min: number | null;
  max: number | null;
  step: number | null;
  unit: string | null;
  /** Seed default; null when the seed declares none (an empty DTE bound). */
  seedDefault: string | number | null;
}

const IV_METHOD_LABELS: Record<string, string> = {
  realized_stdev: "Realized stdev",
  realized_ewma: "Realized EWMA (λ 0.94)",
};

/** Display label for a seed option; unknown seed values show as-is. */
export function ovdvOptionLabel(name: OvdvStripName, value: string): string {
  if (name === "iv_method") return IV_METHOD_LABELS[value] ?? value;
  return value;
}

/** The strip controls the seed declares, in strip order. Empty until the manifest loads. */
export function ovdvStripFromManifest(
  manifest: Pick<FunctionManifest, "inputs" | "defaults"> | null | undefined,
): OvdvStripControl[] {
  if (!manifest) return [];
  const out: OvdvStripControl[] = [];
  for (const name of OVDV_STRIP_NAMES) {
    const spec: InputSpec | undefined = manifest.inputs.find(
      (input) => input.name === name,
    );
    if (!spec) continue;
    const raw: unknown = manifest.defaults?.[name];
    const seedDefault = typeof raw === "number" || typeof raw === "string" ? raw : null;
    out.push({
      name,
      label: spec.label,
      description: spec.description,
      kind: spec.control === "select" ? "select" : "number",
      options: Array.isArray(spec.options) ? spec.options.map((o) => String(o)) : [],
      min: typeof spec.min === "number" ? spec.min : null,
      max: typeof spec.max === "number" ? spec.max : null,
      step: typeof spec.step === "number" ? spec.step : null,
      unit: spec.unit ?? null,
      seedDefault,
    });
  }
  return out;
}

/** The user's current values for the strip. DTE bounds are text so "blank" is distinct from 0. */
export interface OvdvControlValues {
  dteMin: string;
  dteMax: string;
  strikeWindowPct: number;
  ivMethod: string;
}

/** Parse an optional number field. Blank or invalid text is "not set" (null); the backend names bad values. */
export function parseOptionalNumber(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

/** Parse a DTE field (an optional number of days). */
export const parseDteField = parseOptionalNumber;

/**
 * Caption for a 25Δ quote. Blank is "not quoted": the seed's placeholder quotes are
 * never used, so a blank field can never draw a smile. A typed decimal is shown with
 * its vol-point reading so 0.002 reads as 0.2 vol points.
 */
export function quoteCaption(text: string): string {
  const value = parseOptionalNumber(text);
  if (value == null) return "not quoted (blank)";
  return `${Number((value * 100).toFixed(4))} vol pts (you)`;
}

/** Caption for the strike window: seed default or the user's value next to it. */
export function strikeCaption(current: number, seedDefault: number): string {
  const label = (w: number) => (w === 0 ? "All delta buckets" : `± ${w}% of forward`);
  return sourceCaption({
    current: label(current),
    defaultLabel: label(seedDefault),
    isDefault: current === seedDefault,
  });
}

/** Caption for the IV method: seed default or the user's choice next to it. */
export function ivCaption(current: string, seedDefault: string): string {
  return sourceCaption({
    current: ovdvOptionLabel("iv_method", current),
    defaultLabel: ovdvOptionLabel("iv_method", seedDefault),
    isDefault: current === seedDefault,
  });
}

/** Caption for a DTE bound: blank means no bound, otherwise the user's days. */
export function dteCaption(text: string, bound: "min" | "max"): string {
  const value = parseDteField(text);
  if (value == null)
    return bound === "min" ? "no lower bound (seed)" : "no upper bound (seed)";
  return `${value} days (you)`;
}

/** The OVDV period controls: the realized-vol history window (lookback, or a start/end range). */
export const OVDV_PERIOD_NAMES = ["lookback", "start_date", "end_date"] as const;
export type OvdvPeriodName = (typeof OVDV_PERIOD_NAMES)[number];

/** What the Period row holds: the lookback preset id, and the two ISO date strings ("" when blank). */
export interface OvdvPeriodValues {
  lookback: string;
  start: string;
  end: string;
}

/** Display text for a lookback preset id; unknown ids show as-is. */
const LOOKBACK_LABELS: Record<string, string> = {
  "1D": "1 day",
  "5D": "5 days",
  "1M": "1 month",
  "3M": "3 months",
  "1Y": "1 year",
};
export function ovdvLookbackLabel(id: string): string {
  return LOOKBACK_LABELS[id] ?? id;
}

/** The lookback choices and seed default as the OVDV seed declares them. */
export function ovdvLookbackFromSeed(
  manifest: Pick<FunctionManifest, "inputs" | "defaults"> | null | undefined,
): { options: string[]; seedDefault: string | null } {
  if (!manifest) return { options: [], seedDefault: null };
  const spec = manifest.inputs.find((input) => input.name === "lookback");
  const options = Array.isArray(spec?.options) ? spec.options.map((o) => String(o)) : [];
  const raw: unknown = manifest.defaults?.lookback;
  const seedDefault = typeof raw === "string" && options.includes(raw) ? raw : null;
  return { options, seedDefault };
}

/** True for a complete YYYY-MM-DD calendar date (what a date input yields). */
export function isIsoDay(text: string): boolean {
  const trimmed = text.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return false;
  const parsed = new Date(`${trimmed}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === trimmed;
}

/**
 * Query parameters for the Period row. A date range overrides the lookback, so when a
 * start date is set the lookback is not sent. Blank or incomplete dates are not sent.
 * The seed's default lookback sends nothing.
 */
export function ovdvPeriodRequestParams(
  values: OvdvPeriodValues,
  seedLookback: string | null,
): { lookback?: string; start_date?: string; end_date?: string } {
  const out: { lookback?: string; start_date?: string; end_date?: string } = {};
  const start = values.start.trim();
  const end = values.end.trim();
  if (!isIsoDay(start) && values.lookback && values.lookback !== seedLookback) {
    out.lookback = values.lookback;
  }
  if (isIsoDay(start)) out.start_date = start;
  if (isIsoDay(end)) out.end_date = end;
  return out;
}

/**
 * Caption for the Period row: the applied history in words. Dates say they override the
 * lookback; an end date alone counts the lookback back from it; otherwise the lookback
 * is shown next to the seed default it replaced.
 */
export function ovdvPeriodCaption(values: OvdvPeriodValues, seedLookback: string | null): string {
  const start = values.start.trim();
  const end = values.end.trim();
  const startSet = isIsoDay(start);
  const endSet = isIsoDay(end);
  if (startSet) {
    const to = endSet ? end : "the latest close";
    return `From ${start} to ${to} (dates override the lookback)`;
  }
  const lookbackText = ovdvLookbackLabel(values.lookback);
  if (endSet) return `${lookbackText} of history back from ${end}`;
  return sourceCaption({
    current: lookbackText,
    defaultLabel: seedLookback ? ovdvLookbackLabel(seedLookback) : lookbackText,
    isDefault: values.lookback === seedLookback,
  });
}

/** The history window the backend applied, from the OVDV payload's `history` block. */
export interface OvdvAppliedHistory {
  source?: string | null;
  lookback?: string | null;
  lookback_source?: string | null;
  start_date?: string | null;
  end_date?: string | null;
}

/**
 * Caption for the Period row from what the backend actually applied. The row shows this
 * once a response arrives, so an inverted or malformed range (ignored by the backend) is
 * never described as applied; its warning is listed beside the controls.
 */
export function ovdvAppliedPeriodCaption(history: OvdvAppliedHistory): string {
  const start = history.start_date ?? null;
  const end = history.end_date ?? null;
  if (history.source === "date_range" && start) {
    return `From ${start} to ${end ?? "the latest close"} (dates override the lookback)`;
  }
  if (!history.lookback) return "History window not reported";
  const lookbackText = ovdvLookbackLabel(history.lookback);
  const seedNote = history.lookback_source === "seed_default" ? " (seed default)" : "";
  if (end) return `${lookbackText} of history back from ${end}${seedNote}`;
  return `${lookbackText} of history${seedNote}`;
}
