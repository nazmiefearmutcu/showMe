import { describe, expect, it } from "vitest";
import {
  DTE_ALL,
  DTE_ALL_LABEL,
  dteBandsFromBounds,
  dteRangeIds,
  dteRangeLabel,
  numericDefault,
  numericOptions,
  windowOptionsFromSeed,
} from "./surface-grid";

describe("dteBandsFromBounds", () => {
  it("builds each preset from the previous bound plus one day", () => {
    const bands = dteBandsFromBounds([30, 90, 365]);
    expect(bands["30"]).toEqual({ label: "1-30 days", min: 1, max: 30 });
    expect(bands["90"]).toEqual({ label: "31-90 days", min: 31, max: 90 });
    expect(bands["365"]).toEqual({ label: "91-365 days", min: 91, max: 365 });
  });

  it("sorts and de-duplicates the seed's bounds, ignoring non-numbers and zero", () => {
    const bands = dteBandsFromBounds(["90", 30, null, "", 30, 0, "abc"]);
    expect(Object.keys(bands)).toEqual(["30", "90"]);
    expect(bands["90"]).toEqual({ label: "31-90 days", min: 31, max: 90 });
  });

  it("is empty when the seed declares no presets", () => {
    expect(dteBandsFromBounds(undefined)).toEqual({});
    expect(dteBandsFromBounds([])).toEqual({});
  });
});

describe("dteRangeIds and dteRangeLabel", () => {
  it("lists All first, then each seed preset in order", () => {
    expect(dteRangeIds(dteBandsFromBounds([30, 90]))).toEqual([DTE_ALL, "30", "90"]);
    expect(dteRangeIds({})).toEqual([DTE_ALL]);
  });

  it("labels All and the presets, and names an unknown id as All", () => {
    const bands = dteBandsFromBounds([30]);
    expect(dteRangeLabel(DTE_ALL, bands)).toBe(DTE_ALL_LABEL);
    expect(dteRangeLabel("30", bands)).toBe("1-30 days");
    expect(dteRangeLabel("999", bands)).toBe(DTE_ALL_LABEL);
  });
});

describe("strike window options", () => {
  it("keeps the seed's numeric windows, sorted", () => {
    expect(windowOptionsFromSeed([30, 0, 10, "5", null])).toEqual([0, 5, 10, 30]);
    expect(numericOptions(["x"])).toEqual([]);
  });

  it("falls back to the given default only when the seed value is not a number", () => {
    expect(numericDefault(30, 99)).toBe(30);
    expect(numericDefault(undefined, 30)).toBe(30);
    expect(numericDefault("30", 30)).toBe(30);
  });
});
