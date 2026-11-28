import { describe, expect, it } from "vitest";
import {
  correlationMatrix,
  estimateTextWidth,
  finiteOrNull,
  formatHeatValue,
  heatCellAt,
  heatColor,
  heatDomain,
  heatGeometry,
  labelStride,
  monthlyReturnsMatrix,
  normalizeGrid,
  pearson,
  showCellLabels,
  type TimedValue,
} from "./heatmap-math";

const theme = { positive: "#00ff00", negative: "#ff0000" };

/** Epoch ms at 12:00 UTC on the given day of a month (month 1-based). */
function day(y: number, m: number, d: number): number {
  return Date.UTC(y, m - 1, d, 12);
}

describe("monthlyReturnsMatrix", () => {
  it("compounds month-end equity levels into monthly returns and a year column", () => {
    const points: TimedValue[] = [
      { t: day(2024, 1, 31), v: 100 },
      { t: day(2024, 2, 29), v: 110 },
      { t: day(2024, 3, 29), v: 99 },
    ];
    const m = monthlyReturnsMatrix(points, "equity");
    expect(m.rows).toEqual(["2024"]);
    expect(m.cols).toEqual([
      "Jan",
      "Feb",
      "Mar",
      "Apr",
      "May",
      "Jun",
      "Jul",
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
      "Year",
    ]);
    const row = m.values[0];
    expect(row[0]).toBeNull(); // January has no predecessor
    expect(row[1]).toBeCloseTo(0.1, 10);
    expect(row[2]).toBeCloseTo(-0.1, 10);
    expect(row[3]).toBeNull();
    expect(row[12]).toBeCloseTo(1.1 * 0.9 - 1, 10);
  });

  it("uses the last level of each month as the month end", () => {
    const points: TimedValue[] = [
      { t: day(2024, 1, 2), v: 100 },
      { t: day(2024, 1, 30), v: 105 },
      { t: day(2024, 2, 1), v: 999 },
      { t: day(2024, 2, 28), v: 110.25 },
    ];
    const m = monthlyReturnsMatrix(points, "equity");
    expect(m.values[0][1]).toBeCloseTo(110.25 / 105 - 1, 10);
  });

  it("makes a month a gap when the month before it has no data", () => {
    const points: TimedValue[] = [
      { t: day(2024, 1, 31), v: 100 },
      { t: day(2024, 3, 29), v: 120 },
    ];
    const row = monthlyReturnsMatrix(points, "equity").values[0];
    expect(row[1]).toBeNull(); // February missing
    expect(row[2]).toBeNull(); // March cannot be attributed to one month
  });

  it("compounds periodic returns inside each month", () => {
    const points: TimedValue[] = [
      { t: day(2024, 1, 2), v: 0.1 },
      { t: day(2024, 1, 3), v: 0.1 },
      { t: day(2024, 2, 1), v: -0.5 },
    ];
    const row = monthlyReturnsMatrix(points, "returns").values[0];
    expect(row[0]).toBeCloseTo(0.21, 10);
    expect(row[1]).toBeCloseTo(-0.5, 10);
    expect(row[12]).toBeCloseTo(1.21 * 0.5 - 1, 10);
  });

  it("drops returns at or below -100% instead of compounding them", () => {
    const points: TimedValue[] = [
      { t: day(2024, 1, 2), v: -1 },
      { t: day(2024, 2, 2), v: 0.02 },
    ];
    const row = monthlyReturnsMatrix(points, "returns").values[0];
    expect(row[0]).toBeNull();
    expect(row[1]).toBeCloseTo(0.02, 10);
  });

  it("makes the whole month a gap when one of its returns is at or below -100%", () => {
    const points: TimedValue[] = [
      { t: day(2024, 1, 2), v: 0.1 },
      { t: day(2024, 1, 3), v: -1 },
      { t: day(2024, 1, 4), v: 0.05 },
      { t: day(2024, 2, 2), v: 0.02 },
    ];
    const row = monthlyReturnsMatrix(points, "returns").values[0];
    expect(row[0]).toBeNull(); // a partial January would understate a wipe-out
    expect(row[1]).toBeCloseTo(0.02, 10);
  });

  it("treats a negative equity level as a gap, not a ratio", () => {
    const points: TimedValue[] = [
      { t: day(2024, 1, 31), v: 10 },
      { t: day(2024, 2, 29), v: 5 },
      { t: day(2024, 3, 29), v: -3 },
      { t: day(2024, 4, 30), v: 3 },
    ];
    const row = monthlyReturnsMatrix(points, "equity").values[0];
    expect(row[1]).toBeCloseTo(-0.5, 10);
    expect(row[2]).toBeNull(); // -3 is not a valid equity level
    expect(row[3]).toBeNull(); // and April cannot be measured against it
  });

  it("reads a level that falls to exactly zero as a full loss", () => {
    const points: TimedValue[] = [
      { t: day(2024, 1, 31), v: 10 },
      { t: day(2024, 2, 29), v: 0 },
    ];
    expect(monthlyReturnsMatrix(points, "equity").values[0][1]).toBeCloseTo(-1, 10);
  });

  it("emits one row per calendar year, ascending, including empty years", () => {
    const points: TimedValue[] = [
      { t: day(2023, 6, 1), v: 0.01 },
      { t: day(2025, 2, 1), v: -0.01 },
    ];
    const m = monthlyReturnsMatrix(points, "returns");
    expect(m.rows).toEqual(["2023", "2024", "2025"]);
    expect(m.values[1].every((v) => v === null)).toBe(true);
    expect(m.values[0][5]).toBeCloseTo(0.01, 10);
  });

  it("returns an empty matrix when nothing is finite", () => {
    const m = monthlyReturnsMatrix(
      [
        { t: Number.NaN, v: 1 },
        { t: day(2024, 1, 1), v: null },
      ],
      "equity",
    );
    expect(m.rows).toEqual([]);
    expect(m.values).toEqual([]);
  });
});

describe("pearson and correlationMatrix", () => {
  it("is 1 for identical return paths and -1 for mirrored ones", () => {
    const a = [100, 110, 99, 108.9];
    const b = [50, 55, 49.5, 54.45];
    const c = [200, 180, 198, 178.2];
    const series = [
      { id: "A", points: a.map((v, i) => ({ t: day(2024, 1, i + 1), v })) },
      { id: "B", points: b.map((v, i) => ({ t: day(2024, 1, i + 1), v })) },
      { id: "C", points: c.map((v, i) => ({ t: day(2024, 1, i + 1), v })) },
    ];
    const m = correlationMatrix(series, "prices");
    expect(m.labels).toEqual(["A", "B", "C"]);
    expect(m.values[0][1]).toBeCloseTo(1, 10);
    expect(m.values[0][2]).toBeCloseTo(-1, 10);
    expect(m.values[1][2]).toBeCloseTo(-1, 10);
  });

  it("is symmetric with a unit diagonal", () => {
    const s = [
      { id: "X", points: [1, 2, 1.5, 2.5, 2].map((v, i) => ({ t: i, v })) },
      { id: "Y", points: [3, 1, 4, 1, 5].map((v, i) => ({ t: i, v })) },
    ];
    const m = correlationMatrix(s, "returns");
    expect(m.values[0][0]).toBe(1);
    expect(m.values[1][1]).toBe(1);
    expect(m.values[0][1]).toBe(m.values[1][0]);
  });

  it("is null when fewer than three timestamps overlap", () => {
    const s = [
      {
        id: "P",
        points: [
          { t: 1, v: 0.1 },
          { t: 2, v: -0.2 },
        ],
      },
      {
        id: "Q",
        points: [
          { t: 1, v: 0.3 },
          { t: 2, v: 0.4 },
        ],
      },
    ];
    expect(correlationMatrix(s, "returns").values[0][1]).toBeNull();
  });

  it("only aligns timestamps both series share (pairwise complete)", () => {
    const x = [0.1, -0.2, 0.3, -0.1, 0.05];
    const y = [0.2, -0.4, 0.6, -0.2, 0.1];
    const s = [
      { id: "X", points: x.map((v, i) => ({ t: i, v })) },
      {
        id: "Y",
        points: [...y.map((v, i) => ({ t: i, v }))].filter((_, i) => i !== 1).concat([{ t: 99, v: 5 }]),
      },
    ];
    const r = correlationMatrix(s, "returns").values[0][1];
    expect(r).toBeCloseTo(1, 10); // y is exactly 2x on the shared timestamps 0, 2, 3, 4
  });

  it("never stretches a price return across a missing price", () => {
    // A is missing at t=1, so only t=3 and t=4 have a return; B has all of t=1..4.
    // Only two timestamps overlap, below the minimum, so the pair must be null.
    const a = [
      { t: 0, v: 100 },
      { t: 1, v: null },
      { t: 2, v: 110 },
      { t: 3, v: 121 },
      { t: 4, v: 108.9 },
    ];
    const b = [
      { t: 0, v: 10 },
      { t: 1, v: 11 },
      { t: 2, v: 12 },
      { t: 3, v: 13 },
      { t: 4, v: 14 },
    ];
    expect(
      correlationMatrix(
        [
          { id: "A", points: a },
          { id: "B", points: b },
        ],
        "prices",
      ).values[0][1],
    ).toBeNull();
  });

  it("is null for a constant series, which has no variance", () => {
    expect(pearson([0.1, 0.1, 0.1], [0.2, -0.1, 0.3])).toBeNull();
  });

  it("turns price series into returns between consecutive observations", () => {
    const s = [
      { id: "A", points: [100, 101, 99, 103].map((v, i) => ({ t: i, v })) },
      { id: "B", points: [10, 10.1, 9.9, 10.3].map((v, i) => ({ t: i, v })) },
    ];
    expect(correlationMatrix(s, "prices").values[0][1]).toBeCloseTo(1, 6);
  });

  it("returns null for pearson below the overlap minimum", () => {
    expect(pearson([1, 2], [2, 4])).toBeNull();
  });
});

describe("heatDomain", () => {
  it("is symmetric around zero for diverging scales", () => {
    expect(heatDomain([-0.02, 0.05, null, Number.NaN], "diverging")).toEqual({ min: -0.05, max: 0.05 });
  });

  it("honours an explicit finite domain", () => {
    expect(heatDomain([0.1], "sequential", { min: 0, max: 1 })).toEqual({ min: 0, max: 1 });
  });

  it("spans the data for sequential scales and pads a flat series", () => {
    expect(heatDomain([2, 6], "sequential")).toEqual({ min: 2, max: 6 });
    const flat = heatDomain([4, 4], "sequential");
    expect(flat?.min).toBeLessThan(4);
    expect(flat?.max).toBeGreaterThan(4);
  });

  it("is null when there is no finite value", () => {
    expect(heatDomain([null, Number.NaN], "diverging")).toBeNull();
  });
});

describe("heatColor", () => {
  it("maps the negative and positive extremes to the theme colours", () => {
    const dom = { min: -1, max: 1 };
    expect(heatColor(-1, "diverging", dom, theme)).toBe("rgba(255, 0, 0, 0.85)");
    expect(heatColor(1, "diverging", dom, theme)).toBe("rgba(0, 255, 0, 0.85)");
  });

  it("keeps zero neutral and signed in an asymmetric domain", () => {
    const dom = { min: -2, max: 0.5 };
    expect(heatColor(-2, "diverging", dom, theme)).toBe("rgba(255, 0, 0, 0.85)");
    expect(heatColor(0.5, "diverging", dom, theme)).toBe("rgba(0, 255, 0, 0.85)");
    expect(heatColor(0, "diverging", dom, theme)).toBe("rgba(0, 255, 0, 0.08)");
  });

  it("returns transparent for gaps", () => {
    expect(heatColor(null, "sequential", { min: 0, max: 1 }, theme)).toBe("transparent");
    expect(heatColor(Number.POSITIVE_INFINITY, "diverging", { min: -1, max: 1 }, theme)).toBe("transparent");
  });

  it("uses a sequential ramp for magnitudes", () => {
    const low = heatColor(0, "sequential", { min: 0, max: 10 }, theme);
    const high = heatColor(10, "sequential", { min: 0, max: 10 }, theme);
    expect(low).toMatch(/^rgba\(/);
    expect(high).toMatch(/^rgba\(/);
    expect(low).not.toBe(high);
  });
});

describe("formatHeatValue", () => {
  it("prints gaps as an em dash and never as zero", () => {
    expect(formatHeatValue(null)).toBe("—");
    expect(formatHeatValue(Number.NaN)).toBe("—");
    expect(formatHeatValue(undefined)).toBe("—");
  });

  it("applies multiplier, decimals and suffix", () => {
    expect(formatHeatValue(0.0123, { multiplier: 100, suffix: "%" })).toBe("1.23%");
    expect(formatHeatValue(0.5, { decimals: 0 })).toBe("1");
    expect(formatHeatValue(-0.25, { decimals: 1, suffix: "x" })).toBe("-0.3x");
  });

  it("signs positive values on request and avoids a negative zero", () => {
    expect(formatHeatValue(0.01, { multiplier: 100, suffix: "%", signed: true })).toBe("+1.00%");
    expect(formatHeatValue(-0.0001, { decimals: 2 })).toBe("0.00");
  });
});

describe("normalizeGrid and small helpers", () => {
  it("builds a rectangular finite grid and turns missing cells into gaps", () => {
    const g = normalizeGrid(["a", "b"], ["x", "y"], [[1, Number.NaN], [undefined]]);
    expect(g).toEqual([
      [1, null],
      [null, null],
    ]);
  });

  it("finiteOrNull keeps finite numbers only", () => {
    expect(finiteOrNull(2)).toBe(2);
    expect(finiteOrNull(Number.POSITIVE_INFINITY)).toBeNull();
    expect(finiteOrNull("3")).toBeNull();
  });

  it("labelStride thins labels to a minimum spacing", () => {
    expect(labelStride(10, 25)).toBe(3);
    expect(labelStride(30, 10)).toBe(1);
    expect(labelStride(0, 10)).toBe(1);
  });

  it("estimateTextWidth scales with length and font size", () => {
    expect(estimateTextWidth("abcd", 10)).toBeCloseTo(24.8, 5);
    expect(estimateTextWidth("abcd", 20)).toBeGreaterThan(estimateTextWidth("abcd", 10));
  });

  it("showCellLabels honours always, never and auto fit", () => {
    expect(showCellLabels("always", 1, 1, 100)).toBe(true);
    expect(showCellLabels("never", 500, 500, 1)).toBe(false);
    expect(showCellLabels("auto", 60, 20, 30)).toBe(true);
    expect(showCellLabels("auto", 20, 20, 30)).toBe(false);
    expect(showCellLabels("auto", 60, 10, 30)).toBe(false);
  });
});

describe("heatGeometry and heatCellAt", () => {
  it("lays out cells, inserts separators before emphasised columns and hit-tests them", () => {
    const geo = heatGeometry({ width: 400, height: 200 }, 3, 4, {
      rowLabelWidth: 20,
      colLabelHeight: 18,
      gapBefore: [false, false, false, true],
    });
    expect(geo.colX[3] - geo.colX[2]).toBe(geo.cellW + 8);
    expect(geo.bottom).toBe(geo.top + 3 * geo.cellH);

    const center = (r: number, c: number) => ({
      x: geo.colX[c] + geo.cellW / 2,
      y: geo.top + r * geo.cellH + geo.cellH / 2,
    });
    const p = center(1, 3);
    expect(heatCellAt(geo, p.x, p.y)).toEqual({ r: 1, c: 3 });
    const q = center(2, 0);
    expect(heatCellAt(geo, q.x, q.y)).toEqual({ r: 2, c: 0 });
  });

  it("returns null in gutters, separators and outside the grid", () => {
    const geo = heatGeometry({ width: 400, height: 200 }, 2, 2, {
      rowLabelWidth: 10,
      gapBefore: [false, true],
    });
    expect(heatCellAt(geo, 0, 0)).toBeNull();
    expect(heatCellAt(geo, geo.colX[0] + geo.cellW + 3, geo.top + 2)).toBeNull(); // separator
    expect(heatCellAt(geo, 399, 199)).toBeNull();
  });

  it("never produces zero-sized cells for a tiny canvas", () => {
    const geo = heatGeometry({ width: 2, height: 2 }, 5, 5);
    expect(geo.cellW).toBeGreaterThanOrEqual(1);
    expect(geo.cellH).toBeGreaterThanOrEqual(1);
  });
});
