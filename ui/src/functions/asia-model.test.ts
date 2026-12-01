/**
 * ASIA pane model — gaps stay gaps, medians ignore missing names, dates parse in UTC.
 */
import { describe, expect, it } from "vitest";
import {
  asOfLabel,
  basketStats,
  boardsWithoutCount,
  boardTiles,
  cellText,
  dateCategories,
  dateToMs,
  describeState,
  ENDPOINT_CATALOG,
  explorerColumns,
  filterRows,
  fmtChangePct,
  fmtFixed,
  marginPoints,
  medianOf,
  numberOrNull,
  seriesValues,
  textOrNull,
  toneOf,
} from "./asia-model";

describe("numberOrNull", () => {
  it("keeps finite numbers and turns gaps into null, never zero", () => {
    expect(numberOrNull(1.5)).toBe(1.5);
    expect(numberOrNull(0)).toBe(0);
    expect(numberOrNull("-")).toBeNull();
    expect(numberOrNull("--")).toBeNull();
    expect(numberOrNull("")).toBeNull();
    expect(numberOrNull(null)).toBeNull();
    expect(numberOrNull(undefined)).toBeNull();
    expect(numberOrNull(Number.NaN)).toBeNull();
    expect(numberOrNull(Number.POSITIVE_INFINITY)).toBeNull();
    expect(numberOrNull(true)).toBeNull();
    expect(numberOrNull("12.5")).toBe(12.5);
  });
});

describe("formatting", () => {
  it("renders gaps as a dash and signs percentages", () => {
    expect(fmtFixed(null)).toBe("—");
    expect(fmtFixed(3.14159, 2)).toBe("3.14");
    expect(fmtChangePct(null)).toBe("—");
    expect(fmtChangePct(0)).toBe("0.00%");
    expect(fmtChangePct(1.234)).toBe("+1.23%");
    expect(fmtChangePct(-0.5)).toBe("-0.50%");
  });

  it("tones a change by sign and leaves gaps and zero neutral", () => {
    expect(toneOf(1)).toBe("positive");
    expect(toneOf(-1)).toBe("negative");
    expect(toneOf(0)).toBe("muted");
    expect(toneOf(null)).toBe("muted");
  });

  it("shows the UTC time of an as-of stamp, or a dash", () => {
    expect(asOfLabel("2026-11-29T06:05:09.123+00:00")).toBe("06:05:09 UTC");
    expect(asOfLabel(null)).toBe("—");
    expect(asOfLabel("not a date")).toBe("—");
  });

  it("formats generic table cells without inventing values", () => {
    expect(cellText(null)).toBe("—");
    expect(cellText("")).toBe("—");
    expect(cellText(true)).toBe("yes");
    expect(cellText({ a: 1 })).toBe('{"a":1}');
    expect(cellText(Number.NaN)).toBe("—");
  });
});

describe("filterRows", () => {
  const rows = [
    { symbol: "600519.SS", name: "Moutai" },
    { symbol: "0700.HK", name: "Tencent" },
  ];

  it("keeps every row for an empty query and matches case-insensitively on any key", () => {
    expect(filterRows(rows, "", ["symbol"])).toHaveLength(2);
    expect(filterRows(rows, "  tencent ", ["symbol", "name"])).toEqual([rows[1]]);
    expect(filterRows(rows, "0700", ["symbol"])).toEqual([rows[1]]);
    expect(filterRows(rows, "zzz", ["symbol", "name"])).toEqual([]);
  });
});

describe("basketStats", () => {
  it("counts only names that returned a quote and takes the median of those", () => {
    const stats = basketStats([
      { symbol: "A", last: 10, change_pct: 2 },
      { symbol: "B", last: 20, change_pct: -1 },
      { symbol: "C", last: 30, change_pct: 0 },
      { symbol: "D", last: null, change_pct: null },
      { symbol: "E", last: 40, change_pct: null },
    ]);
    expect(stats.listed).toBe(5);
    expect(stats.priced).toBe(4);
    expect(stats.missing).toBe(1);
    expect(stats.advancers).toBe(1);
    expect(stats.decliners).toBe(1);
    expect(stats.unchanged).toBe(1);
    expect(stats.medianChangePct).toBe(0);
  });

  it("returns a null median when no name has a change", () => {
    expect(
      basketStats([{ symbol: "A", last: null, change_pct: null }]).medianChangePct,
    ).toBeNull();
  });
});

describe("medianOf", () => {
  it("averages the middle pair for an even count and ignores gaps", () => {
    expect(medianOf([1, 3, 2, 4])).toBe(2.5);
    expect(medianOf([5, null, 1, 3])).toBe(3);
    expect(medianOf([])).toBeNull();
    expect(medianOf([null])).toBeNull();
  });
});

describe("dates and series", () => {
  it("parses YYYY-MM-DD as UTC and rejects other text", () => {
    expect(dateToMs("2026-11-27 00:00:00")).toBe(Date.UTC(2026, 10, 27));
    expect(dateToMs("27/11/2026")).toBeNull();
    expect(dateToMs(null)).toBeNull();
  });

  it("orders categories oldest first and keeps gaps in value series", () => {
    const rows = [
      { date: "2026-11-27", north: null },
      { date: "2026-11-25", north: 1 },
      { date: "2026-11-26", north: 2 },
    ];
    expect(dateCategories(rows)).toEqual(["2026-11-25", "2026-11-26", "2026-11-27"]);
    expect(seriesValues(rows, "north")).toEqual([1, 2, null]);
  });

  it("builds margin points in time order and leaves gaps as null", () => {
    const points = marginPoints([
      { date: "2026-11-26", financing_balance: 2 },
      { date: "2026-11-25", financing_balance: null },
    ]);
    expect(points.map((p) => p.t)).toEqual([
      Date.UTC(2026, 10, 25),
      Date.UTC(2026, 10, 26),
    ]);
    expect(points[0].v).toBeNull();
    expect(points[1].v).toBe(2);
  });
});

describe("boardTiles", () => {
  it("sizes a board by its member count and colours by change ratio", () => {
    const tiles = boardTiles([
      { board_code: "BK1326", name: "Semis", constituents: 80, up_count: 25, down_count: 5, change_pct: 2.5 },
      { board_code: "BK0002", name: "Unpriced", constituents: 30, up_count: 3, down_count: 1, change_pct: null },
    ]);
    expect(tiles.map((t) => t.id)).toEqual(["BK1326", "BK0002"]);
    expect(tiles[0].value).toBe(80);
    expect(tiles[0].change).toBeCloseTo(0.025);
    expect(tiles[1].change).toBeNull();
  });

  it("never sizes a tile by moving stocks: a board without a member count is not drawn", () => {
    const tiles = boardTiles([
      { board_code: "BK0001", name: "Moving only", constituents: null, up_count: 25, down_count: 5, change_pct: 1 },
      { board_code: "BK0003", name: "Zero", constituents: 0, up_count: 1, down_count: 1, change_pct: 1 },
      { board_code: "BK0004", name: "Sized", constituents: 12, up_count: 1, down_count: 0, change_pct: 0.5 },
    ]);
    expect(tiles.map((t) => t.id)).toEqual(["BK0004"]);
    expect(tiles[0].value).toBe(12);
  });
});

describe("boardsWithoutCount", () => {
  it("counts coded boards whose member count is not known, and ignores rows without a code", () => {
    expect(
      boardsWithoutCount([
        { board_code: "BK1", constituents: 4 },
        { board_code: "BK2", constituents: null },
        { board_code: "BK3" },
        { name: "No code" },
      ]),
    ).toBe(2);
  });
});

describe("explorerColumns and describeState", () => {
  it("unions row keys up to the cap", () => {
    expect(explorerColumns([{ a: 1 }, { a: 2, b: 3 }], 12)).toEqual(["a", "b"]);
    expect(explorerColumns([{ a: 1, b: 2, c: 3 }], 2)).toEqual(["a", "b"]);
  });

  it("names provider outages and input errors and stays quiet for ok", () => {
    expect(describeState({ status: "ok" }, undefined)).toBeNull();
    expect(
      describeState(
        { status: "provider_unavailable", warnings: ["push2 is unreachable"] },
        undefined,
      ),
    ).toEqual({ title: "Upstream unavailable", body: "push2 is unreachable" });
    expect(describeState({ status: "input_error", warnings: [] }, undefined)?.title).toBe(
      "Check the input",
    );
    expect(describeState(undefined, new Error("boom"))).toEqual({
      title: "Asia markets unavailable",
      body: "boom",
    });
  });
});

describe("catalogue and text", () => {
  it("lists each endpoint id once", () => {
    const ids = ENDPOINT_CATALOG.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("hsgt_daily");
  });

  it("trims text and treats blanks as absent", () => {
    expect(textOrNull("  x ")).toBe("x");
    expect(textOrNull("   ")).toBeNull();
    expect(textOrNull(3)).toBeNull();
  });
});
