import { describe, expect, it } from "vitest";
import {
  buildHoldingsTreemap,
  buildPerformers,
  buildSectorSlices,
  costBasis,
  dayReturn,
  positionsCsvRows,
  sectorKey,
  sectorOptions,
  unrealizedReturn,
  UNCLASSIFIED_SECTOR,
  type HoldingLike,
} from "./PORT.holdings";

const rows: HoldingLike[] = [
  {
    symbol: "AAPL",
    quantity: 10,
    avg_cost: 100,
    market_value: 1500,
    unrealized_pnl: 500,
    day_change_pct: 2,
    sector: "Technology",
  },
  {
    symbol: "XOM",
    quantity: 20,
    avg_cost: 50,
    market_value: 1000,
    unrealized_pnl: -200,
    day_change_pct: -1.5,
    sector: "Energy",
  },
  {
    symbol: "BND",
    quantity: 5,
    avg_cost: 90,
    market_value: 500,
    unrealized_pnl: 50,
    day_change_pct: null,
    sector: null,
  },
  {
    symbol: "NEW",
    quantity: 3,
    avg_cost: 10,
    market_value: null,
    unrealized_pnl: null,
    day_change_pct: null,
    sector: "Technology",
  },
];

describe("holdings return helpers", () => {
  it("computes cost basis and unrealized return as a ratio", () => {
    expect(costBasis(rows[0])).toBe(1000);
    expect(unrealizedReturn(rows[0])).toBeCloseTo(0.5, 6);
    expect(unrealizedReturn(rows[1])).toBeCloseTo(-0.2, 6);
  });

  it("returns null, not zero, when cost or P&L is missing", () => {
    expect(costBasis({ symbol: "X", quantity: 2 })).toBeNull();
    expect(unrealizedReturn({ symbol: "X", quantity: 2, avg_cost: 5 })).toBeNull();
    expect(
      unrealizedReturn({ symbol: "X", quantity: 0, avg_cost: 5, unrealized_pnl: 3 }),
    ).toBeNull();
  });

  it("reads entry_price as well as avg_cost", () => {
    expect(costBasis({ symbol: "X", quantity: 2, entry_price: 7 })).toBe(14);
  });

  it("converts the day change percent to a ratio and keeps a missing one null", () => {
    expect(dayReturn(rows[0])).toBeCloseTo(0.02, 6);
    expect(dayReturn(rows[2])).toBeNull();
  });
});

describe("buildHoldingsTreemap", () => {
  it("sizes tiles by market value and colours by day change", () => {
    const map = buildHoldingsTreemap(rows, "day");
    expect(map.tiles.map((t) => t.id)).toEqual(["AAPL", "XOM", "BND"]);
    expect(map.tiles[0].change).toBeCloseTo(0.02, 6);
    expect(map.tiles[2].change).toBeNull();
    expect(map.total).toBe(3000);
  });

  it("colours by unrealized return in P&L mode", () => {
    const map = buildHoldingsTreemap(rows, "pnl");
    expect(map.tiles[0].change).toBeCloseTo(0.5, 6);
    expect(map.tiles[1].change).toBeCloseTo(-0.2, 6);
  });

  it("leaves tiles uncoloured in weight mode but keeps the weight in the sublabel", () => {
    const map = buildHoldingsTreemap(rows, "weight");
    expect(map.tiles.every((t) => t.change === null)).toBe(true);
    expect(map.tiles[0].sublabel).toBe("50.0%");
  });

  it("counts unpriced positions as excluded instead of drawing them at zero", () => {
    const map = buildHoldingsTreemap(rows, "day");
    expect(map.excluded).toBe(1);
    expect(map.tiles.find((t) => t.id === "NEW")).toBeUndefined();
  });
});

describe("buildSectorSlices", () => {
  it("sums valued market value by sector and folds missing sectors into Unclassified", () => {
    const slices = buildSectorSlices(rows);
    expect(slices.map((s) => [s.label, s.value])).toEqual([
      ["Technology", 1500],
      ["Energy", 1000],
      [UNCLASSIFIED_SECTOR, 500],
    ]);
    expect(slices[0].count).toBe(1);
  });

  it("returns no slices for a book with nothing valued", () => {
    expect(buildSectorSlices([{ symbol: "A", market_value: null }])).toEqual([]);
  });

  it("exposes the same sector names for the blotter filter", () => {
    expect(sectorOptions(rows)).toEqual(["Energy", "Technology", UNCLASSIFIED_SECTOR]);
    expect(sectorKey(rows[2])).toBe(UNCLASSIFIED_SECTOR);
  });
});

describe("buildPerformers", () => {
  it("picks best and worst day and holding from the rows that carry the figure", () => {
    const p = buildPerformers(rows);
    expect(p.bestDay).toEqual({ symbol: "AAPL", value: 0.02 });
    expect(p.worstDay).toEqual({ symbol: "XOM", value: -0.015 });
    expect(p.bestHolding?.symbol).toBe("AAPL");
    expect(p.worstHolding?.symbol).toBe("XOM");
  });

  it("returns null for every slot when no row has the figure", () => {
    const p = buildPerformers([{ symbol: "Z", market_value: 10 }]);
    expect(p).toEqual({
      bestDay: null,
      worstDay: null,
      bestHolding: null,
      worstHolding: null,
    });
  });
});

describe("positionsCsvRows", () => {
  it("writes missing numbers as empty cells, never zeros", () => {
    const csv = positionsCsvRows([rows[2], rows[0]]);
    expect(csv[0].slice(0, 8)).toEqual([
      "BND",
      UNCLASSIFIED_SECTOR,
      "",
      5,
      90,
      "",
      500,
      50,
    ]);
    expect(csv[0][8]).toBeCloseTo(11.11, 2);
    expect(csv[0][9]).toBe("");
    expect(csv[1][1]).toBe("Technology");
    expect(csv[1][9]).toBe(2);
  });
});
