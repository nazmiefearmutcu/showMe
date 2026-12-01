import { describe, expect, it } from "vitest";
import {
  axisLabelFormatter,
  bandLabelPlan,
  barGeometry,
  barRects,
  barSegments,
  boxesOverlap,
  estimateLabelWidth,
  firstFreeBox,
  fitLabel,
  formatBarValue,
  labelStep,
  lineDomain,
  lineRuns,
  markerPosition,
  resolveCategory,
  resolveMarkerPosition,
  segmentDomain,
  stackedLabelRoom,
  stepDecimals,
  valueLabelFits,
} from "./bars";
import { bandScale, valueScale } from "./ticks";

const STRIKES = ["95", "100", "105"];

describe("markerPosition", () => {
  it("interpolates a numeric value between numeric categories", () => {
    expect(markerPosition(STRIKES, 101.3)).toBeCloseTo(1.26, 10);
    expect(markerPosition(STRIKES, 100)).toBe(1);
    expect(markerPosition(STRIKES, 95)).toBe(0);
    expect(markerPosition(STRIKES, 105)).toBe(2);
  });

  it("works for descending numeric categories", () => {
    expect(markerPosition(["105", "100", "95"], 101.3)).toBeCloseTo(0.74, 10);
  });

  it("returns null outside the range, for non-numeric or unordered categories", () => {
    expect(markerPosition(STRIKES, 94)).toBeNull();
    expect(markerPosition(STRIKES, 106)).toBeNull();
    expect(markerPosition(["Q1", "Q2", "Q3"], 1)).toBeNull();
    expect(markerPosition(["1", "3", "2"], 2)).toBeNull();
    expect(markerPosition(["1"], 1)).toBeNull();
    expect(markerPosition(["1", "1"], 1)).toBeNull();
    expect(markerPosition(STRIKES, Number.NaN)).toBeNull();
    expect(markerPosition(["", "1", "2"], 1)).toBeNull();
  });
});

describe("resolveMarkerPosition / resolveCategory", () => {
  it("prefers an exact label, then a numeric value", () => {
    expect(resolveMarkerPosition(STRIKES, "100")).toBe(1);
    expect(resolveMarkerPosition(STRIKES, "101.3")).toBeCloseTo(1.26, 10);
    expect(resolveMarkerPosition(STRIKES, 101.3)).toBeCloseTo(1.26, 10);
    expect(resolveMarkerPosition(["Mon", "Tue"], "Wed")).toBeNull();
    expect(resolveMarkerPosition(STRIKES, "abc")).toBeNull();
  });

  it("resolves highlight by label or index and rejects out-of-range indices", () => {
    expect(resolveCategory(STRIKES, "105")).toBe(2);
    expect(resolveCategory(STRIKES, 1)).toBe(1);
    expect(resolveCategory(STRIKES, 3)).toBe(-1);
    expect(resolveCategory(STRIKES, -1)).toBe(-1);
    expect(resolveCategory(STRIKES, 1.5)).toBe(-1);
    expect(resolveCategory(STRIKES, "nope")).toBe(-1);
    expect(resolveCategory(STRIKES, undefined)).toBe(-1);
  });
});

describe("barSegments", () => {
  it("keeps grouped bars from zero and skips nulls and non-finite values", () => {
    const segs = barSegments(
      [
        [1, null, Number.NaN],
        [-2, 3, Number.POSITIVE_INFINITY],
      ],
      3,
      "grouped",
    );
    expect(segs).toEqual([
      { series: 0, category: 0, value: 1, v0: 0, v1: 1 },
      { series: 1, category: 0, value: -2, v0: 0, v1: -2 },
      { series: 1, category: 1, value: 3, v0: 0, v1: 3 },
    ]);
  });

  it("stacks positives up and negatives down, separately per category", () => {
    const segs = barSegments(
      [
        [2, -1],
        [3, -4],
        [1, null],
      ],
      2,
      "stacked",
    );
    expect(segs.map((s) => [s.series, s.category, s.v0, s.v1])).toEqual([
      [0, 0, 0, 2],
      [0, 1, 0, -1],
      [1, 0, 2, 5],
      [1, 1, -1, -5],
      [2, 0, 5, 6],
    ]);
  });

  it("lets the caller fix mirror sides, so hiding one row never flips the other", () => {
    const rows = [[4], [2]];
    expect(barSegments(rows, 1, "mirror", [-1, 1]).map((s) => s.v1)).toEqual([-4, 2]);
    // A caller that drops row 0 and keeps row 1 as the right-hand side draws it upward.
    expect(barSegments([[2]], 1, "mirror", [1]).map((s) => s.v1)).toEqual([2]);
    expect(barSegments(rows, 1, "mirror").map((s) => s.v1)).toEqual([-4, 2]);
  });

  it("uses only the first series for diverging and the first two for mirror", () => {
    const rows = [
      [4, -2],
      [1, 3],
      [9, 9],
    ];
    expect(barSegments(rows, 2, "diverging").map((s) => s.series)).toEqual([0, 0]);
    const mirror = barSegments(rows, 2, "mirror");
    expect(mirror.map((s) => [s.series, s.category, s.v1])).toEqual([
      [0, 0, -4],
      [0, 1, -2],
      [1, 0, 1],
      [1, 1, 3],
    ]);
  });

  it("returns no segments for an empty series list", () => {
    expect(barSegments([], 3, "grouped")).toEqual([]);
  });
});

describe("domains", () => {
  it("always includes the zero baseline", () => {
    expect(segmentDomain(barSegments([[5, 7]], 2, "grouped"))).toEqual({ min: 0, max: 7 });
    expect(segmentDomain(barSegments([[-5, -7]], 2, "grouped"))).toEqual({ min: -7, max: 0 });
    expect(segmentDomain([])).toEqual({ min: 0, max: 1 });
  });

  it("covers stacked totals in both directions", () => {
    const segs = barSegments(
      [
        [2, -1],
        [3, -4],
      ],
      2,
      "stacked",
    );
    expect(segmentDomain(segs)).toEqual({ min: -5, max: 5 });
  });

  it("finds finite line extents and reports null when there are none", () => {
    expect(lineDomain([[1, null, 4], [Number.NaN, -2]])).toEqual({ min: -2, max: 4 });
    expect(lineDomain([[null, null]])).toBeNull();
    expect(lineDomain([])).toBeNull();
  });
});

describe("barRects", () => {
  const band = bandScale(2, [0, 100], 0);
  const toPx = valueScale({ min: 0, max: 10 }, [100, 0]).toPx;

  it("splits grouped bars into sub-slots with a gap", () => {
    const segs = barSegments(
      [
        [10, 5],
        [10, null],
      ],
      2,
      "grouped",
    );
    const rects = barRects(segs, { mode: "grouped", seriesCount: 2, band, toPx });
    expect(rects).toHaveLength(3);
    // Two slots of 25px per band of 50px; gap = min(3, 25 * 0.15) = 3px, split 1.5px each side.
    // Segments: series 0 at categories 0 and 1, then series 1 at category 0.
    const [first, , second] = rects;
    expect(first.band0).toBeCloseTo(1.5, 6);
    expect(first.bandSize).toBeCloseTo(22, 6);
    expect(second.series).toBe(1);
    expect(second.band0).toBeCloseTo(26.5, 6);
    expect(second.band0).toBeGreaterThan(first.band0 + first.bandSize);
    expect(first.val0).toBeCloseTo(100, 6);
    expect(first.val1).toBeCloseTo(0, 6);
  });

  it("uses the full band for stacked, diverging and mirror bars", () => {
    const segs = barSegments([[4, -2]], 2, "mirror");
    const rects = barRects(segs, { mode: "mirror", seriesCount: 1, band, toPx });
    for (const r of rects) expect(r.bandSize).toBeCloseTo(band.bandwidth, 6);
    expect(rects[0].val1).toBeGreaterThan(rects[0].val0);
  });

  it("maps mirror series 0 below zero and series 1 above", () => {
    const segs = barSegments(
      [
        [4, 4],
        [2, 2],
      ],
      1,
      "mirror",
    );
    const rects = barRects(segs, { mode: "mirror", seriesCount: 2, band, toPx });
    const [left, right] = rects;
    expect(left.val1).toBeGreaterThan(left.val0);
    expect(right.val1).toBeLessThan(right.val0);
  });
});

describe("lineRuns", () => {
  it("splits a line at gaps and maps values to pixels", () => {
    const runs = lineRuns(
      [1, 2, null, 4],
      4,
      (i) => i * 10,
      (v) => v * 100,
    );
    expect(runs).toEqual([
      [
        { cat: 0, val: 100 },
        { cat: 10, val: 200 },
      ],
      [{ cat: 30, val: 400 }],
    ]);
  });

  it("returns no runs for an all-null series", () => {
    expect(
      lineRuns(
        [null, null],
        2,
        (i) => i,
        (v) => v,
      ),
    ).toEqual([]);
  });
});

describe("barGeometry", () => {
  it("reserves a secondary gutter only when a secondary scale exists", () => {
    const plain = barGeometry({
      size: { width: 400, height: 200 },
      orientation: "vertical",
      categories: STRIKES,
      domain: { min: 0, max: 10 },
    });
    const dual = barGeometry({
      size: { width: 400, height: 200 },
      orientation: "vertical",
      categories: STRIKES,
      domain: { min: 0, max: 10 },
      secondaryDomain: { min: 0, max: 1 },
    });
    expect(plain.secondary).toBeNull();
    expect(dual.secondary).not.toBeNull();
    expect(dual.rect.w).toBeLessThan(plain.rect.w);
    expect(plain.rect.x).toBe(56);
  });

  it("maps the value domain bottom-up in vertical orientation", () => {
    const g = barGeometry({
      size: { width: 300, height: 220 },
      orientation: "vertical",
      categories: STRIKES,
      domain: { min: 0, max: 10 },
    });
    expect(g.value.toPx(0)).toBeCloseTo(g.rect.y + g.rect.h, 6);
    expect(g.value.toPx(g.primaryDomain.max)).toBeCloseTo(g.rect.y, 6);
  });

  it("gives horizontal charts a label gutter sized to the longest label and capped", () => {
    const short = barGeometry({
      size: { width: 300, height: 200 },
      orientation: "horizontal",
      categories: ["1", "2"],
      domain: { min: 0, max: 1 },
    });
    const long = barGeometry({
      size: { width: 300, height: 200 },
      orientation: "horizontal",
      categories: ["x".repeat(60)],
      domain: { min: 0, max: 1 },
    });
    expect(short.rect.x).toBe(48);
    expect(long.rect.x).toBe(200);
    expect(long.secondary).toBeNull();
  });

  it("tolerates a zero-size host without NaN geometry", () => {
    const g = barGeometry({
      size: { width: 0, height: 0 },
      orientation: "vertical",
      categories: STRIKES,
      domain: { min: 0, max: 0 },
    });
    expect(Number.isFinite(g.rect.w)).toBe(true);
    expect(Number.isFinite(g.value.toPx(5))).toBe(true);
  });
});

describe("labels and formats", () => {
  it("formats values, honours multiplier, suffix and decimals, and shows gaps as a dash", () => {
    expect(formatBarValue(null)).toBe("—");
    expect(formatBarValue(Number.NaN)).toBe("—");
    expect(formatBarValue(1234567)).toBe("1.23M");
    expect(formatBarValue(0.0123, { multiplier: 100, decimals: 2, suffix: "%" })).toBe("1.23%");
    expect(formatBarValue(12.5, { decimals: 0 })).toBe("13");
    expect(formatBarValue(-3, { suffix: "x", decimals: 1 })).toBe("-3.0x");
  });

  it("uses one unit for the whole axis and keeps ticks distinct", () => {
    const fmt = axisLabelFormatter({ min: 0, max: 2_000_000 });
    expect(fmt(1_000_000)).toBe("1.0M");
    expect(fmt(0)).toBe("0.0"); // zero carries no unit
    const pct = axisLabelFormatter({ min: -0.02, max: 0.02 }, { multiplier: 100, suffix: "%" });
    expect(pct(0.01)).toBe("1%");
    expect(pct(-0.02)).toBe("-2%");
  });

  it("picks decimals from the tick step", () => {
    expect(stepDecimals(1)).toBe(0);
    expect(stepDecimals(0.5)).toBe(1);
    expect(stepDecimals(0.01)).toBe(2);
    expect(stepDecimals(0)).toBe(0);
    expect(stepDecimals(Number.NaN)).toBe(0);
  });

  it("keeps 2.5 and 0.25 steps distinct instead of rounding them away", () => {
    expect(stepDecimals(2.5)).toBe(1);
    expect(stepDecimals(25)).toBe(0);
    expect(stepDecimals(0.25)).toBe(2);
    const fmt = axisLabelFormatter({ min: 0, max: 12.5 });
    expect(fmt(2.5)).toBe("2.5");
    expect(fmt(7.5)).toBe("7.5");
    expect(axisLabelFormatter({ min: 0, max: 1 })(0.2)).toBe("0.2");
  });

  it("thins a band axis and never draws the active label on top of a neighbour", () => {
    // 20px step, 30px labels: every 2nd label fits, and the active one is always drawn.
    expect(bandLabelPlan([30, 30, 30], 20, -1)).toEqual([true, false, true]);
    expect(bandLabelPlan([30, 30, 30], 20, 1)).toEqual([false, true, false]);
    // Wide steps keep everything; a plan never leaves a label out that does not need it.
    expect(bandLabelPlan([10, 10], 100, 0)).toEqual([true, true]);
    expect(bandLabelPlan([], 20, 0)).toEqual([]);
    // Horizontal labels: 12px line height on a 40px step draws every label.
    expect(bandLabelPlan([12, 12, 12, 12], 40, 2, 2)).toEqual([true, true, true, true]);
  });

  it("gives a stacked segment a value label only when it leaves room for one", () => {
    expect(stackedLabelRoom("vertical", 12, 30)).toBe(true);
    expect(stackedLabelRoom("vertical", 11, 30)).toBe(false);
    expect(stackedLabelRoom("horizontal", 32, 30)).toBe(true);
    expect(stackedLabelRoom("horizontal", 31, 30)).toBe(false);
  });

  it("places boxes without overlap and reports a clash only when both overlap with padding", () => {
    const a = { x: 0, y: 0, w: 10, h: 10 };
    expect(boxesOverlap(a, { x: 10, y: 0, w: 5, h: 5 })).toBe(false);
    expect(boxesOverlap(a, { x: 9, y: 0, w: 5, h: 5 })).toBe(true);
    expect(boxesOverlap(a, { x: 11, y: 0, w: 5, h: 5 }, 2)).toBe(true);
    const placed = [a];
    expect(firstFreeBox([{ x: 1, y: 1, w: 4, h: 4 }, { x: 0, y: 20, w: 4, h: 4 }], placed)).toEqual({
      x: 0,
      y: 20,
      w: 4,
      h: 4,
    });
    expect(firstFreeBox([{ x: 1, y: 1, w: 4, h: 4 }], placed)).toBeNull();
  });

  it("thins labels so neighbours never collide", () => {
    expect(labelStep(40, 20)).toBe(3);
    expect(labelStep(10, 100)).toBe(1);
    expect(labelStep(10, 0)).toBeGreaterThanOrEqual(1);
    expect(estimateLabelWidth(["ab", "abcd"])).toBeCloseTo(4 * 6.5, 6);
  });

  it("truncates long labels with an ellipsis", () => {
    expect(fitLabel("short", 100)).toBe("short");
    expect(fitLabel("abcdefghij", 39, 6.5)).toBe("abcde…");
    expect(fitLabel("abcdefghij", 6, 6.5)).toBe("");
  });

  it("shows value labels only when the bar is wide enough (vertical) or tall enough (horizontal)", () => {
    expect(valueLabelFits("vertical", 30, 40)).toBe(true);
    expect(valueLabelFits("vertical", 30, 20)).toBe(false);
    expect(valueLabelFits("horizontal", 30, 12)).toBe(true);
    expect(valueLabelFits("horizontal", 30, 6)).toBe(false);
  });
});
