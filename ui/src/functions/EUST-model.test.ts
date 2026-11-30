/**
 * EUST model: the pure helpers behind the Eurostat pane. Gaps stay null, the country
 * set is capped at five, and the frequency sent is one the indicator publishes.
 */
import { describe, expect, it } from "vitest";
import {
  MAX_GEOS,
  buildEustParams,
  formatChange,
  formatChangeFor,
  formatValue,
  frequencyFor,
  latestValue,
  parseGeoSelection,
  previousValue,
  toPoints,
  toggleGeo,
} from "./EUST-model";

describe("parseGeoSelection", () => {
  it("upper-cases, drops invalid codes and de-duplicates in order", () => {
    expect(parseGeoSelection(" de, fr ,DE,,ea21, bad code!")).toEqual(["DE", "FR", "EA21"]);
  });

  it("returns an empty list for blank input", () => {
    expect(parseGeoSelection("  , ")).toEqual([]);
    expect(parseGeoSelection(undefined)).toEqual([]);
  });
});

describe("toggleGeo", () => {
  it("adds a country until the compare limit, then says the set is full", () => {
    let selected: string[] = ["DE"];
    for (const code of ["FR", "IT", "ES", "NL"]) {
      const result = toggleGeo(selected, code);
      expect(result.outcome).toBe("added");
      selected = result.next;
    }
    expect(selected).toHaveLength(MAX_GEOS);
    const full = toggleGeo(selected, "PL");
    expect(full.outcome).toBe("full");
    expect(full.next).toEqual(selected);
  });

  it("removes a selected country but keeps at least one", () => {
    expect(toggleGeo(["DE", "FR"], "DE")).toEqual({ next: ["FR"], outcome: "removed" });
    expect(toggleGeo(["DE"], "DE")).toEqual({ next: ["DE"], outcome: "last" });
  });
});

describe("frequencyFor", () => {
  it("keeps a frequency the indicator publishes", () => {
    expect(frequencyFor("gdp_growth", "A")).toBe("A");
    expect(frequencyFor("unemployment", "M")).toBe("M");
  });

  it("falls back to the indicator default when the frequency is not published", () => {
    expect(frequencyFor("population", "M")).toBe("A");
    expect(frequencyFor("hicp", "Q")).toBe("M");
    expect(frequencyFor("gdp_growth", "M")).toBe("Q");
  });
});

describe("buildEustParams", () => {
  it("builds the request the EUST function reads", () => {
    expect(
      buildEustParams({ indicator: "hicp", freq: "A", geos: ["DE", "EA21"], range: "5Y" }),
    ).toEqual({ indicator: "hicp", freq: "A", geos: "DE,EA21", date_range: "5Y" });
  });

  it("sends the indicator default frequency when the requested one is not published", () => {
    expect(
      buildEustParams({ indicator: "population", freq: "Q", geos: ["DE"], range: "10Y" }),
    ).toMatchObject({
      freq: "A",
    });
  });
});

describe("toPoints", () => {
  it("keeps gaps as null and sorts by date", () => {
    expect(
      toPoints([
        { date: "2025-04-01", value: null },
        { date: "2025-01-01", value: 1.5 },
      ]),
    ).toEqual([
      { t: Date.parse("2025-01-01"), v: 1.5 },
      { t: Date.parse("2025-04-01"), v: null },
    ]);
  });

  it("drops unreadable dates and treats non-finite values as gaps", () => {
    expect(
      toPoints([
        { date: "not a date", value: 3 },
        { date: "2025-01-01", value: Number.NaN },
      ]),
    ).toEqual([{ t: Date.parse("2025-01-01"), v: null }]);
  });
});

describe("latestValue and previousValue", () => {
  const obs = [
    { date: "2025-01-01", value: 1 },
    { date: "2025-04-01", value: 2 },
    { date: "2025-07-01", value: null },
  ];

  it("reads the latest numeric value past trailing gaps", () => {
    expect(latestValue(obs)).toEqual({ date: "2025-04-01", value: 2 });
    expect(previousValue(obs)).toEqual({ date: "2025-01-01", value: 1 });
  });

  it("is null when there is no numeric value", () => {
    expect(latestValue([{ date: "2025-01-01", value: null }])).toBeNull();
    expect(latestValue(undefined)).toBeNull();
  });
});

describe("formatting", () => {
  it("shows a missing value as an em dash, never zero", () => {
    expect(formatValue(null, 2)).toBe("—");
    expect(formatValue(Number.NaN, 2)).toBe("—");
    expect(formatValue(0, 2)).toBe("0.00");
  });

  it("signs the change and shows a dash when either side is missing", () => {
    expect(formatChange(2, 1)).toBe("+1.00");
    expect(formatChange(1, 2)).toBe("-1.00");
    expect(formatChange(null, 2)).toBe("—");
  });
});

describe("formatChangeFor", () => {
  it("shows a population change as a whole-number count of persons", () => {
    expect(formatChangeFor("population", 83_500_000.4, 83_200_000.1)).toBe("+300,000");
    expect(formatChangeFor("population", 83_200_000, 83_500_000)).toBe("-300,000");
  });

  it("keeps a signed two-decimal change for rate indicators and a dash when a side is missing", () => {
    expect(formatChangeFor("unemployment", 6.5, 6.4)).toBe("+0.10");
    expect(formatChangeFor("population", null, 1)).toBe("—");
  });
});
