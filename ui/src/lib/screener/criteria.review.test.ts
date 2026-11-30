/**
 * Review fixes for the screener builder: a decimal comma must never be read as a
 * thousands separator, and the bad criterion is named instead.
 */
import { describe, expect, it } from "vitest";
import { compileCriterion, newCriterion, parseCriterionNumber } from "./criteria";

describe("parseCriterionNumber decimal comma", () => {
  it("rejects a decimal comma instead of reading 1,5 as 15", () => {
    expect(parseCriterionNumber("1,5", false)).toBeNull();
    expect(parseCriterionNumber("2,25", true)).toBeNull();
    expect(parseCriterionNumber("1,5M", true)).toBeNull();
  });

  it("still accepts thousands grouping, with decimals and suffixes", () => {
    expect(parseCriterionNumber("1,000,000", false)).toBe(1_000_000);
    expect(parseCriterionNumber("12,345.5", false)).toBe(12345.5);
    expect(parseCriterionNumber("1,000M", true)).toBe(1e9);
  });

  it("rejects comma groups that are not three digits", () => {
    expect(parseCriterionNumber("1,00", false)).toBeNull();
    expect(parseCriterionNumber("1,0000", false)).toBeNull();
  });

  it("names the bad criterion when the value is a decimal comma", () => {
    const row = newCriterion({ field: "pe", op: "<", value: "1,5" });
    const out = compileCriterion(row);
    expect(out.clause).toBeUndefined();
    expect(out.error).toContain("1,5");
    expect(out.error).toContain("P/E");
  });
});
