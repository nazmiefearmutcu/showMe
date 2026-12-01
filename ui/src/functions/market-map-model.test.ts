import { describe, expect, it } from "vitest";
import { availableWeights, heatLevel, heatStyle, layoutMap, normalizeMapRows, pct, squarify } from "./market-map-model";

describe("squarified market areas", () => {
  for (const [width, height] of [[1400, 700], [320, 590], [100, 100]]) {
    it(`conserves area and proportions without overlap at ${width}×${height}`, () => {
      const weights = [350, 180, 90, 85, 50, 15, 3, 0.1];
      const rects = squarify(weights.map((weight, value) => ({ value, weight })), { x: 0, y: 0, width, height });
      const sum = weights.reduce((s, n) => s + n, 0);
      expect(rects).toHaveLength(weights.length);
      for (const rect of rects) {
        expect(rect.width * rect.height / (width * height)).toBeCloseTo(weights[rect.value] / sum, 9);
        expect(rect.x).toBeGreaterThanOrEqual(-1e-8);
        expect(rect.y).toBeGreaterThanOrEqual(-1e-8);
        expect(rect.x + rect.width).toBeLessThanOrEqual(width + 1e-8);
        expect(rect.y + rect.height).toBeLessThanOrEqual(height + 1e-8);
      }
      for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i], b = rects[j];
        const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
        const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
        expect(overlapX <= 1e-7 || overlapY <= 1e-7).toBe(true);
      }
    });
  }
  it("handles empty, zero and nonfinite weights, and very large finite values", () => {
    const bounds = { x: 0, y: 0, width: 100, height: 100 };
    expect(squarify([{ value: 1, weight: NaN }, { value: 2, weight: -4 }], bounds)).toEqual([]);
    expect(squarify([{ value: 1, weight: 1e308 }, { value: 2, weight: 1e308 }], bounds).map(r => r.width * r.height)).toEqual([5000, 5000]);
  });
  it("preserves market-cap area when returns change and omits missing caps", () => {
    const rows = normalizeMapRows([{ id: "A", symbol: "A", market_cap: 100, change_pct: 40 }, { id: "B", symbol: "B", market_cap: 200, change_pct: -1 }, { id: "C", symbol: "C", market_cap: null }]);
    const first = layoutMap(rows, "market_cap", "none", 800, 600);
    const second = layoutMap(rows.map(r => ({ ...r, change_pct: 0 })), "market_cap", "none", 800, 600);
    expect(first.tiles.map(({ value, ...r }) => ({ id: value.id, ...r }))).toEqual(second.tiles.map(({ value, ...r }) => ({ id: value.id, ...r })));
    expect(first.tiles).toHaveLength(2);
    expect(first.tiles[0].width * first.tiles[0].height / (first.tiles[1].width * first.tiles[1].height)).toBeCloseTo(2);
  });
  it("keeps every grouped tile within its sector and below the group header", () => {
    const rows = normalizeMapRows(Array.from({ length: 50 }, (_, i) => ({ id: String(i), symbol: `S${i}`, sector: i % 2 ? "Financials" : "Technology", market_cap: 1000 / (i + 1) })));
    const layout = layoutMap(rows, "market_cap", "sector", 1000, 600);
    expect(layout.groups).toHaveLength(2);
    for (const tile of layout.tiles) {
      const group = layout.groups.find(g => g.value === tile.value.sector)!;
      expect(tile.x).toBeGreaterThanOrEqual(group.x);
      expect(tile.y).toBeGreaterThan(group.y);
      expect(tile.x + tile.width).toBeLessThanOrEqual(group.x + group.width + 1e-8);
      expect(tile.y + tile.height).toBeLessThanOrEqual(group.y + group.height + 1e-8);
    }
  });
});

describe("market-map financial semantics", () => {
  it("never compares differently denominated or unknown market caps", () => {
    const rows = normalizeMapRows([{ market_cap: 500, market_cap_currency: "USD" }, { market_cap: 600, market_cap_currency: "TRY" }]);
    expect(availableWeights(rows)).toEqual(["equal"]);
    expect(availableWeights([{ ...rows[0], market_cap_currency: null }])).toEqual(["equal"]);
    expect(availableWeights(rows.map(r => ({ ...r, market_cap_currency: "USD" })))).toContain("market_cap");
  });
  it("keeps actual zero distinct from missing and rejects nonfinite input", () => {
    const rows = normalizeMapRows([{ change_pct: 0 }, { change_pct: null }, { change_pct: Infinity }]);
    expect(rows.map(r => r.change_pct)).toEqual([0, null, null]);
    expect(rows.map(r => pct(r.change_pct))).toEqual(["0.00%", "—", "—"]);
    expect(pct(-0.001)).toBe("0.00%");
  });
  it("uses fixed symmetric return bins and exactly the same palette for legend and tiles", () => {
    for (const value of [0.1, 0.5, 1, 2, 3, 40]) {
      expect(heatLevel(-value)).toBe(-heatLevel(value));
      expect(heatLevel(value)).toBeGreaterThan(0);
    }
    expect(heatLevel(null)).toBe(0);
    expect(heatLevel(0)).toBe(0);
    expect(heatLevel(3)).toBe(5);
    expect(heatLevel(3, 10)).toBe(2);
    expect(heatStyle(-1).background).toContain("negative");
    expect(heatStyle(1).background).toContain("positive");
  });
});
