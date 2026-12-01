import { describe, expect, it } from "vitest";
import { crosshairRows, nearestXIndex, lineSeries, type SurfaceData } from "./surface-math";
import { valueScale } from "./ticks";

const GRID: SurfaceData = {
  x: [90, 100, 110],
  y: [30, 60],
  z: [
    [0.21, 0.2, null],
    [0.25, 0.23, 0.27],
  ],
  xLabel: "Strike",
  yLabel: "Expiry",
  zLabel: "Implied vol",
  yTickLabels: ["1M", "2M"],
};

describe("nearestXIndex", () => {
  const xs = valueScale({ min: 90, max: 110 }, [0, 200]);

  it("picks the shared x value nearest the pixel", () => {
    expect(nearestXIndex(GRID.x, xs, 95)).toBe(1);
    expect(nearestXIndex(GRID.x, xs, 0)).toBe(0);
    expect(nearestXIndex(GRID.x, xs, 999)).toBe(2);
  });

  it("skips non-finite x values and reports -1 when none is finite", () => {
    expect(nearestXIndex([Number.NaN, 100], xs, 0)).toBe(1);
    expect(nearestXIndex([Number.NaN], xs, 0)).toBe(-1);
    expect(nearestXIndex([], xs, 0)).toBe(-1);
  });
});

describe("crosshairRows", () => {
  const series = lineSeries(GRID, "row");

  it("lists one row per visible series at the x index, gaps as null", () => {
    const rows = crosshairRows(series, new Set(), 2);
    expect(rows).toEqual([
      { series: 0, label: "1M", value: null },
      { series: 1, label: "2M", value: 0.27 },
    ]);
  });

  it("leaves hidden series out of the crosshair", () => {
    const rows = crosshairRows(series, new Set(["row-0"]), 0);
    expect(rows).toEqual([{ series: 1, label: "2M", value: 0.25 }]);
  });

  it("reads a missing index as a gap, never as zero", () => {
    expect(crosshairRows(series, new Set(), 9).map((r) => r.value)).toEqual([null, null]);
  });
});
