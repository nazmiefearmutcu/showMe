import { describe, expect, it } from "vitest";
import { selectionStats } from "./selection-stats";
import { err } from "./values";

describe("selectionStats", () => {
  it("counts numbers, text, booleans and errors separately and skips blanks", () => {
    const stats = selectionStats([1, "a", true, null, err("#N/A"), 3]);
    expect(stats).toEqual({
      count: 5,
      numeric: 2,
      nonNumeric: 2,
      errors: 1,
      sum: 4,
      average: 2,
      min: 1,
      max: 3,
    });
  });

  it("returns no average or extremes when nothing is numeric", () => {
    const stats = selectionStats(["x", null]);
    expect(stats.average).toBeNull();
    expect(stats.min).toBeNull();
    expect(stats.max).toBeNull();
    expect(stats.nonNumeric).toBe(1);
    expect(stats.count).toBe(1);
  });

  it("handles an empty selection", () => {
    expect(selectionStats([])).toMatchObject({
      count: 0,
      numeric: 0,
      sum: 0,
      average: null,
    });
  });
});
