import { describe, expect, it } from "vitest";
import {
  formatFeeDrag,
  formatFeeStat,
  parseReturnsInput,
  returnsCountHint,
} from "./perf-fees-model";

describe("parseReturnsInput", () => {
  it("splits on commas, spaces, semicolons and new lines and strips a percent sign", () => {
    const out = parseReturnsInput("1.2, 0.8;-1.5\n2.4%  3");
    expect(out.values).toEqual([1.2, 0.8, -1.5, 2.4, 3]);
    expect(out.invalid).toEqual([]);
  });

  it("names the tokens that are not numbers instead of dropping them silently", () => {
    const out = parseReturnsInput("1, abc, 2, %");
    expect(out.values).toEqual([1, 2]);
    expect(out.invalid).toEqual(["abc", "%"]);
  });

  it("returns no values and no errors for empty text", () => {
    expect(parseReturnsInput("   ")).toEqual({ values: [], invalid: [] });
  });

  it("accepts only the decimal forms the backend accepts (no hex, no Infinity)", () => {
    const out = parseReturnsInput("1e1, 0x10, Infinity, -.5");
    expect(out.values).toEqual([10, -0.5]);
    expect(out.invalid).toEqual(["0x10", "Infinity"]);
  });
});

describe("returnsCountHint", () => {
  it("asks for input when nothing is entered", () => {
    expect(returnsCountHint(parseReturnsInput(""))).toMatch(/Enter monthly returns/);
  });

  it("counts entered months with the right plural", () => {
    expect(returnsCountHint(parseReturnsInput("1"))).toBe("1 monthly return entered");
    expect(returnsCountHint(parseReturnsInput("1, 2"))).toBe("2 monthly returns entered");
  });

  it("names the bad entries", () => {
    expect(returnsCountHint(parseReturnsInput("1, x"))).toBe("Not a number: x");
  });
});

describe("formatFeeStat and formatFeeDrag", () => {
  it("shows a missing statistic as an em dash, never zero", () => {
    expect(formatFeeStat(null, "pct")).toBe("—");
    expect(formatFeeStat(undefined, "ratio")).toBe("—");
    expect(formatFeeDrag(null, "pct")).toBe("—");
  });

  it("formats fractions as percentages, ratios and multiples by unit", () => {
    expect(formatFeeStat(0.1234, "pct")).toMatch(/12\.34/);
    expect(formatFeeStat(1.2345, "ratio")).toBe("1.23");
    expect(formatFeeStat(1.23456, "multiple")).toBe("1.235");
  });

  it("marks fee drag as a reduction when the net figure is lower", () => {
    expect(formatFeeDrag(0.02, "pct").startsWith("−")).toBe(true);
    expect(formatFeeDrag(0, "pct")).not.toMatch(/[−+]/);
  });
});
