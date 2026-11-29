import { describe, expect, it } from "vitest";
import {
  boxCellCount,
  boxContains,
  boxOf,
  boxToA1,
  colToLetters,
  lettersToCol,
  MAX_COLS,
  parseCellPart,
  toA1,
} from "./address";

describe("column letters", () => {
  it("maps the first and last columns", () => {
    expect(colToLetters(0)).toBe("A");
    expect(colToLetters(25)).toBe("Z");
    expect(colToLetters(26)).toBe("AA");
    expect(colToLetters(701)).toBe("ZZ");
    expect(colToLetters(702)).toBe("AAA");
    expect(colToLetters(MAX_COLS - 1)).toBe("XFD");
  });

  it("round trips letters to columns", () => {
    for (const col of [0, 1, 25, 26, 51, 52, 701, 702, 16383]) {
      expect(lettersToCol(colToLetters(col))).toBe(col);
    }
  });

  it("rejects columns beyond XFD and malformed letters", () => {
    expect(lettersToCol("XFE")).toBe(-1);
    expect(lettersToCol("A1")).toBe(-1);
    expect(lettersToCol("")).toBe(-1);
    expect(lettersToCol("ABCD")).toBe(-1);
  });

  it("is case-insensitive when reading letters", () => {
    expect(lettersToCol("ab")).toBe(27);
  });

  it("throws for out-of-range columns when formatting", () => {
    expect(() => colToLetters(-1)).toThrow(RangeError);
    expect(() => colToLetters(MAX_COLS)).toThrow(RangeError);
  });
});

describe("A1 references", () => {
  it("formats cells with optional absolute markers", () => {
    expect(toA1(0, 0)).toBe("A1");
    expect(toA1(6, 1, true, true)).toBe("$B$7");
    expect(toA1(6, 1, false, true)).toBe("$B7");
  });

  it("parses cell references including absolute flags", () => {
    expect(parseCellPart("B7")).toEqual({ row: 6, col: 1, absRow: false, absCol: false });
    expect(parseCellPart("$B$7")).toEqual({ row: 6, col: 1, absRow: true, absCol: true });
    expect(parseCellPart("b7")).toEqual({ row: 6, col: 1, absRow: false, absCol: false });
  });

  it("rejects invalid cell references", () => {
    expect(parseCellPart("A0")).toBeNull();
    expect(parseCellPart("XFE1")).toBeNull();
    expect(parseCellPart("1A")).toBeNull();
    expect(parseCellPart("A1:B2")).toBeNull();
  });

  it("normalises boxes regardless of corner order", () => {
    const box = boxOf({ row: 4, col: 3 }, { row: 1, col: 0 });
    expect(box).toEqual({ r1: 1, c1: 0, r2: 4, c2: 3 });
    expect(boxToA1(box)).toBe("A2:D5");
    expect(boxToA1({ r1: 0, c1: 0, r2: 0, c2: 0 })).toBe("A1");
  });

  it("counts cells and tests membership", () => {
    const box = { r1: 1, c1: 1, r2: 2, c2: 3 };
    expect(boxCellCount(box)).toBe(6);
    expect(boxContains(box, 2, 3)).toBe(true);
    expect(boxContains(box, 3, 3)).toBe(false);
  });
});
