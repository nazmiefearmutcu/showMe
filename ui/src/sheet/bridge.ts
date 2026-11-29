/**
 * "Send to SHEET": any pane's table becomes a new sheet in the spreadsheet, stamped
 * with its source function code and as-of time. Pure helpers plus a small handoff
 * queue, so a pane (or a DataGrid header action) can send a table without knowing
 * whether the SHEET pane is open. An open pane receives sends live through a window
 * event; a closed one picks them up from the queue when it mounts.
 */
import type { ImportCell } from "./io";

export const SHEET_IMPORT_EVENT = "showme:sheet-import";

export interface SheetTableInput {
  /** Function code of the pane that produced the table (e.g. "HP"). */
  readonly sourceCode: string;
  /** Human title of the table, shown in the stamp block. */
  readonly title: string;
  /** ISO time the data was observed. Required: a table without an as-of is not sent. */
  readonly asOf: string;
  readonly headers: readonly string[];
  readonly rows: ReadonlyArray<ReadonlyArray<ImportCell>>;
}

export interface SheetImportRequest {
  readonly name: string;
  readonly sourceCode: string;
  readonly asOf: string;
  /** Rows including the stamp block at the top; written as typed values. */
  readonly rows: ReadonlyArray<ReadonlyArray<ImportCell>>;
}

export class SheetBridgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SheetBridgeError";
  }
}

const BAD_NAME_CHARS = /[[\]:*?/\\]/g;

/** Sheet name for a sent table: "HP 14h05" style (sheet names cannot hold a colon), unique suffixes are added by the pane. */
export function sheetNameForSend(sourceCode: string, asOf: string): string {
  const code =
    sourceCode.replace(BAD_NAME_CHARS, "").replace(/\s+/g, " ").trim() || "Table";
  const date = new Date(asOf);
  const stamp = Number.isNaN(date.getTime())
    ? ""
    : ` ${String(date.getUTCHours()).padStart(2, "0")}h${String(date.getUTCMinutes()).padStart(2, "0")}`;
  return `${code}${stamp}`.slice(0, 31);
}

/**
 * Builds the sheet rows for a table: a stamp block (source, as-of, title), a blank
 * line, the header row, then the data. Throws when the as-of is missing or not a
 * date, because a sent table without a time would look current when it may not be.
 */
export function buildSheetRows(input: SheetTableInput): SheetImportRequest {
  if (!input.sourceCode.trim()) throw new SheetBridgeError("Table has no source code.");
  const when = new Date(input.asOf);
  if (!input.asOf || Number.isNaN(when.getTime())) {
    throw new SheetBridgeError("Table has no valid as-of time; it was not sent.");
  }
  const asOf = when.toISOString();
  const stamp: ImportCell[][] = [
    ["Source", input.sourceCode],
    ["As of", asOf],
    ["Title", input.title],
    [],
  ];
  const header: ImportCell[] = input.headers.map((h) => h);
  const body = input.rows.map((r) => r.map((v) => v));
  return {
    name: sheetNameForSend(input.sourceCode, asOf),
    sourceCode: input.sourceCode,
    asOf,
    rows: [...stamp, header, ...body],
  };
}

const pending: SheetImportRequest[] = [];

/** Queues a send. Dispatches the window event so an open SHEET pane can take it immediately. */
export function queueSheetImport(request: SheetImportRequest): void {
  pending.push(request);
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      window.dispatchEvent(
        new CustomEvent<SheetImportRequest>(SHEET_IMPORT_EVENT, { detail: request }),
      );
    } catch {
      // Event dispatch is best-effort; the queue still holds the request.
    }
  }
}

/** Removes and returns every queued send (called when the SHEET pane mounts). */
export function takeQueuedSheetImports(): SheetImportRequest[] {
  return pending.splice(0, pending.length);
}

/** Test helper: empties the queue. */
export function __resetSheetBridgeForTests(): void {
  pending.splice(0, pending.length);
  latestBySource.clear();
  sourceListeners.clear();
}

const latestBySource = new Map<string, SheetTableInput>();
const sourceListeners = new Set<(sourceCode: string) => void>();

/**
 * Called with the source code each time a pane shows a newer sendable table, so a sheet that
 * holds that table can follow it. Returns the unsubscribe function.
 */
export function subscribeSheetSources(listener: (sourceCode: string) => void): () => void {
  sourceListeners.add(listener);
  return () => {
    sourceListeners.delete(listener);
  };
}

/**
 * Remembers the most recent table a pane has shown with a send action, so a sent table on the
 * sheet can be refreshed from it. The registry lives for the session only; it is not persisted.
 */
export function rememberSheetSource(input: SheetTableInput): void {
  const code = input.sourceCode.trim().toUpperCase();
  if (code === "") return;
  latestBySource.set(code, input);
  for (const listener of [...sourceListeners]) {
    try {
      listener(code);
    } catch {
      // One listener failing must not stop the others.
    }
  }
}

/** The latest table a pane sent for this source code in this session, if any. */
export function latestSheetSource(sourceCode: string): SheetTableInput | undefined {
  return latestBySource.get(sourceCode.trim().toUpperCase());
}
