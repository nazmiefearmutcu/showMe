import { beforeEach, describe, expect, it } from "vitest";
import { parseCellPart } from "./address";
import {
  getModelOutput,
  listModelOutputs,
  publishModelOutputs,
  resetModelOutputsForTests,
  subscribeModelOutputs,
} from "./model-outputs";
import { Workbook } from "./workbook";
import {
  parseSheetCellRef,
  publishSheetSource,
  readSheetCell,
  resetSheetLinksForTests,
} from "./cell-links";

function put(wb: Workbook, addr: string, input: string | number | null): void {
  const p = parseCellPart(addr);
  if (!p) throw new Error(`bad address ${addr}`);
  wb.setCell("Sheet1", p.row, p.col, input);
}

function valueAt(wb: Workbook, addr: string): unknown {
  const p = parseCellPart(addr);
  if (!p) throw new Error(`bad address ${addr}`);
  const v = wb.getValue("Sheet1", p.row, p.col);
  return typeof v === "object" && v !== null ? v.code : v;
}

beforeEach(() => {
  resetModelOutputsForTests();
  resetSheetLinksForTests();
});

describe("model output registry", () => {
  it("stores only finite numbers and keeps the as-of time", () => {
    publishModelOutputs(
      "dcf",
      {
        fair_value_per_share: 41.5,
        equity_value: Number.NaN,
        wacc: null,
        terminal_value_share: 0.6,
      },
      "2026-11-29T09:00:00Z",
    );
    expect(getModelOutput("DCF", "fair_value_per_share")?.value).toBe(41.5);
    expect(getModelOutput("DCF", "fair_value_per_share")?.asOf).toBe(
      "2026-11-29T09:00:00Z",
    );
    expect(getModelOutput("DCF", "equity_value")).toBeUndefined();
    expect(getModelOutput("DCF", "wacc")).toBeUndefined();
    expect(listModelOutputs().map((o) => o.name)).toEqual([
      "fair_value_per_share",
      "terminal_value_share",
    ]);
  });

  it("clears a code's outputs when the pane publishes null, and leaves other codes alone", () => {
    publishModelOutputs("DCF", { fair_value_per_share: 10 }, null);
    publishModelOutputs("WACC", { wacc: 0.09 }, null);
    publishModelOutputs("DCF", null, null);
    expect(getModelOutput("DCF", "fair_value_per_share")).toBeUndefined();
    expect(getModelOutput("WACC", "wacc")?.value).toBe(0.09);
  });

  it("notifies subscribers on change and stops after unsubscribe", () => {
    let calls = 0;
    const off = subscribeModelOutputs(() => {
      calls++;
    });
    publishModelOutputs("WACC", { wacc: 0.1 }, null);
    off();
    publishModelOutputs("WACC", { wacc: 0.11 }, null);
    expect(calls).toBe(1);
  });
});

describe("MODEL() in the sheet", () => {
  it("reads a published output and gives #N/A when nothing was published", () => {
    const wb = new Workbook();
    put(wb, "A1", '=MODEL("DCF","fair_value_per_share")');
    expect(valueAt(wb, "A1")).toBe("#N/A");
    publishModelOutputs("DCF", { fair_value_per_share: 42 }, null);
    wb.refreshModelOutputs();
    expect(valueAt(wb, "A1")).toBe(42);
  });

  it("updates dependent formulas when a pane republishes", () => {
    const wb = new Workbook();
    publishModelOutputs("DCF", { fair_value_per_share: 40 }, null);
    put(wb, "A1", '=MODEL("DCF","fair_value_per_share")');
    put(wb, "B1", "=A1*2");
    expect(valueAt(wb, "B1")).toBe(80);
    publishModelOutputs("DCF", { fair_value_per_share: 55 }, null);
    wb.refreshModelOutputs();
    expect(valueAt(wb, "A1")).toBe(55);
    expect(valueAt(wb, "B1")).toBe(110);
  });

  it("does nothing when no formula uses MODEL", () => {
    const wb = new Workbook();
    put(wb, "A1", 5);
    expect(() => wb.refreshModelOutputs()).not.toThrow();
    expect(valueAt(wb, "A1")).toBe(5);
  });
});

describe("cell links (sheet to model)", () => {
  it("binds an input to a sheet cell and reads the value the workbook holds now", () => {
    const wb = new Workbook();
    put(wb, "B3", 8.5);
    publishSheetSource(wb, "2026-11-30T09:00:00Z");
    const reading = readSheetCell("Sheet1!B3");
    expect(reading).toMatchObject({ status: "linked", value: 8.5, sheet: "Sheet1", address: "B3" });
    // A recalculation republishes the same workbook; the next read sees the new number.
    put(wb, "B3", 9.25);
    publishSheetSource(wb, "2026-11-30T09:05:00Z");
    expect(readSheetCell("Sheet1!B3")).toMatchObject({ status: "linked", value: 9.25 });
  });

  it("reads a formula result and an absolute reference, and quoted sheet names", () => {
    const wb = new Workbook();
    wb.addSheet("My Sheet");
    put(wb, "A1", "=2*21");
    wb.setCell("My Sheet", 0, 0, 3);
    publishSheetSource(wb, null);
    expect(readSheetCell("Sheet1!$A$1")).toMatchObject({ status: "linked", value: 42 });
    expect(readSheetCell("'My Sheet'!A1")).toMatchObject({ status: "linked", value: 3 });
  });

  it("keeps the typed value when the link is unset", () => {
    publishSheetSource(new Workbook(), null);
    expect(readSheetCell("")).toEqual({ status: "unlinked" });
    expect(readSheetCell("   ")).toEqual({ status: "unlinked" });
  });

  it("gives an honest message for a missing sheet, never a value", () => {
    publishSheetSource(new Workbook(), null);
    expect(readSheetCell("Budget!B3")).toEqual({
      status: "missing_sheet",
      ref: "Budget!B3",
      sheet: "Budget",
    });
  });

  it("says when no workbook is open instead of reading a stale one", () => {
    const wb = new Workbook();
    put(wb, "B3", 4);
    publishSheetSource(wb, null);
    publishSheetSource(null, null);
    expect(readSheetCell("Sheet1!B3")).toEqual({ status: "no_workbook", ref: "Sheet1!B3" });
  });

  it("never reads an empty, text or error cell as a number", () => {
    const wb = new Workbook();
    put(wb, "A1", "hello");
    put(wb, "A2", "=1/0");
    publishSheetSource(wb, null);
    const empty = readSheetCell("Sheet1!C9");
    expect(empty).toMatchObject({ status: "not_numeric", reason: expect.stringMatching(/is empty/) });
    const text = readSheetCell("Sheet1!A1");
    expect(text).toMatchObject({ status: "not_numeric", reason: expect.stringMatching(/not a number/) });
    const err = readSheetCell("Sheet1!A2");
    expect(err).toMatchObject({ status: "not_numeric", reason: expect.stringMatching(/shows #/) });
  });

  it("refuses a bare address that does not name a sheet", () => {
    expect(parseSheetCellRef("B3")).toMatchObject({ ok: false });
    expect(readSheetCell("B3")).toMatchObject({
      status: "invalid_ref",
      reason: expect.stringMatching(/needs a sheet name/),
    });
    expect(readSheetCell("Sheet1!nonsense")).toMatchObject({ status: "invalid_ref" });
  });
});
