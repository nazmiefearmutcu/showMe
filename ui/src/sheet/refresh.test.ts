import { beforeEach, describe, expect, it } from "vitest";
import {
  buildSheetRows,
  __resetSheetBridgeForTests,
  rememberSheetSource,
  type SheetTableInput,
} from "./bridge";
import { planSheetRefresh, sentTableCode } from "./refresh";
import { toEngineRows } from "./rows";
import { Workbook } from "./workbook";

function table(asOf: string, rows: Array<[string, number]>): SheetTableInput {
  return {
    sourceCode: "HP",
    title: "Price history",
    asOf,
    headers: ["Date", "Close"],
    rows: rows.map(([d, c]) => [d, c]),
  };
}

/** Writes a sent table onto a new sheet the way the SHEET pane does. */
function sendTo(wb: Workbook, input: SheetTableInput): string {
  const request = buildSheetRows(input);
  const name = wb.addSheet(request.name);
  wb.importRows(name, 0, 0, toEngineRows(request.rows, true));
  return name;
}

beforeEach(() => __resetSheetBridgeForTests());

describe("refresh of a sent table", () => {
  it("recognises a sheet that holds a sent table by its Source stamp", () => {
    const wb = new Workbook();
    const sheet = sendTo(wb, table("2026-11-28T10:00:00Z", [["2026-11-27", 10]]));
    expect(sentTableCode(wb, sheet)).toBe("HP");
    expect(sentTableCode(wb, "Sheet1")).toBeNull();
  });

  it("writes a newer table of the same source over the same cells", () => {
    const wb = new Workbook();
    const sheet = sendTo(wb, table("2026-11-28T10:00:00Z", [["2026-11-27", 10]]));
    rememberSheetSource(table("2026-11-29T10:00:00Z", [["2026-11-28", 12]]));
    const plan = planSheetRefresh(wb, sheet);
    expect(plan.kind).toBe("refresh");
    if (plan.kind !== "refresh") return;
    wb.importRows(sheet, 0, 0, plan.rows);
    expect(wb.getText(sheet, 1, 1)).toContain("2026-11-29");
    expect(wb.getValue(sheet, 5, 1)).toBe(12);
    expect(plan.message).toContain("refreshed to 2026-11-29");
  });

  it("keeps formulas the user typed into the table", () => {
    const wb = new Workbook();
    const sheet = sendTo(wb, table("2026-11-28T10:00:00Z", [["2026-11-27", 10]]));
    // The user replaced the first close with a formula; a refresh must not overwrite it.
    wb.setCell(sheet, 5, 1, "=100*2");
    rememberSheetSource(table("2026-11-29T10:00:00Z", [["2026-11-28", 12]]));
    const plan = planSheetRefresh(wb, sheet);
    expect(plan.kind).toBe("refresh");
    if (plan.kind !== "refresh") return;
    expect(plan.kept).toBe(1);
    wb.importRows(sheet, 0, 0, plan.rows);
    expect(wb.getValue(sheet, 5, 1)).toBe(200);
    expect(wb.getValue(sheet, 5, 0)).toBe("2026-11-28");
  });

  it("says so when no table of that source was sent in this session", () => {
    const wb = new Workbook();
    const sheet = sendTo(wb, table("2026-11-28T10:00:00Z", [["2026-11-27", 10]]));
    const plan = planSheetRefresh(wb, sheet);
    expect(plan.kind).toBe("no-source");
    expect(plan.message).toContain("Open the HP pane");
  });

  it("reports a table that is already current instead of rewriting it", () => {
    const wb = new Workbook();
    const sheet = sendTo(wb, table("2026-11-28T10:00:00Z", [["2026-11-27", 10]]));
    rememberSheetSource(table("2026-11-28T10:00:00Z", [["2026-11-27", 10]]));
    expect(planSheetRefresh(wb, sheet).kind).toBe("current");
  });

  it("refuses a sheet that holds no sent table", () => {
    const wb = new Workbook();
    rememberSheetSource(table("2026-11-29T10:00:00Z", [["2026-11-28", 12]]));
    expect(planSheetRefresh(wb, "Sheet1").kind).toBe("not-sent");
  });
});
