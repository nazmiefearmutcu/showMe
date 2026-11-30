/**
 * Builds the table a DataGrid sends to the SHEET pane. The table is exactly
 * what the grid shows: its visible columns (headers as text) and its filtered
 * rows, with raw values. A missing value stays null (a gap), never zero.
 */
import type { ImportCell } from "@/sheet/io";
import type { SheetTableInput } from "@/sheet/bridge";
import type { DataGridColumn } from "./DataGrid";

/** What a DataGrid needs to offer "Send to SHEET" for its table. */
export interface DataGridSheetSource {
  /** Function code of the pane that owns the grid (e.g. "DVD"). */
  sourceCode: string;
  /** Title of the table shown in the sheet stamp. */
  title: string;
  /** ISO observation time; when missing the send is refused with a clear message. */
  asOf: string | null | undefined;
}

/** A cell as the sheet stores it: text, finite numbers, booleans, or null for a gap. */
export function gridCellValue(value: unknown): ImportCell {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * The raw value a column shows: its sortValue accessor when it has one (a
 * column whose cell is derived from several fields), otherwise row[key].
 */
function columnRawValue<T>(column: DataGridColumn<T>, row: T): unknown {
  if (column.sortValue) return column.sortValue(row);
  return (row as unknown as Record<string, unknown>)[column.key];
}

function headerText<T>(column: DataGridColumn<T>): string {
  return typeof column.header === "string" && column.header.trim() !== ""
    ? column.header
    : column.key;
}

/**
 * The SHEET input for a grid. `totalRows` lets the title say when a filter
 * narrowed the rows, so a sent table never looks like the whole data set.
 */
export function gridSheetTable<T>(
  source: DataGridSheetSource,
  columns: readonly DataGridColumn<T>[],
  rows: readonly T[],
  totalRows: number,
): SheetTableInput {
  const narrowed = rows.length !== totalRows;
  const title = narrowed
    ? `${source.title} (${rows.length} of ${totalRows} rows)`
    : source.title;
  return {
    sourceCode: source.sourceCode,
    title,
    asOf: source.asOf ?? "",
    headers: columns.map(headerText),
    rows: rows.map((row) =>
      columns.map((column) => gridCellValue(columnRawValue(column, row))),
    ),
  };
}
