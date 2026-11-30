/**
 * PERF fee view — pure helpers (no DOM, no network).
 *
 * The backend (`PERF` handler) does the arithmetic; these helpers only parse
 * what the user types into the input (for a live count and a plain-language
 * hint) and format the returned statistics. A value the backend did not return
 * is a gap ("—"), never a zero.
 */
import { formatMissing, formatNumberFixed, formatPercent } from "@/lib/format";

export type FeeStatUnit = "pct" | "ratio" | "multiple";

export interface FeeStatRow {
  key: string;
  label: string;
  unit: FeeStatUnit;
  gross: number | null;
  net: number | null;
  drag: number | null;
}

export interface ReturnsParse {
  /** Parsed monthly returns in percent (commas, spaces, semicolons or new lines). */
  values: number[];
  /** Tokens that are not numbers, named so the user can fix them. */
  invalid: string[];
}

const SEPARATORS = /[\s,;]+/;
// Plain decimal notation only (optional sign, optional exponent), the same forms the
// backend's float() accepts. Number() would also accept hex ("0x10") and "Infinity".
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** Split the textarea into monthly percentages. Empty text yields no values and no errors. */
export function parseReturnsInput(text: string): ReturnsParse {
  const values: number[] = [];
  const invalid: string[] = [];
  for (const raw of text.trim().split(SEPARATORS)) {
    if (raw === "") continue;
    const token = raw.replace(/%$/, "");
    const n = Number(token);
    if (token === "" || !DECIMAL.test(token) || !Number.isFinite(n)) {
      invalid.push(raw);
      continue;
    }
    values.push(n);
  }
  return { values, invalid };
}

/** Format one statistic by its unit. Missing values read as an em dash. */
export function formatFeeStat(value: number | null | undefined, unit: FeeStatUnit): string {
  if (value == null || !Number.isFinite(value)) return formatMissing;
  if (unit === "pct") return formatPercent(value, { fromFraction: true, digits: 2 });
  if (unit === "multiple") return formatNumberFixed(value, 3);
  return formatNumberFixed(value, 2);
}

/** Signed fee drag: how much the fees take off each statistic (gross minus net). */
export function formatFeeDrag(value: number | null | undefined, unit: FeeStatUnit): string {
  if (value == null || !Number.isFinite(value)) return formatMissing;
  const body = formatFeeStat(Math.abs(value), unit);
  if (value === 0) return body;
  return `${value > 0 ? "−" : "+"}${body}`;
}

/** Plain-language count line under the input. */
export function returnsCountHint(parse: ReturnsParse): string {
  if (parse.values.length === 0 && parse.invalid.length === 0) {
    return "Enter monthly returns in percent, for example 1.2, -0.8, 2.1.";
  }
  if (parse.invalid.length > 0) {
    return `Not a number: ${parse.invalid.slice(0, 5).join(", ")}${parse.invalid.length > 5 ? " …" : ""}`;
  }
  return `${parse.values.length} monthly return${parse.values.length === 1 ? "" : "s"} entered`;
}
