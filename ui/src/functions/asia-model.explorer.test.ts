/** ASIA explorer model: the eight categories, the region options and the Historical endpoint. */
import { describe, expect, it } from "vitest";
import {
  ENDPOINT_CATALOG,
  ENDPOINT_CATEGORIES,
  EXPLORER_REGION_OPTIONS,
  endpointsIn,
} from "./asia-model";

describe("ASIA explorer model", () => {
  it("has exactly the eight categories, each used by a catalogue entry", () => {
    expect(ENDPOINT_CATEGORIES).toHaveLength(8);
    for (const category of ENDPOINT_CATEGORIES) {
      expect(endpointsIn(category).length).toBeGreaterThan(0);
    }
    const used = new Set(ENDPOINT_CATALOG.map((entry) => entry.category));
    expect([...used].sort()).toEqual([...ENDPOINT_CATEGORIES].sort());
  });

  it("offers All plus the four listing regions", () => {
    expect([...EXPLORER_REGION_OPTIONS]).toEqual(["ALL", "CN A", "CN B", "HK", "US"]);
  });

  it("lists the daily candles under Historical with the symbol and days inputs", () => {
    const candles = endpointsIn("Historical");
    expect(candles.map((entry) => entry.id)).toEqual(["kline_daily"]);
    expect(candles[0].params).toEqual(["symbol", "days"]);
  });

  it("returns an empty list for an unknown category", () => {
    expect(endpointsIn("Options")).toEqual([]);
  });
});
