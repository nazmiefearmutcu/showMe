/**
 * Facet coverage and the sort vocabulary the EQS builder shares with the backend.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_EQS_SORT,
  EMPTY_FACET_COVERAGE,
  EQS_SORT_OPTIONS,
  pickerCoverageNote,
  readFacetCoverage,
} from "./criteria";

describe("readFacetCoverage", () => {
  it("reads reported and rows counts per facet", () => {
    const out = readFacetCoverage({
      country: { reported: 4, rows: 4 },
      exchange: { reported: 2, rows: 4 },
      sector: { reported: 4, rows: 4 },
    });
    expect(out.exchange).toEqual({ reported: 2, rows: 4 });
    expect(out.country).toEqual({ reported: 4, rows: 4 });
  });

  it("drops malformed entries to null instead of inventing a count", () => {
    const out = readFacetCoverage({
      country: { reported: -1, rows: 4 },
      exchange: { reported: 5, rows: 4 },
      sector: "many",
    });
    expect(out).toEqual(EMPTY_FACET_COVERAGE);
  });

  it("returns empty coverage for a missing or non-object value", () => {
    expect(readFacetCoverage(undefined)).toEqual(EMPTY_FACET_COVERAGE);
    expect(readFacetCoverage(null)).toEqual(EMPTY_FACET_COVERAGE);
    expect(readFacetCoverage("nope")).toEqual(EMPTY_FACET_COVERAGE);
  });
});

describe("pickerCoverageNote", () => {
  it("asks for a screen before any scan has reported values", () => {
    expect(pickerCoverageNote([], null)).toBe("run a screen to list values");
  });

  it("says nothing when every row reported the field", () => {
    expect(pickerCoverageNote(["NYSE"], { reported: 3, rows: 3 })).toBeNull();
  });

  it("says how many rows the values cover when the report is partial", () => {
    expect(pickerCoverageNote(["NYSE"], { reported: 3, rows: 5 })).toBe(
      "3 of 5 rows report this field; the other 2 match no value here",
    );
  });

  it("names the gap when no scanned row reported the field", () => {
    expect(pickerCoverageNote([], { reported: 0, rows: 5 })).toBe(
      "no scanned row reported this field",
    );
  });

  it("says the last scan matched no rows instead of asking for a screen again", () => {
    expect(pickerCoverageNote([], { reported: 0, rows: 0 })).toBe("the last scan matched no rows");
  });
});

describe("EQS sort vocabulary", () => {
  it("offers the keys the backend applies, with market cap as the default", () => {
    expect(EQS_SORT_OPTIONS.map((o) => o.key)).toEqual([
      "market_cap_desc",
      "pe_asc",
      "div_yield_desc",
      "matched_score",
    ]);
    expect(DEFAULT_EQS_SORT).toBe("market_cap_desc");
  });
});
