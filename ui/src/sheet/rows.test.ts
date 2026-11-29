import { describe, expect, it } from "vitest";
import { Workbook } from "./workbook";
import { toEngineRows } from "./rows";

describe("toEngineRows typed values", () => {
  it("writes NaN and infinity as blanks, never as the text NaN", () => {
    const rows = toEngineRows([[Number.NaN, Number.POSITIVE_INFINITY, 2]], false);
    expect(rows).toEqual([["", "", "2"]]);
  });

  it("keeps typed text starting with '=' as text in the sheet", () => {
    const wb = new Workbook();
    wb.importRows("Sheet1", 0, 0, toEngineRows([["=x", 'say "hi"']], true));
    expect(wb.getValue("Sheet1", 0, 0)).toBe("=x");
    expect(wb.getValue("Sheet1", 0, 1)).toBe('say "hi"');
  });

  it("keeps typed numeric-looking text as text", () => {
    const wb = new Workbook();
    wb.importRows("Sheet1", 0, 0, toEngineRows([["007"]], true));
    expect(wb.getValue("Sheet1", 0, 0)).toBe("007");
  });
});
