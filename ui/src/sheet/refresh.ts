/**
 * Refresh in place for a table sent from a pane. The sheet keeps the stamp block a send wrote
 * (Source, As of, Title), so it can tell which pane the table came from. A refresh takes that
 * pane's most recent table of the same source and writes it over the same cells: the sheet keeps
 * its name, its position and any formula the user typed into the table. Rows the new table no
 * longer has are left in place, so nothing the user wrote below a table is deleted.
 */
import { buildSheetRows, latestSheetSource, type SheetTableInput } from "./bridge";
import { toEngineRows } from "./rows";
import type { Workbook } from "./workbook";

export type SheetRefreshPlan =
  | { readonly kind: "not-sent"; readonly message: string }
  | { readonly kind: "no-source"; readonly message: string; readonly sourceCode: string }
  | { readonly kind: "current"; readonly message: string; readonly sourceCode: string }
  | {
      readonly kind: "refresh";
      readonly message: string;
      readonly sourceCode: string;
      readonly asOf: string;
      /** Full table rows (stamp included) as strings, ready for importRows. */
      readonly rows: string[][];
      /** Formula cells inside the table that were kept rather than overwritten. */
      readonly kept: number;
    };

function textAt(wb: Workbook, sheet: string, row: number, col: number): string | null {
  const raw = wb.getCell(sheet, row, col)?.raw;
  return typeof raw === "string" && raw !== "" ? raw : null;
}

/** The source code of a sheet that holds a sent table (A1 reads "Source"), or null. */
export function sentTableCode(wb: Workbook, sheet: string): string | null {
  if (textAt(wb, sheet, 0, 0) !== "Source") return null;
  return textAt(wb, sheet, 0, 1);
}

/**
 * Plans a refresh of the sent table on `sheet`. Pure: nothing is written here. `lookup` finds the
 * latest table a pane sent for a source code (the bridge's registry by default).
 */
export function planSheetRefresh(
  wb: Workbook,
  sheet: string,
  lookup: (code: string) => SheetTableInput | undefined = latestSheetSource,
): SheetRefreshPlan {
  const code = sentTableCode(wb, sheet);
  if (code === null) {
    return {
      kind: "not-sent",
      message: "This sheet does not hold a table sent from a pane.",
    };
  }
  const source = lookup(code);
  if (!source) {
    return {
      kind: "no-source",
      sourceCode: code,
      message: `No ${code} table has been sent in this session yet. Open the ${code} pane and send its table again.`,
    };
  }
  let request;
  try {
    request = buildSheetRows(source);
  } catch (err) {
    return {
      kind: "not-sent",
      message: err instanceof Error ? err.message : "The source table could not be read.",
    };
  }
  const shownAsOf = textAt(wb, sheet, 1, 1);
  if (shownAsOf !== null && shownAsOf === request.asOf) {
    return {
      kind: "current",
      sourceCode: code,
      message: `${code} is already current as of ${request.asOf}.`,
    };
  }
  const rows = toEngineRows(request.rows, true);
  let kept = 0;
  const merged = rows.map((line, r) =>
    line.map((text, c) => {
      const existing = wb.getCell(sheet, r, c)?.raw;
      if (typeof existing === "string" && existing.startsWith("=")) {
        kept++;
        return existing;
      }
      return text;
    }),
  );
  return {
    kind: "refresh",
    sourceCode: code,
    asOf: request.asOf,
    rows: merged,
    kept,
    message: `${code} refreshed to ${request.asOf}.${kept > 0 ? ` ${kept} formula cell(s) kept.` : ""}`,
  };
}
