/**
 * Cell links: the sheet-to-model direction of the SHEET <-> DCF/WACC bridge.
 *
 * model-outputs.ts carries model results into SHEET (MODEL(code, name)). This module
 * carries sheet cells the other way: a model input can be bound to a reference such as
 * `Sheet1!B3`, and the pane reads that cell's number on every render.
 *
 * SHEET publishes its open workbook here on each recalculation (publishSheetSource), so a
 * model pane always reads the values currently on screen. The accessor is read-only: the
 * model side can read a cell, never write one. Nothing is persisted; a closed SHEET yields
 * the "no_workbook" state, which the pane shows instead of a stale value.
 *
 * Honesty rules: a link never turns an empty or text cell into zero. Every reading says why
 * it has no number (unlinked, no workbook, missing sheet, invalid reference, not numeric),
 * and the caller then falls back to the typed value with that reason shown.
 */

import { parseCellPart } from "./address";
import { isError, type Scalar } from "./values";

/** The read side of a workbook. Workbook satisfies it structurally; nothing here writes. */
export interface SheetCellSource {
  readonly sheetNames: readonly string[];
  getValue(sheet: string, row: number, col: number): Scalar;
}

type Listener = () => void;

let active: { readonly source: SheetCellSource; readonly asOf: string | null } | null =
  null;
let version = 0;
const listeners = new Set<Listener>();

function notify(): void {
  version += 1;
  for (const fn of listeners) fn();
}

/**
 * Publishes the open workbook (or null when SHEET closes). SHEET calls this on every
 * recalculation; each call notifies linked panes so they re-read their cells.
 */
export function publishSheetSource(
  source: SheetCellSource | null,
  asOf: string | null,
): void {
  active = source ? { source, asOf } : null;
  notify();
}

/** A number that changes whenever the published workbook changes. Used with useSyncExternalStore. */
export function getSheetLinkVersion(): number {
  return version;
}

/** Calls `fn` after any publish. Returns the unsubscribe function. */
export function subscribeSheetLinks(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export type SheetRefParse =
  | {
      readonly ok: true;
      readonly sheet: string;
      readonly address: string;
      readonly row: number;
      readonly col: number;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Parses `Sheet1!B3` or `'My sheet'!$B$3`. The sheet part is required: a bare `B3` could mean
 * any sheet, so it is refused with the form to use instead.
 */
export function parseSheetCellRef(text: string): SheetRefParse {
  const raw = text.trim();
  if (raw === "") return { ok: false, reason: "No cell linked." };
  const bang = raw.lastIndexOf("!");
  if (bang <= 0) {
    return { ok: false, reason: `"${raw}" needs a sheet name, for example Sheet1!B3.` };
  }
  let sheet = raw.slice(0, bang).trim();
  if (sheet.startsWith("'") && sheet.endsWith("'") && sheet.length >= 2) {
    sheet = sheet.slice(1, -1).replace(/''/g, "'");
  }
  const address = raw.slice(bang + 1).trim();
  if (sheet === "")
    return { ok: false, reason: `"${raw}" needs a sheet name, for example Sheet1!B3.` };
  const part = parseCellPart(address.replace(/\$/g, ""));
  if (!part)
    return { ok: false, reason: `"${address}" is not a cell address, for example B3.` };
  return {
    ok: true,
    sheet,
    address: address.replace(/\$/g, "").toUpperCase(),
    row: part.row,
    col: part.col,
  };
}

export type SheetCellReading =
  | { readonly status: "unlinked" }
  | { readonly status: "no_workbook"; readonly ref: string }
  | { readonly status: "invalid_ref"; readonly ref: string; readonly reason: string }
  | { readonly status: "missing_sheet"; readonly ref: string; readonly sheet: string }
  | { readonly status: "not_numeric"; readonly ref: string; readonly reason: string }
  | {
      readonly status: "linked";
      readonly ref: string;
      readonly sheet: string;
      readonly address: string;
      readonly value: number;
      readonly asOf: string | null;
    };

/**
 * Reads the number in a linked cell. Only a finite number in a cell is returned as a value;
 * an empty cell, text, a boolean or an error code is reported as not numeric.
 */
export function readSheetCell(refText: string): SheetCellReading {
  const ref = refText.trim();
  if (ref === "") return { status: "unlinked" };
  const parsed = parseSheetCellRef(ref);
  if (!parsed.ok) return { status: "invalid_ref", ref, reason: parsed.reason };
  if (!active) return { status: "no_workbook", ref };
  const { source, asOf } = active;
  const sheetKey = parsed.sheet.toLowerCase();
  const sheet = source.sheetNames.find((n) => n.toLowerCase() === sheetKey);
  if (sheet === undefined) return { status: "missing_sheet", ref, sheet: parsed.sheet };
  const value = source.getValue(sheet, parsed.row, parsed.col);
  if (typeof value !== "number" || !Number.isFinite(value)) {
    const reason =
      value === null
        ? `${parsed.address} on ${sheet} is empty.`
        : isError(value)
          ? `${parsed.address} on ${sheet} shows ${value.code}.`
          : `${parsed.address} on ${sheet} is not a number.`;
    return { status: "not_numeric", ref, reason };
  }
  return { status: "linked", ref, sheet, address: parsed.address, value, asOf };
}

/** Test helper: forgets the published workbook and listeners. */
export function resetSheetLinksForTests(): void {
  active = null;
  version = 0;
  listeners.clear();
}
