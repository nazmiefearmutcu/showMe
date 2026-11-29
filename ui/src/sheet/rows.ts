/**
 * Small pure helpers shared by the SHEET pane: import cell mapping, unique sheet
 * names, and the text a cell shows in the formula bar.
 */
import type { RawInput } from "./index";
import type { ImportCell } from "./io";

/**
 * Converts import cells to the strings Workbook.importRows expects.
 * typed = true (XLSX): text is escaped so "007" and "=x" stay text; numbers and booleans
 * keep their exact value. typed = false (CSV, pane tables): strings are parsed like typed
 * input, so "12" becomes a number and "=A1+1" becomes a formula.
 */
export function toEngineRows(
  rows: ReadonlyArray<ReadonlyArray<ImportCell>>,
  typed: boolean,
): string[][] {
  return rows.map((row) =>
    row.map((cell) => {
      if (cell === null) return "";
      if (typeof cell === "number") return String(cell);
      if (typeof cell === "boolean") return cell ? "TRUE" : "FALSE";
      if (cell === "") return "";
      return typed ? `'${cell}` : cell;
    }),
  );
}

/** Sheet name made unique among `existing` (case-insensitive) by adding " 2", " 3"... */
export function uniqueSheetName(base: string, existing: readonly string[]): string {
  const cleaned = base
    .replace(/[[\]:*?/\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^'+|'+$/g, "")
    .trim();
  const stem = (cleaned || "Sheet").slice(0, 31);
  const taken = new Set(existing.map((n) => n.toLowerCase()));
  if (!taken.has(stem.toLowerCase())) return stem;
  for (let n = 2; ; n++) {
    const suffix = ` ${n}`;
    const candidate = stem.slice(0, 31 - suffix.length) + suffix;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/** Text shown in the formula bar for a stored raw input (a formula keeps its '='). */
export function draftOf(raw: RawInput | undefined): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "boolean") return raw ? "TRUE" : "FALSE";
  return String(raw);
}
