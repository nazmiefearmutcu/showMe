import { describe, expect, it } from "vitest";
import {
  IMFX_MAX_COUNTRIES,
  countryLabel,
  frequencyLabel,
  isIndicatorCode,
  parseCountryList,
  toggleCountry,
  yearRangeProblem,
} from "./macro-country-math";

describe("parseCountryList", () => {
  it("keeps ISO3 codes in order, upper-cases them and drops duplicates", () => {
    expect(parseCountryList("usa, GBR  usa;DEU", IMFX_MAX_COUNTRIES).codes).toEqual([
      "USA",
      "GBR",
      "DEU",
    ]);
  });

  it("reports names and other non-codes instead of sending them", () => {
    const result = parseCountryList("United States, DEU", IMFX_MAX_COUNTRIES);
    expect(result.codes).toEqual(["DEU"]);
    expect(result.rejected).toEqual(["United", "States"]);
  });

  it("flags a list longer than the limit", () => {
    const result = parseCountryList("USA GBR DEU FRA", 3);
    expect(result.overLimit).toBe(true);
    expect(result.codes).toHaveLength(4);
  });
});

describe("toggleCountry", () => {
  it("removes a present code and adds an absent one", () => {
    expect(toggleCountry(["USA", "GBR"], "USA", 12)).toEqual(["GBR"]);
    expect(toggleCountry(["USA"], "DEU", 12)).toEqual(["USA", "DEU"]);
  });

  it("refuses to add past the limit", () => {
    expect(toggleCountry(["USA", "GBR"], "DEU", 2)).toEqual(["USA", "GBR"]);
  });
});

describe("yearRangeProblem", () => {
  it("accepts blank years and an ordered range", () => {
    expect(yearRangeProblem("", "")).toBeNull();
    expect(yearRangeProblem("2000", "2024")).toBeNull();
  });

  it("names a backwards range, a non-year and an out-of-range year", () => {
    expect(yearRangeProblem("2024", "2020")).toBe("The first year is after the last year.");
    expect(yearRangeProblem("abc", "")).toMatch(/first year/);
    expect(yearRangeProblem("", "1800")).toMatch(/last year/);
  });
});

describe("labels and codes", () => {
  it("labels a country with its ISO3 code, or the code alone without a name", () => {
    expect(countryLabel("United States", "USA")).toBe("United States (USA)");
    expect(countryLabel("", "USA")).toBe("USA");
  });

  it("accepts IMF indicator codes and refuses path characters", () => {
    expect(isIndicatorCode("NGDP_RPCH")).toBe(true);
    expect(isIndicatorCode("../admin")).toBe(false);
  });

  it("maps FREQ codes to words", () => {
    expect(frequencyLabel("A")).toBe("annual");
    expect(frequencyLabel("Q")).toBe("quarterly");
    expect(frequencyLabel("M")).toBe("monthly");
  });
});
