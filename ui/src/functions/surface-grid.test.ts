import { describe, expect, it } from "vitest";
import {
  buildSurfaceData,
  datasetUnit,
  gridMetrics,
  LOOKBACK_IDS,
  longCsv,
  pointValue,
  spreadTrack,
  tenorTrack,
  type SurfacePoint,
} from "./surface-grid";

const points: SurfacePoint[] = [
  { date: "2026-01-02", tenor: "2Y", tenor_years: 2, value: 4.0 },
  { date: "2026-01-02", tenor: "10Y", tenor_years: 10, value: 4.5 },
  { date: "2026-01-03", tenor: "2Y", tenor_years: 2, value: 4.1 },
  // 10Y missing on 2026-01-03: a gap, not a zero.
];

describe("gridMetrics", () => {
  it("counts gaps as excluded and computes distribution statistics over finite cells", () => {
    const m = gridMetrics([
      [1, 2],
      [3, null],
    ]);
    expect(m.total).toBe(4);
    expect(m.count).toBe(3);
    expect(m.excluded).toBe(1);
    expect(m.min).toBe(1);
    expect(m.max).toBe(3);
    expect(m.mean).toBeCloseTo(2, 10);
    expect(m.median).toBe(2);
    // Sample standard deviation (n - 1): sqrt(((1-2)^2 + 0 + (3-2)^2) / 2) = 1.
    expect(m.std).toBeCloseTo(1, 10);
    // Population skew is 0 for this symmetric set; excess kurtosis = 2/3 / (2/3)^2 - 3.
    expect(m.skew).toBeCloseTo(0, 10);
    expect(m.kurtosis).toBeCloseTo(-1.5, 10);
  });

  it("returns null statistics for an all-gap grid instead of zeros", () => {
    const m = gridMetrics([[null, null]]);
    expect(m.count).toBe(0);
    expect(m.excluded).toBe(2);
    expect(m.min).toBeNull();
    expect(m.mean).toBeNull();
    expect(m.std).toBeNull();
  });

  it("returns null std for a single observation", () => {
    const m = gridMetrics([[5]]);
    expect(m.std).toBeNull();
    expect(m.mean).toBe(5);
  });
});

describe("buildSurfaceData", () => {
  it("orders tenors by maturity, dates ascending, and leaves missing cells null", () => {
    const grid = buildSurfaceData(points, "nominal");
    expect(grid).not.toBeNull();
    expect(grid?.xTickLabels).toEqual(["2Y", "10Y"]);
    expect(grid?.yTickLabels).toEqual(["2026-01-02", "2026-01-03"]);
    expect(grid?.z).toEqual([
      [4.0, 4.5],
      [4.1, null],
    ]);
    expect(grid?.zFormat?.suffix).toBe("%");
  });

  it("labels breakeven in percentage points", () => {
    expect(datasetUnit("breakeven")).toBe("pp");
    const grid = buildSurfaceData(points, "breakeven");
    expect(grid?.zFormat?.suffix).toBe(" pp");
  });

  it("returns null when there is nothing to draw", () => {
    expect(buildSurfaceData([], "nominal")).toBeNull();
  });
});

describe("longCsv", () => {
  it("writes one row per observed cell with units and no row for gaps", () => {
    const csv = longCsv(points, "nominal");
    expect(csv.header).toEqual(["date", "tenor", "tenor_years", "value", "units"]);
    expect(csv.rows).toHaveLength(3);
    expect(csv.rows.every((r) => r[4] === "%")).toBe(true);
    expect(csv.rows.some((r) => r[0] === "2026-01-03" && r[1] === "10Y")).toBe(false);
  });
});

describe("spreadTrack and tenorTrack", () => {
  it("keeps only dates where both legs exist", () => {
    expect(spreadTrack(points, "10Y", "2Y")).toEqual([{ date: "2026-01-02", value: 0.5 }]);
  });

  it("returns the observed points of one tenor in date order", () => {
    expect(tenorTrack(points, "2Y")).toEqual([
      { date: "2026-01-02", value: 4.0 },
      { date: "2026-01-03", value: 4.1 },
    ]);
  });
});

describe("pointValue", () => {
  it("prefers value and falls back to the legacy yield field", () => {
    expect(pointValue({ value: 1.5, yield: 9 })).toBe(1.5);
    expect(pointValue({ yield: 2 })).toBe(2);
    expect(pointValue({})).toBeNull();
  });
});

describe("look-back presets", () => {
  it("offers 1M through 5Y and keeps the 1Y default", () => {
    expect(LOOKBACK_IDS).toEqual([30, 90, 180, 365, 730, 1825]);
  });
});
