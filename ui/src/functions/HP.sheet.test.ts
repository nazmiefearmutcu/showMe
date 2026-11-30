import { describe, expect, it } from "vitest";
import { buildSheetTable, type HPRow } from "./HP.csv";

const bars: HPRow[] = [
  {
    date: "2026-11-26T00:00:00Z",
    open: 10,
    high: 11,
    low: 9,
    close: 10.5,
    adj_close: 10.5,
    volume: 1000,
  },
  {
    date: "2026-11-27T00:00:00Z",
    open: 10.5,
    high: Number.NaN,
    low: 10,
    close: 11,
    volume: undefined,
  },
];

describe("buildSheetTable (HP to SHEET)", () => {
  it("sends the CSV columns with source HP and the envelope as-of", () => {
    const table = buildSheetTable(bars, {
      symbol: "AAPL",
      range: "1Y",
      asOf: "2026-11-27T21:00:00Z",
    });
    expect(table.sourceCode).toBe("HP");
    expect(table.title).toBe("Historical price — AAPL 1Y");
    expect(table.asOf).toBe("2026-11-27T21:00:00Z");
    expect(table.headers).toEqual([
      "date",
      "open",
      "high",
      "low",
      "close",
      "adj_close",
      "volume",
    ]);
    expect(table.rows[0]).toEqual(["2026-11-26", 10, 11, 9, 10.5, 10.5, 1000]);
  });

  it("keeps a non-finite or absent value as a gap, never zero", () => {
    const table = buildSheetTable(bars, {
      symbol: "AAPL",
      range: "1Y",
      asOf: "2026-11-27T21:00:00Z",
    });
    expect(table.rows[1]).toEqual(["2026-11-27", 10.5, null, 10, 11, null, null]);
  });

  it("stamps with the newest bar when the envelope carries no as-of", () => {
    const table = buildSheetTable(bars, { symbol: "AAPL", range: "1Y", asOf: undefined });
    expect(table.asOf).toBe("2026-11-27T00:00:00Z");
  });

  it("refuses to stamp when there is neither an as-of nor a dated bar", () => {
    const table = buildSheetTable([{ open: 1 }], {
      symbol: "AAPL",
      range: "1Y",
      asOf: undefined,
    });
    expect(table.asOf).toBe("");
  });
});
