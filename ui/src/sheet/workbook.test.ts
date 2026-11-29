import { describe, expect, it } from "vitest";
import { boxOf } from "./address";
import { FormulaParseError } from "./formula/ast";
import { SheetError } from "./values";
import { parseInput, SheetOpError, validateSheetName, Workbook } from "./workbook";

/** Shorthand for 0-based row/col from an A1 address. */
function at(addr: string): { row: number; col: number } {
  const m = /^([A-Z]+)(\d+)$/.exec(addr);
  if (!m) throw new Error(addr);
  let col = 0;
  for (const ch of m[1]) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { row: Number(m[2]) - 1, col: col - 1 };
}

function put(
  wb: Workbook,
  sheet: string,
  addr: string,
  input: string | number | boolean | null,
): void {
  const p = at(addr);
  wb.setCell(sheet, p.row, p.col, input);
}

function val(wb: Workbook, sheet: string, addr: string): unknown {
  const v = wb.getValue(sheet, at(addr).row, at(addr).col);
  return v instanceof SheetError ? v.code : v;
}

function raw(wb: Workbook, sheet: string, addr: string): unknown {
  return wb.getCell(sheet, at(addr).row, at(addr).col)?.raw;
}

describe("input parsing", () => {
  it("turns typed text into numbers, booleans, percentages and formulas", () => {
    expect(parseInput("12")).toBe(12);
    expect(parseInput(" -3.5 ")).toBe(-3.5);
    expect(parseInput("TRUE")).toBe(true);
    expect(parseInput("12%")).toBeCloseTo(0.12, 12);
    expect(parseInput("=A1")).toBe("=A1");
    expect(parseInput("hello")).toBe("hello");
    expect(parseInput("")).toBeNull();
  });

  it("keeps numeric-looking text as text when it has a leading apostrophe", () => {
    expect(parseInput("'123")).toBe("123");
    expect(parseInput("'=1+1")).toBe("=1+1");
  });
});

describe("sheet names", () => {
  it("accepts ordinary names and rejects invalid ones", () => {
    expect(validateSheetName(" Data ", [])).toBe("Data");
    expect(() => validateSheetName("", [])).toThrow(SheetOpError);
    expect(() => validateSheetName("a".repeat(32), [])).toThrow(SheetOpError);
    expect(() => validateSheetName("a[b]", [])).toThrow(SheetOpError);
    expect(() => validateSheetName("a/b", [])).toThrow(SheetOpError);
    expect(() => validateSheetName("'quoted", [])).toThrow(SheetOpError);
  });

  it("rejects duplicates case-insensitively but allows keeping the same name", () => {
    expect(() => validateSheetName("data", ["Data"])).toThrow(SheetOpError);
    expect(validateSheetName("Data", ["Data"], "Data")).toBe("Data");
  });
});

describe("recalculation", () => {
  it("updates dependent formulas when an input changes", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", 1);
    put(wb, "Sheet1", "A2", "=A1*2");
    put(wb, "Sheet1", "A3", "=A2+1");
    expect(val(wb, "Sheet1", "A3")).toBe(3);
    put(wb, "Sheet1", "A1", 5);
    expect(val(wb, "Sheet1", "A2")).toBe(10);
    expect(val(wb, "Sheet1", "A3")).toBe(11);
  });

  it("recalculates formulas that read a range when any cell in it changes", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", 1);
    put(wb, "Sheet1", "A2", 2);
    put(wb, "Sheet1", "B1", "=SUM(A1:A2)");
    put(wb, "Sheet1", "A2", 10);
    expect(val(wb, "Sheet1", "B1")).toBe(11);
  });

  it("evaluates a chain regardless of the order cells were entered", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "C1", "=B1+1");
    put(wb, "Sheet1", "B1", "=A1+1");
    put(wb, "Sheet1", "A1", 1);
    expect(val(wb, "Sheet1", "C1")).toBe(3);
  });

  it("clearing an input makes dependents see zero", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", 4);
    put(wb, "Sheet1", "B1", "=A1*2");
    put(wb, "Sheet1", "A1", null);
    expect(val(wb, "Sheet1", "B1")).toBe(0);
  });

  it("marks reference cycles with #CYCLE! and everything that reads them", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", "=B1");
    put(wb, "Sheet1", "B1", "=A1");
    put(wb, "Sheet1", "C1", "=A1");
    expect(val(wb, "Sheet1", "A1")).toBe("#CYCLE!");
    expect(val(wb, "Sheet1", "B1")).toBe("#CYCLE!");
    expect(val(wb, "Sheet1", "C1")).toBe("#CYCLE!");
  });

  it("marks self references and clears the cycle when it is broken", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", "=A1+1");
    expect(val(wb, "Sheet1", "A1")).toBe("#CYCLE!");
    put(wb, "Sheet1", "A1", 7);
    expect(val(wb, "Sheet1", "A1")).toBe(7);
  });

  it("breaks a cycle when one link is replaced by a value", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", "=B1");
    put(wb, "Sheet1", "B1", "=A1");
    put(wb, "Sheet1", "B1", 5);
    expect(val(wb, "Sheet1", "A1")).toBe(5);
  });

  it("leaves the workbook unchanged when a formula does not parse", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", 3);
    expect(() => put(wb, "Sheet1", "A1", "=1+")).toThrow(FormulaParseError);
    expect(val(wb, "Sheet1", "A1")).toBe(3);
  });

  it("keeps error values in cells and propagates them", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", "=1/0");
    put(wb, "Sheet1", "B1", "=A1+1");
    expect(val(wb, "Sheet1", "A1")).toBe("#DIV/0!");
    expect(val(wb, "Sheet1", "B1")).toBe("#DIV/0!");
    expect(wb.getText("Sheet1", 0, 1)).toBe("#DIV/0!");
  });

  it("does not spill a multi-cell range written into one cell", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", 1);
    put(wb, "Sheet1", "A2", 2);
    put(wb, "Sheet1", "B1", "=A1:A2");
    expect(val(wb, "Sheet1", "B1")).toBe("#VALUE!");
  });

  it("gives array arithmetic element-wise results inside functions", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", 2);
    put(wb, "Sheet1", "A2", 3);
    put(wb, "Sheet1", "B1", "=SUMPRODUCT(A1:A2*A1:A2)");
    expect(val(wb, "Sheet1", "B1")).toBe(13);
  });
});

describe("sheets and cross-sheet references", () => {
  it("resolves references into other sheets and recalculates them", () => {
    const wb = new Workbook({ sheets: ["Sheet1", "Sheet2"] });
    put(wb, "Sheet2", "A1", 7);
    put(wb, "Sheet1", "A1", "=Sheet2!A1*2");
    expect(val(wb, "Sheet1", "A1")).toBe(14);
    put(wb, "Sheet2", "A1", 8);
    expect(val(wb, "Sheet1", "A1")).toBe(16);
  });

  it("handles quoted sheet names with spaces", () => {
    const wb = new Workbook({ sheets: ["Sheet1", "My data"] });
    put(wb, "My data", "B2", 4);
    put(wb, "Sheet1", "A1", "='My data'!B2+1");
    expect(val(wb, "Sheet1", "A1")).toBe(5);
  });

  it("looks up sheet names case-insensitively", () => {
    const wb = new Workbook({ sheets: ["Sheet1", "Data"] });
    put(wb, "Sheet1", "A1", "=DATA!A1");
    put(wb, "data", "A1", 9);
    expect(val(wb, "Sheet1", "A1")).toBe(9);
  });

  it("adds sheets with unique default names", () => {
    const wb = new Workbook();
    expect(wb.addSheet()).toBe("Sheet2");
    expect(wb.addSheet()).toBe("Sheet3");
    expect(wb.sheetNames).toEqual(["Sheet1", "Sheet2", "Sheet3"]);
    expect(() => wb.addSheet("sheet1")).toThrow(SheetOpError);
  });

  it("rewrites formulas when a sheet is renamed", () => {
    const wb = new Workbook({ sheets: ["Sheet1", "Old"] });
    put(wb, "Old", "A1", 3);
    put(wb, "Sheet1", "A1", "=Old!A1*2");
    wb.renameSheet("Old", "New");
    expect(raw(wb, "Sheet1", "A1")).toBe("=New!A1*2");
    expect(val(wb, "Sheet1", "A1")).toBe(6);
    put(wb, "New", "A1", 10);
    expect(val(wb, "Sheet1", "A1")).toBe(20);
  });

  it("quotes a renamed sheet when its new name needs quotes", () => {
    const wb = new Workbook({ sheets: ["Sheet1", "Old"] });
    put(wb, "Old", "A1", 3);
    put(wb, "Sheet1", "A1", "=Old!A1");
    wb.renameSheet("Old", "Two words");
    expect(raw(wb, "Sheet1", "A1")).toBe("='Two words'!A1");
    expect(val(wb, "Sheet1", "A1")).toBe(3);
  });

  it("shows #REF! for formulas that referred to a deleted sheet", () => {
    const wb = new Workbook({ sheets: ["Sheet1", "Gone"] });
    put(wb, "Gone", "A1", 3);
    put(wb, "Sheet1", "A1", "=Gone!A1+1");
    wb.deleteSheet("Gone");
    expect(val(wb, "Sheet1", "A1")).toBe("#REF!");
    expect(raw(wb, "Sheet1", "A1")).toBe("=#REF!+1");
  });

  it("refuses to delete the last sheet", () => {
    const wb = new Workbook();
    expect(() => wb.deleteSheet("Sheet1")).toThrow(
      new SheetOpError("Cannot delete the last sheet"),
    );
    expect(wb.sheetNames).toEqual(["Sheet1"]);
  });

  it("removes cells when their sheet is deleted", () => {
    const wb = new Workbook({ sheets: ["Sheet1", "Two"] });
    put(wb, "Two", "A1", 1);
    wb.deleteSheet("Two");
    expect(wb.hasSheet("Two")).toBe(false);
    expect(() => wb.getValue("Two", 0, 0)).toThrow(SheetOpError);
    expect(wb.snapshot().cells.some((c) => c.sheet === "Two")).toBe(false);
  });
});

describe("structural edits", () => {
  it("moves cells and rewrites references when a row is inserted above them", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", 1);
    put(wb, "Sheet1", "A2", 5);
    put(wb, "Sheet1", "B1", "=A2*2");
    wb.insertRows("Sheet1", 0, 1);
    expect(raw(wb, "Sheet1", "B2")).toBe("=A3*2");
    expect(val(wb, "Sheet1", "B2")).toBe(10);
    expect(val(wb, "Sheet1", "A3")).toBe(5);
  });

  it("turns references into deleted rows into #REF!", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", 1);
    put(wb, "Sheet1", "A2", 5);
    put(wb, "Sheet1", "B1", "=A2*2");
    wb.deleteRows("Sheet1", 1, 1);
    expect(val(wb, "Sheet1", "B1")).toBe("#REF!");
  });

  it("shrinks ranges that lose some of their rows", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", 1);
    put(wb, "Sheet1", "A2", 2);
    put(wb, "Sheet1", "A3", 3);
    put(wb, "Sheet1", "B1", "=SUM(A1:A3)");
    wb.deleteRows("Sheet1", 1, 1);
    expect(raw(wb, "Sheet1", "B1")).toBe("=SUM(A1:A2)");
    expect(val(wb, "Sheet1", "B1")).toBe(4);
  });

  it("grows ranges when a row is inserted inside them", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", 1);
    put(wb, "Sheet1", "A2", 2);
    put(wb, "Sheet1", "B1", "=SUM(A1:A2)");
    wb.insertRows("Sheet1", 1, 1);
    expect(raw(wb, "Sheet1", "B1")).toBe("=SUM(A1:A3)");
    expect(val(wb, "Sheet1", "B1")).toBe(3);
  });

  it("shifts columns on insert and delete", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "B1", 4);
    put(wb, "Sheet1", "D1", "=B1+1");
    wb.insertCols("Sheet1", 0, 2);
    expect(val(wb, "Sheet1", "D1")).toBe(4);
    expect(raw(wb, "Sheet1", "F1")).toBe("=D1+1");
    wb.deleteCols("Sheet1", 0, 1);
    expect(raw(wb, "Sheet1", "E1")).toBe("=C1+1");
  });

  it("applies structure changes to references from other sheets", () => {
    const wb = new Workbook({ sheets: ["Sheet1", "Other"] });
    put(wb, "Sheet1", "A2", 9);
    put(wb, "Other", "A1", "=Sheet1!A2");
    wb.insertRows("Sheet1", 0, 1);
    expect(raw(wb, "Other", "A1")).toBe("=Sheet1!A3");
    expect(val(wb, "Other", "A1")).toBe(9);
  });
});

describe("copy and paste", () => {
  it("shifts relative references when a formula is pasted elsewhere", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", 1);
    put(wb, "Sheet1", "B1", "=A1*10");
    const clip = wb.copy("Sheet1", boxOf({ row: 0, col: 1 }, { row: 0, col: 1 }));
    wb.paste("Sheet1", 1, 1, clip, "all");
    expect(raw(wb, "Sheet1", "B2")).toBe("=A2*10");
    expect(val(wb, "Sheet1", "B2")).toBe(0);
  });

  it("keeps absolute references fixed when pasting", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", 1);
    put(wb, "Sheet1", "C1", "=$A$1+1");
    const clip = wb.copy("Sheet1", { r1: 0, c1: 2, r2: 0, c2: 2 });
    wb.paste("Sheet1", 1, 2, clip, "all");
    expect(raw(wb, "Sheet1", "C2")).toBe("=$A$1+1");
    expect(val(wb, "Sheet1", "C2")).toBe(2);
  });

  it("pastes computed values as literals", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", 3);
    put(wb, "Sheet1", "B1", "=A1*10");
    put(wb, "Sheet1", "C1", "=1/0");
    const clip = wb.copy("Sheet1", { r1: 0, c1: 1, r2: 0, c2: 2 });
    wb.paste("Sheet1", 2, 0, clip, "values");
    expect(raw(wb, "Sheet1", "A3")).toBe(30);
    expect(raw(wb, "Sheet1", "B3")).toBe("=#DIV/0!");
    expect(val(wb, "Sheet1", "B3")).toBe("#DIV/0!");
  });

  it("pastes text that would otherwise be read as a number as text", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", "'007");
    const clip = wb.copy("Sheet1", { r1: 0, c1: 0, r2: 0, c2: 0 });
    wb.paste("Sheet1", 1, 0, clip, "values");
    expect(val(wb, "Sheet1", "A2")).toBe("007");
  });

  it("clears a box", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", 1);
    put(wb, "Sheet1", "A2", 2);
    wb.clearBox("Sheet1", { r1: 0, c1: 0, r2: 0, c2: 0 });
    expect(wb.getCell("Sheet1", 0, 0)).toBeUndefined();
    expect(val(wb, "Sheet1", "A2")).toBe(2);
  });
});

describe("import, export and search", () => {
  it("imports rows of text and exports display text", () => {
    const wb = new Workbook();
    wb.importRows("Sheet1", 0, 0, [
      ["name", "qty"],
      ["apple", "3"],
      ["total", "=B2*2"],
    ]);
    expect(val(wb, "Sheet1", "B2")).toBe(3);
    expect(val(wb, "Sheet1", "B3")).toBe(6);
    expect(wb.rowsOf("Sheet1", { r1: 0, c1: 0, r2: 2, c2: 1 })).toEqual([
      ["name", "qty"],
      ["apple", "3"],
      ["total", "6"],
    ]);
  });

  it("finds text in values, case-insensitively by default", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", "Foo bar");
    put(wb, "Sheet1", "B2", "foo");
    put(wb, "Sheet1", "C3", '="foo"&"!"');
    expect(wb.find("FOO").map((h) => [h.row, h.col])).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
    ]);
    expect(wb.find("FOO", { matchCase: true }).length).toBe(0);
    expect(wb.find("foo", { wholeCell: true }).map((h) => [h.row, h.col])).toEqual([
      [1, 1],
    ]);
    expect(wb.find("!", { inFormulas: true }).length).toBe(1);
  });

  it("reports the used box", () => {
    const wb = new Workbook();
    expect(wb.usedBox("Sheet1")).toBeNull();
    put(wb, "Sheet1", "B2", 1);
    put(wb, "Sheet1", "D4", 1);
    expect(wb.usedBox("Sheet1")).toEqual({ r1: 1, c1: 1, r2: 3, c2: 3 });
  });
});

describe("snapshots", () => {
  it("restores values and sheets, recomputing every formula", () => {
    const wb = new Workbook({ sheets: ["Sheet1", "Data"] });
    put(wb, "Data", "A1", 2);
    put(wb, "Sheet1", "A1", "=Data!A1*5");
    const snap = wb.snapshot();
    put(wb, "Data", "A1", 100);
    wb.addSheet("Extra");
    wb.restore(snap);
    expect(wb.sheetNames).toEqual(["Sheet1", "Data"]);
    expect(val(wb, "Sheet1", "A1")).toBe(10);
    expect(val(wb, "Data", "A1")).toBe(2);
  });

  it("serialises as plain data", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", "=1+1");
    put(wb, "Sheet1", "B1", "text");
    const json = JSON.parse(JSON.stringify(wb.snapshot()));
    const copy = new Workbook();
    copy.restore(json);
    expect(val(copy, "Sheet1", "A1")).toBe(2);
    expect(val(copy, "Sheet1", "B1")).toBe("text");
  });
});

describe("scale", () => {
  it("recalculates a long dependency chain when its head changes", () => {
    const wb = new Workbook();
    put(wb, "Sheet1", "A1", 1);
    for (let r = 2; r <= 1500; r++) {
      put(wb, "Sheet1", `A${r}`, `=A${r - 1}+1`);
    }
    expect(val(wb, "Sheet1", "A1500")).toBe(1500);
    put(wb, "Sheet1", "A1", 10);
    expect(val(wb, "Sheet1", "A1500")).toBe(1509);
  });
});

describe("input guards", () => {
  it("rejects non-finite numbers", () => {
    const wb = new Workbook();
    expect(() => wb.setCell("Sheet1", 0, 0, Number.NaN)).toThrow(SheetOpError);
    expect(wb.getCell("Sheet1", 0, 0)).toBeUndefined();
  });
});
