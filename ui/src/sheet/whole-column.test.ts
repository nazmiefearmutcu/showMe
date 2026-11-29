import { describe, expect, it } from "vitest";
import { parseCellPart } from "./address";
import { formatFormula } from "./formula/format";
import { parseFormula } from "./formula/parse";
import { Workbook } from "./workbook";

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

describe("whole-column references", () => {
  it("aggregates every row of a column, not neighbouring columns", () => {
    const wb = new Workbook();
    put(wb, "A1", 2);
    put(wb, "A3", 5);
    put(wb, "B1", 100);
    put(wb, "D1", "=SUM(A:A)");
    expect(valueAt(wb, "D1")).toBe(7);
  });

  it("sees values entered far below the used area", () => {
    const wb = new Workbook();
    put(wb, "A1", 1);
    put(wb, "C1", "=SUM(A:A)");
    expect(valueAt(wb, "C1")).toBe(1);
    put(wb, "A900000", 4);
    expect(valueAt(wb, "C1")).toBe(5);
  });

  it("counts with an empty column and recalculates after a clear", () => {
    const wb = new Workbook();
    put(wb, "C1", "=COUNT(A:A)");
    expect(valueAt(wb, "C1")).toBe(0);
    put(wb, "A2", 9);
    expect(valueAt(wb, "C1")).toBe(1);
    put(wb, "A2", null);
    expect(valueAt(wb, "C1")).toBe(0);
  });

  it("supports absolute column ranges and multi-column spans", () => {
    const wb = new Workbook();
    put(wb, "A1", 1);
    put(wb, "B2", 2);
    put(wb, "E1", "=SUM($A:$B)");
    expect(valueAt(wb, "E1")).toBe(3);
  });

  it("formats whole-column ranges back as letters", () => {
    expect(formatFormula(parseFormula("=SUM(A:A)"))).toBe("=SUM(A:A)");
    expect(formatFormula(parseFormula("=SUM($B:$D)"))).toBe("=SUM($B:$D)");
    expect(formatFormula(parseFormula("=SUM(Sheet2!A:C)"))).toBe("=SUM(Sheet2!A:C)");
  });

  it("keeps the whole column when rows are inserted above it", () => {
    const wb = new Workbook();
    put(wb, "A1", 1);
    put(wb, "A2", 2);
    put(wb, "C1", "=SUM(A:A)");
    wb.insertRows("Sheet1", 1, 3);
    expect(valueAt(wb, "C1")).toBe(3);
    put(wb, "A10", 10);
    expect(valueAt(wb, "C1")).toBe(13);
  });
});
