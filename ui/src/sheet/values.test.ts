import { describe, expect, it } from "vitest";
import {
  compareScalars,
  err,
  formatNumber,
  formatValue,
  parseNumberText,
  SheetError,
  toBool,
  toNumber,
  toText,
} from "./values";

describe("number text", () => {
  it("parses plain and signed decimal text", () => {
    expect(parseNumberText(" 12.5 ")).toBe(12.5);
    expect(parseNumberText("-3")).toBe(-3);
    expect(parseNumberText("1e3")).toBe(1000);
    expect(parseNumberText(".5")).toBe(0.5);
  });

  it("rejects text that is not a plain number", () => {
    expect(parseNumberText("abc")).toBeNull();
    expect(parseNumberText("")).toBeNull();
    expect(parseNumberText("0x10")).toBeNull();
    expect(parseNumberText("Infinity")).toBeNull();
  });
});

describe("coercion", () => {
  it("coerces to numbers as Excel does in arithmetic", () => {
    expect(toNumber(null)).toBe(0);
    expect(toNumber(true)).toBe(1);
    expect(toNumber(false)).toBe(0);
    expect(toNumber("42")).toBe(42);
    expect(() => toNumber("")).toThrow(SheetError);
    expect(() => toNumber("x")).toThrow(SheetError);
  });

  it("propagates error values when coercing", () => {
    expect(() => toNumber(err("#DIV/0!"))).toThrow(SheetError);
    expect(() => toText(err("#N/A"))).toThrow(SheetError);
    expect(() => toBool(err("#REF!"))).toThrow(SheetError);
  });

  it("coerces to text", () => {
    expect(toText(null)).toBe("");
    expect(toText(true)).toBe("TRUE");
    expect(toText(0.5)).toBe("0.5");
    expect(toText(7)).toBe("7");
  });

  it("coerces to booleans", () => {
    expect(toBool(0)).toBe(false);
    expect(toBool(2)).toBe(true);
    expect(toBool("true")).toBe(true);
    expect(toBool("FALSE")).toBe(false);
    expect(() => toBool("yes")).toThrow(SheetError);
  });
});

describe("general number format", () => {
  it("prints integers as-is and limits to 15 significant digits", () => {
    expect(formatNumber(42)).toBe("42");
    expect(formatNumber(0.1 + 0.2)).toBe("0.3");
    expect(formatNumber(1 / 3)).toBe("0.333333333333333");
  });

  it("rejects non-finite numbers", () => {
    expect(() => formatNumber(Infinity)).toThrow(SheetError);
    expect(() => formatNumber(NaN)).toThrow(SheetError);
  });

  it("shows error codes and blanks for display", () => {
    expect(formatValue(err("#NAME?"))).toBe("#NAME?");
    expect(formatValue(null)).toBe("");
    expect(formatValue(false)).toBe("FALSE");
    expect(formatValue(2.5)).toBe("2.5");
  });
});

describe("comparison", () => {
  it("orders numbers before text before booleans", () => {
    expect(compareScalars(1, "a")).toBeLessThan(0);
    expect(compareScalars("a", true)).toBeLessThan(0);
    expect(compareScalars(true, 99)).toBeGreaterThan(0);
  });

  it("compares text case-insensitively", () => {
    expect(compareScalars("Apple", "apple")).toBe(0);
    expect(compareScalars("apple", "Banana")).toBeLessThan(0);
  });

  it("treats an empty cell as the type of the other operand", () => {
    expect(compareScalars(null, 0)).toBe(0);
    expect(compareScalars(null, "")).toBe(0);
    expect(compareScalars(null, false)).toBe(0);
    expect(compareScalars(null, null)).toBe(0);
  });

  it("throws when either side is an error", () => {
    expect(() => compareScalars(err("#N/A"), 1)).toThrow(SheetError);
    expect(() => compareScalars(1, err("#N/A"))).toThrow(SheetError);
  });
});
