/**
 * STCA helpers: province lists follow the backend presets, requests carry only
 * the parameters the handler reads, and gaps stay gaps in every formatter.
 */
import { describe, expect, it } from "vitest";
import {
  findParams,
  formatStcaChange,
  formatStcaValue,
  isVectorId,
  provincesFor,
  resolveProvince,
  seriesParams,
  tableLabel,
  toPoints,
  topicOf,
} from "./STCA-math";

describe("provincesFor", () => {
  it("lists all provinces and territories for the provincial GDP preset", () => {
    const names = provincesFor("statcan-gdp-provincial");
    expect(names).toHaveLength(14);
    expect(names).toContain("Yukon");
    expect(names[0]).toBe("Canada");
  });

  it("omits the territories for labour force and housing starts", () => {
    expect(provincesFor("statcan-labour-force")).toHaveLength(11);
    expect(provincesFor("statcan-housing-starts")).not.toContain("Nunavut");
  });

  it("is empty for national-only series", () => {
    expect(provincesFor("statcan-cpi")).toEqual([]);
    expect(provincesFor("statcan-gdp")).toEqual([]);
  });
});

describe("resolveProvince", () => {
  it("keeps a province the series carries and falls back to Canada otherwise", () => {
    expect(resolveProvince("statcan-gdp-provincial", "Ontario")).toBe("Ontario");
    expect(resolveProvince("statcan-labour-force", "Yukon")).toBe("Canada");
    expect(resolveProvince("statcan-cpi", "Ontario")).toBe("Canada");
  });
});

describe("topicOf", () => {
  it("maps a preset back to its topic and falls back to GDP for an unknown key", () => {
    expect(topicOf("statcan-cpi").id).toBe("cpi");
    expect(topicOf("statcan-gdp-provincial").id).toBe("gdp");
    expect(topicOf("nope").id).toBe("gdp");
  });
});

describe("seriesParams", () => {
  it("sends the preset, the province where one applies and the window", () => {
    expect(
      seriesParams({ preset: "statcan-labour-force", province: "Ontario", range: "5Y" }),
    ).toEqual({
      mode: "series",
      preset: "statcan-labour-force",
      date_range: "5Y",
      province: "Ontario",
    });
  });

  it("does not send a province to a national series", () => {
    const params = seriesParams({
      preset: "statcan-cpi",
      province: "Canada",
      range: "MAX",
    });
    expect(params).toEqual({ mode: "series", preset: "statcan-cpi", date_range: "MAX" });
    expect("province" in params).toBe(false);
  });

  it("sends a vector instead of the preset when one is chosen in the finder", () => {
    expect(
      seriesParams({
        preset: "statcan-cpi",
        province: "Canada",
        range: "10Y",
        vector: "v65201211",
      }),
    ).toEqual({
      mode: "series",
      vector: "v65201211",
      date_range: "10Y",
    });
  });
});

describe("findParams", () => {
  it("collapses spaces and refuses a query too short to search", () => {
    expect(findParams("  36-10-0104   Ontario ")).toEqual({
      mode: "find",
      query: "36-10-0104 Ontario",
    });
    expect(findParams("ON")).toBeNull();
  });
});

describe("isVectorId", () => {
  it("accepts vNNN and rejects anything else", () => {
    expect(isVectorId("v41690973")).toBe(true);
    expect(isVectorId("41690973")).toBe(false);
    expect(isVectorId("v12x")).toBe(false);
  });
});

describe("formatters keep gaps as gaps", () => {
  it("shows an em dash for a missing value, never zero", () => {
    expect(formatStcaValue(null)).toBe("—");
    expect(formatStcaValue(undefined)).toBe("—");
    expect(formatStcaValue(Number.NaN)).toBe("—");
    expect(formatStcaValue(0)).toBe("0");
  });

  it("formats thousands and two decimals", () => {
    expect(formatStcaValue(160.8)).toBe("160.8");
    expect(formatStcaValue(1234567.891)).toBe("1,234,567.89");
  });

  it("signs a change and keeps a gap as a dash", () => {
    expect(formatStcaChange(1.5)).toBe("+1.5");
    expect(formatStcaChange(-2)).toBe("−2");
    expect(formatStcaChange(0)).toBe("0");
    expect(formatStcaChange(null)).toBe("—");
  });

  it("states an unnamed table as a dash", () => {
    expect(tableLabel("36-10-0487")).toBe("36-10-0487");
    expect(tableLabel(null)).toBe("—");
  });
});

describe("toPoints", () => {
  it("keeps a gap as null and drops a row whose date cannot be read", () => {
    const points = toPoints([
      { date: "2024-01-01", value: 1 },
      { date: "2024-02-01", value: null },
      { date: "not a date", value: 3 },
    ]);
    expect(points).toHaveLength(2);
    expect(points[1]?.v).toBeNull();
  });

  it("returns no points for missing observations", () => {
    expect(toPoints(undefined)).toEqual([]);
    expect(toPoints(null)).toEqual([]);
  });
});
