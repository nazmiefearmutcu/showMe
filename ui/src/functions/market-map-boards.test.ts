/** China board tiles for the MAP view: sized by moving stocks, gaps stay gaps. */
import { describe, expect, it } from "vitest";
import { boardRowsToMap, layoutMap, rowWeight, availableWeights } from "./market-map-model";

const rows = [
  { board_code: "BK0475", name: "Banks", change_pct: 1.25, up_count: 30, down_count: 10 },
  { board_code: "BK0477", name: "Liquor", change_pct: -0.8, up_count: 4, down_count: 16 },
  { board_code: "BK0999", name: "Quiet", change_pct: null, up_count: 0, down_count: 0 },
  { board_code: "BK0998", name: "Partial", change_pct: 0.5, up_count: null, down_count: 3 },
];

describe("boardRowsToMap", () => {
  const mapped = boardRowsToMap(
    rows,
    "Eastmoney public endpoints (keyless)",
    "2026-11-29T06:00:00+00:00",
  );

  it("maps one tile per board with the board name as its sector", () => {
    expect(mapped.map((row) => row.sector)).toEqual([
      "Banks",
      "Liquor",
      "Quiet",
      "Partial",
    ]);
    expect(mapped[0]).toMatchObject({
      id: "BK0475",
      country: "CN",
      symbol: "",
      change_pct: 1.25,
      change_pct_period: "1D",
      quote_type: "board",
      source: "Eastmoney public endpoints (keyless)",
      as_of: "2026-11-29T06:00:00+00:00",
    });
  });

  it("sizes a tile by the stocks that moved, and leaves a board without both counts unsized", () => {
    expect(mapped[0].constituents).toBe(40);
    expect(mapped[1].constituents).toBe(20);
    expect(mapped[3].constituents).toBeNull();
    expect(rowWeight(mapped[3], "constituents")).toBe(0);
    expect(rowWeight(mapped[0], "constituents")).toBe(40);
  });

  it("keeps a missing change as a gap, never zero", () => {
    expect(mapped[2].change_pct).toBeNull();
    expect(mapped[2].constituents).toBeNull();
  });

  it("drops an unsized board from the treemap layout", () => {
    const layout = layoutMap(mapped, "constituents", "none", 800, 400);
    const ids = layout.tiles.map((tile) => tile.value.id);
    expect(ids).toEqual(["BK0475", "BK0477"]);
  });

  it("returns nothing for a missing payload", () => {
    expect(boardRowsToMap(undefined, null, null)).toEqual([]);
    expect(boardRowsToMap(null, null, null)).toEqual([]);
  });

  it("uses a board name when the code is missing and skips non-object rows", () => {
    const odd = boardRowsToMap(
      [null, { name: "Energy", change_pct: 2 }] as unknown as Record<string, unknown>[],
      null,
      null,
    );
    expect(odd).toHaveLength(1);
    expect(odd[0].name).toBe("Energy");
    expect(odd[0].source).toBe("board snapshot");
  });

  it("does not offer a currency-weighted size for board tiles", () => {
    expect(availableWeights(mapped)).toEqual(["equal"]);
  });
});
