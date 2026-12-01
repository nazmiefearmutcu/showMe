/**
 * Rates pane helpers: missing values are em-dashes, signs come from the value,
 * and the curve epoch is anchored to the backend as-of date.
 */
import { describe, expect, it } from "vitest";
import {
  epochAfterAsOf,
  fmtBps,
  fmtMoney,
  fmtNum,
  fmtPercent,
  parseNumberText,
  signTone,
} from "./rates-shared";

describe("rates number formatting", () => {
  it("shows a missing value as an em-dash, never zero", () => {
    expect(fmtMoney(null)).toBe("—");
    expect(fmtMoney(undefined, true)).toBe("—");
    expect(fmtPercent(Number.NaN)).toBe("—");
    expect(fmtBps(null)).toBe("—");
  });

  it("uses thousands separators and a true minus sign for negatives", () => {
    expect(fmtMoney(1794136.72)).toBe("1,794,137");
    expect(fmtMoney(-2475.25, true)).toBe("−2,475");
    expect(fmtMoney(86072, true)).toBe("+86,072");
  });

  it("formats percent and basis-point values from percent units", () => {
    expect(fmtPercent(3.994489, 4)).toBe("3.9945%");
    expect(fmtBps(120)).toBe("120.00 bp");
    expect(fmtNum(0.860721, 4)).toBe("0.8607");
  });
});

describe("signTone", () => {
  it("is neutral for missing or zero values", () => {
    expect(signTone(null)).toBe("neutral");
    expect(signTone(0)).toBe("neutral");
  });

  it("follows the sign of the value", () => {
    expect(signTone(12)).toBe("positive");
    expect(signTone(-12)).toBe("negative");
  });
});

describe("epochAfterAsOf", () => {
  it("anchors the tenor to the as-of date, not today", () => {
    const base = Date.parse("2026-11-20T00:00:00Z");
    expect(epochAfterAsOf("2026-11-20", 0)).toBe(base);
    expect(epochAfterAsOf("2026-11-20", 1)).toBe(base + 365.25 * 86_400_000);
  });

  it("returns null without an as-of date or a finite tenor", () => {
    expect(epochAfterAsOf(null, 1)).toBeNull();
    expect(epochAfterAsOf("2026-11-20", Number.NaN)).toBeNull();
  });
});

describe("parseNumberText", () => {
  it("accepts a decimal comma and rejects empty or non-numeric text", () => {
    expect(parseNumberText("4,25")).toBe(4.25);
    expect(parseNumberText(" 3 ")).toBe(3);
    expect(parseNumberText("")).toBeNull();
    expect(parseNumberText("abc")).toBeNull();
  });
});
