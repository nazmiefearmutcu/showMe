import { describe, expect, it } from "vitest";
import {
  recessionNote,
  SELECTION_CSV_HEADER,
  selectionCsvRows,
  type SelectionSeries,
} from "./DEXP-math";

const CPI: SelectionSeries = {
  label: "CPI (Index)",
  provider: "imf",
  seriesId: "IFS/M.US.PCPI_IX",
  unit: "Index",
  source: "IMF IFS",
  asOf: "2026-09-01",
  observations: [
    { date: "2026-07-01", value: 101.2 },
    { date: "2026-08-01", value: null },
    { date: "2026-09-01", value: 102.0 },
  ],
};

const UNRATE: SelectionSeries = {
  label: "Unemployment",
  provider: "fred",
  seriesId: "UNRATE",
  unit: null,
  source: "FRED",
  asOf: null,
  observations: [{ date: "2026-09-01", value: 4.1 }],
};

describe("selectionCsvRows", () => {
  it("writes one long-format row per observation in selection order", () => {
    const rows = selectionCsvRows([CPI, UNRATE]);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toEqual([
      "CPI (Index)",
      "imf",
      "IFS/M.US.PCPI_IX",
      "Index",
      "2026-07-01",
      101.2,
      "IMF IFS",
      "2026-09-01",
    ]);
    expect(rows[3]).toEqual([
      "Unemployment",
      "fred",
      "UNRATE",
      "",
      "2026-09-01",
      4.1,
      "FRED",
      "",
    ]);
  });

  it("keeps a gap as a null value, never zero", () => {
    const gap = selectionCsvRows([CPI])[1];
    expect(gap[5]).toBeNull();
  });

  it("has a header that matches the row width", () => {
    expect(selectionCsvRows([CPI])[0]).toHaveLength(SELECTION_CSV_HEADER.length);
  });

  it("returns no rows for an empty selection", () => {
    expect(selectionCsvRows([])).toEqual([]);
  });
});

describe("recessionNote", () => {
  it("says shading is off when the toggle is off", () => {
    expect(recessionNote(null, false)).toBe("Recession shading off.");
  });

  it("says dates are not loaded when the series has no recession payload", () => {
    expect(recessionNote(undefined, true)).toBe(
      "Recession dates not loaded for this series.",
    );
  });

  it("names the reason when the recession read is unavailable", () => {
    expect(
      recessionNote({ status: "unavailable", reason: "USREC unavailable: timeout" }, true),
    ).toBe("Recession dates unavailable: USREC unavailable: timeout.");
  });

  it("states the last peak and trough from the USREC periods", () => {
    const note = recessionNote(
      {
        status: "ok",
        as_of: "2026-09-01",
        periods: [
          { start: "2001-03-01", end: "2001-11-01" },
          { start: "2020-03-01", end: "2020-04-01" },
        ],
      },
      true,
    );
    expect(note).toContain("through 2026-09-01");
    expect(note).toContain("Last peak 2020-02, last trough 2020-04");
    expect(note).toContain("Peak is the month before the first recession month; trough is the last recession month.");
  });

  it("names the series as US recessions, shaded as a reference for any series", () => {
    const note = recessionNote({ status: "ok", as_of: "2026-09-01", periods: [] }, true);
    expect(note).toContain("US recessions (NBER dates, FRED USREC)");
    expect(note).toContain("shaded as a reference for any series");
  });

  it("flags a recession that has no trough yet as ongoing", () => {
    const note = recessionNote(
      {
        status: "ok",
        as_of: "2026-09-01",
        periods: [{ start: "2026-07-01", end: "2026-09-01" }],
      },
      true,
    );
    expect(note).toContain("Recession since 2026-06, ongoing (no trough yet)");
  });

  it("reports an empty window without inventing a period", () => {
    const note = recessionNote({ status: "ok", as_of: "2026-09-01", periods: [] }, true);
    expect(note).toContain("No recession period in the window.");
  });
});
