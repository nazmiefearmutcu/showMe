/**
 * WBDA helpers: the six-country limit, the custom year window checks, request
 * parameters and gap-preserving overlay points.
 */
import { describe, expect, it } from "vitest";
import {
  countryParams,
  countriesParam,
  customWindowError,
  indicatorParams,
  overlaySeries,
  parseStoredCountries,
  rankLabel,
  seriesParams,
  toggleCountry,
} from "./WBDA-math";

describe("toggleCountry", () => {
  it("adds and removes an ISO3 code in upper case", () => {
    expect(toggleCountry(["USA"], "deu")).toEqual({
      selected: ["USA", "DEU"],
      blocked: false,
    });
    expect(toggleCountry(["USA", "DEU"], "USA")).toEqual({
      selected: ["DEU"],
      blocked: false,
    });
  });

  it("refuses a seventh country instead of dropping one", () => {
    const six = ["USA", "DEU", "CHN", "JPN", "GBR", "FRA"];
    expect(toggleCountry(six, "ITA")).toEqual({ selected: six, blocked: true });
  });
});

describe("parseStoredCountries", () => {
  it("cleans a stored list: upper case, no duplicates, no non-codes, at most six", () => {
    expect(parseStoredCountries("usa, deu usa;CHN 12")).toEqual(["USA", "DEU", "CHN"]);
    expect(parseStoredCountries("USA,DEU,CHN,JPN,GBR,FRA,ITA")).toHaveLength(6);
    expect(parseStoredCountries("")).toEqual([]);
  });

  it("round-trips through countriesParam", () => {
    expect(countriesParam(["USA", "DEU"])).toBe("USA,DEU");
    expect(parseStoredCountries(countriesParam(["USA", "DEU"]))).toEqual(["USA", "DEU"]);
  });
});

describe("customWindowError", () => {
  it("accepts a sound window and names each rule it breaks", () => {
    expect(customWindowError("1990", "2000", 2026)).toBeNull();
    expect(customWindowError("", "2000", 2026)).toMatch(/start year and an end year/);
    expect(customWindowError("1950", "2000", 2026)).toMatch(/from 1960 to 2026/);
    expect(customWindowError("2000", "2030", 2026)).toMatch(/from 1960 to 2026/);
    expect(customWindowError("2010", "2000", 2026)).toMatch(/must not be after/);
    expect(customWindowError("1900", "2026", 2026)).toMatch(/from 1960/);
  });
});

describe("request parameters", () => {
  it("sends custom years only with the custom preset", () => {
    expect(
      seriesParams({
        indicator: "SP.POP.TOTL",
        countries: ["USA", "DEU"],
        years: "10",
        startYear: "1",
        endYear: "2",
      }),
    ).toEqual({
      mode: "series",
      indicator: "SP.POP.TOTL",
      countries: "USA,DEU",
      years: "10",
    });
    expect(
      seriesParams({
        indicator: "SP.POP.TOTL",
        countries: ["USA"],
        years: "custom",
        startYear: "1990",
        endYear: "2000",
      }),
    ).toEqual({
      mode: "series",
      indicator: "SP.POP.TOTL",
      countries: "USA",
      years: "custom",
      start_year: 1990,
      end_year: 2000,
    });
  });

  it("searches only with at least two characters", () => {
    expect(indicatorParams("g")).toBeNull();
    expect(indicatorParams("  gdp   per ")).toEqual({
      mode: "indicators",
      query: "gdp per",
    });
    expect(countryParams("de")).toEqual({ mode: "countries", query: "de" });
  });
});

describe("rankLabel", () => {
  it("reads a rank as 'n of m' and an unavailable rank as a dash", () => {
    expect(rankLabel(2, 5)).toBe("2 of 5");
    expect(rankLabel(null, 5)).toBe("—");
    expect(rankLabel(2, undefined)).toBe("—");
  });
});

describe("overlaySeries", () => {
  it("keeps a missing year as a gap and drops a date it cannot read", () => {
    const [usa, deu] = overlaySeries([
      {
        id: "USA",
        label: "United States",
        observations: [
          { date: "2023-01-01", value: 100 },
          { date: "2022-01-01", value: null },
          { date: "bad", value: 1 },
        ],
      },
      { id: "DEU", label: "Germany", observations: [] },
    ]);
    expect(usa?.points).toEqual([
      { t: Date.parse("2023-01-01"), v: 100 },
      { t: Date.parse("2022-01-01"), v: null },
    ]);
    expect(deu?.points).toEqual([]);
    expect(usa?.label).toBe("United States");
  });
});
