import { describe, expect, it } from "vitest";
import {
  cellText,
  extractRows,
  extractSeries,
  numericValue,
  pickField,
  pickFundamental,
  pickKeyStat,
  tableColumns,
  timeValue,
} from "./series";

describe("extractRows reads rows from any result shape", () => {
  it("prefers the top-level rows", () => {
    expect(extractRows({ rows: [{ a: 1 }] })).toEqual([{ a: 1 }]);
  });

  it("reads data.rows, data.series or a bare data array", () => {
    expect(extractRows({ data: { rows: [{ a: 2 }] } })).toEqual([{ a: 2 }]);
    expect(extractRows({ data: { series: [{ a: 3 }] } })).toEqual([{ a: 3 }]);
    expect(extractRows({ data: [{ a: 4 }, "junk", null, [1]] })).toEqual([{ a: 4 }]);
  });

  it("returns nothing rather than a single object of values", () => {
    expect(extractRows({ data: { price: 10 } })).toEqual([]);
    expect(extractRows(null)).toEqual([]);
    expect(extractRows(undefined)).toEqual([]);
  });
});

describe("numericValue and timeValue never invent a number", () => {
  it("accepts finite numbers and numeric strings only", () => {
    expect(numericValue(3)).toBe(3);
    expect(numericValue("2.5")).toBe(2.5);
    expect(numericValue(Number.NaN)).toBeNull();
    expect(numericValue(Number.POSITIVE_INFINITY)).toBeNull();
    expect(numericValue("")).toBeNull();
    expect(numericValue("n/a")).toBeNull();
    expect(numericValue(null)).toBeNull();
  });

  it("reads ISO dates and epoch seconds or milliseconds", () => {
    expect(timeValue("2026-01-02T00:00:00Z")).toBe(Date.parse("2026-01-02T00:00:00Z"));
    expect(timeValue(1_700_000_000)).toBe(1_700_000_000_000);
    expect(timeValue(1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(timeValue("not a date")).toBeNull();
  });
});

describe("extractSeries builds chart points", () => {
  const rows = [
    { date: "2026-01-03", close: 103 },
    { date: "2026-01-01", close: 101 },
    { date: "2026-01-02", close: null },
  ];

  it("sorts by time and keeps a gap as null, never zero", () => {
    const out = extractSeries(rows, "close");
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.series.points.map((p) => p.v)).toEqual([101, null, 103]);
    expect(out.series.gaps).toBe(1);
    expect(out.series.timeKey).toBe("date");
    expect(out.series.valueKey).toBe("close");
  });

  it("picks the first numeric column when no field is named", () => {
    const out = extractSeries([{ time: "2026-01-01", volume: 5, close: 1 }]);
    expect(out.ok && out.series.valueKey).toBe("volume");
  });

  it("names the missing field instead of plotting something else", () => {
    const out = extractSeries(rows, "vwap");
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toContain('"vwap"');
  });

  it("explains why nothing can be plotted", () => {
    expect(extractSeries([]).ok).toBe(false);
    const noTime = extractSeries([{ name: "x", value: 2 }]);
    expect(noTime.ok).toBe(false);
    if (!noTime.ok) expect(noTime.reason).toMatch(/date or time/);
    const noNumber = extractSeries([{ date: "2026-01-01", name: "x" }]);
    expect(noNumber.ok).toBe(false);
    if (!noNumber.ok) expect(noNumber.reason).toMatch(/numeric/);
  });

  it("drops rows whose time cannot be read", () => {
    const out = extractSeries(
      [
        { date: "2026-01-01", close: 1 },
        { date: "bad", close: 9 },
      ],
      "close",
    );
    expect(out.ok && out.series.points).toEqual([{ t: Date.parse("2026-01-01"), v: 1 }]);
  });
});

describe("pickField and table helpers", () => {
  it("reads a field from data or from the first row", () => {
    expect(pickField({ data: { pb: 4.2 } }, "pb")).toBe(4.2);
    expect(pickField({ data: { rows: [{ pb: 3 }] } }, "pb")).toBe(3);
    expect(pickField({ data: { pe: 9 } }, "pb")).toBeNull();
    expect(pickField({ data: { pb: 1 } }, "")).toBeNull();
  });

  it("chooses up to six columns that hold scalar values", () => {
    const cols = tableColumns([
      { a: 1, b: "x", c: { nested: true }, d: 2, e: 3, f: 4, g: 5 },
    ]);
    expect(cols).toEqual(["a", "b", "d", "e", "f", "g"]);
  });

  it("shows missing values as an em dash and booleans as yes or no", () => {
    expect(cellText(null)).toBe("—");
    expect(cellText(Number.NaN)).toBe("—");
    expect(cellText(true)).toBe("yes");
    expect(cellText(false)).toBe("no");
    expect(cellText(12)).toBe("12");
  });
});

describe("review: timeValue rejects instants a Date cannot hold", () => {
  it("returns null for epoch numbers beyond the JavaScript Date range", () => {
    expect(timeValue(9e15)).toBeNull();
    expect(timeValue(-9e15)).toBeNull();
    expect(timeValue(8.64e15)).toBe(8.64e15);
  });
});

describe("pickKeyStat reads a DES key statistic and never guesses", () => {
  const des = {
    data: {
      key_stats: {
        groups: [
          { id: "valuation", items: [{ key: "trailingPE", value: 18.2, unit: "x" }] },
          { id: "balance_sheet", items: [{ key: "priceToBook", value: 4.25, unit: "x" }] },
        ],
      },
    },
  };

  it("finds a key in any group", () => {
    expect(pickKeyStat(des, "priceToBook")).toBe(4.25);
    expect(pickKeyStat(des, "trailingPE")).toBe(18.2);
  });

  it("gives null for a key the provider did not return, or a result with no key stats", () => {
    expect(pickKeyStat(des, "forwardPE")).toBeNull();
    expect(pickKeyStat({ data: { fetched_at: "x" } }, "priceToBook")).toBeNull();
    expect(pickKeyStat(null, "priceToBook")).toBeNull();
    expect(pickKeyStat(des, "  ")).toBeNull();
  });
});

describe("pickFundamental reads FA ratios and never guesses", () => {
  const fa = {
    data: {
      symbol: "ABC",
      ratios: { return_on_equity: 0.2145, current_ratio: 1.8 },
      notes: "text",
    },
  };

  it("finds an FA ratio under ratios", () => {
    expect(pickFundamental(fa, "return_on_equity")).toBe(0.2145);
    expect(pickFundamental(fa, "current_ratio")).toBe(1.8);
  });

  it("follows a dotted path and finds top-level keys", () => {
    expect(pickFundamental(fa, "ratios.current_ratio")).toBe(1.8);
    expect(pickFundamental(fa, "symbol")).toBe("ABC");
  });

  it("returns null for keys FA does not return, such as P/B", () => {
    expect(pickFundamental(fa, "pb")).toBeNull();
    expect(pickFundamental(fa, "ratios.pb")).toBeNull();
    expect(pickFundamental(fa, "ratios.return_on_equity.extra")).toBeNull();
    expect(pickFundamental(null, "return_on_equity")).toBeNull();
    expect(pickFundamental(fa, "  ")).toBeNull();
  });
});
