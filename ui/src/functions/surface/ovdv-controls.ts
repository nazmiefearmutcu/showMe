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
