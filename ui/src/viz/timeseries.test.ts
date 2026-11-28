import { describe, expect, it } from "vitest";
import {
  cleanPoints,
  clampRange,
  dataBounds,
  effectiveKind,
  formatSeriesValue,
  lastFinite,
  medianSpacing,
  mergedTimes,
  monthsBefore,
  nearestIndex,
  normalizeSeries,
  panRange,
  pointNear,
  presetRange,
  visibleDomain,
  zoomRange,
} from "./timeseries";

const DAY = 86_400_000;

describe("cleanPoints and normalizeSeries", () => {
  it("drops unusable times, turns non-finite values into gaps and sorts by time", () => {
    const out = cleanPoints([
      { t: Number.NaN, v: 1 },
      { t: 5, v: Number.NaN },
      { t: 2, v: 3 },
      { t: 9, v: Number.POSITIVE_INFINITY },
    ]);
    expect(out).toEqual([
      { t: 2, v: 3 },
      { t: 5, v: null },
      { t: 9, v: null },
    ]);
  });

  it("rebases to percent change and to 100 from the first finite value, keeping gaps", () => {
    const pts = [
      { t: 1, v: null },
      { t: 2, v: 100 },
      { t: 3, v: 150 },
    ];
    expect(normalizeSeries(pts, "percent")).toEqual([
      { t: 1, v: null },
      { t: 2, v: 0 },
      { t: 3, v: 50 },
    ]);
    expect(normalizeSeries(pts, "index100").map((p) => p.v)).toEqual([null, 100, 150]);
  });

  it("measures change against the base magnitude so a negative base still rises with its value", () => {
    const pts = [
      { t: 1, v: -100 },
      { t: 2, v: -50 },
      { t: 3, v: -200 },
    ];
    expect(normalizeSeries(pts, "percent").map((p) => p.v)).toEqual([0, 50, -100]);
    expect(normalizeSeries(pts, "index100").map((p) => p.v)).toEqual([100, 50, 200]);
  });

  it("yields gaps, never zeros, when the base is zero or missing", () => {
    const zeroBase = normalizeSeries(
      [
        { t: 1, v: 0 },
        { t: 2, v: 5 },
      ],
      "percent",
    );
    expect(zeroBase.map((p) => p.v)).toEqual([null, null]);
    expect(normalizeSeries([{ t: 1, v: null }], "index100")).toEqual([{ t: 1, v: null }]);
  });
});

describe("bounds, ranges and navigation", () => {
  it("finds the time extent of finite values and pads a single observation", () => {
    expect(dataBounds([[{ t: 1, v: null }]])).toBeNull();
    expect(dataBounds([[{ t: 10, v: 1 }], [{ t: 30, v: 2 }]])).toEqual({ t0: 10, t1: 30 });
    const one = dataBounds([[{ t: 1000, v: 1 }]]);
    expect(one).not.toBeNull();
    expect(one ? one.t1 - one.t0 : 0).toBe(DAY);
  });

  it("keeps a range inside the data bounds with a minimum span", () => {
    const bounds = { t0: 0, t1: 1000 };
    expect(clampRange({ t0: -100, t1: 50 }, bounds)).toEqual({ t0: 0, t1: 150 });
    expect(clampRange({ t0: 900, t1: 1500 }, bounds)).toEqual({ t0: 400, t1: 1000 });
    expect(clampRange({ t0: 400, t1: 401 }, bounds, 50)).toEqual({ t0: 400, t1: 450 });
    expect(clampRange({ t0: -5, t1: 5000 }, bounds)).toEqual({ t0: 0, t1: 1000 });
  });

  it("zooms about the anchor so its relative position is kept", () => {
    const bounds = { t0: 0, t1: 1000 };
    expect(zoomRange({ t0: 0, t1: 1000 }, 500, 0.5, bounds)).toEqual({ t0: 250, t1: 750 });
    // Zooming out past the data is clamped to the full bounds.
    expect(zoomRange({ t0: 0, t1: 1000 }, 0, 2, bounds)).toEqual({ t0: 0, t1: 1000 });
    // Anchor at the right edge keeps it at the right edge.
    expect(zoomRange({ t0: 200, t1: 800 }, 800, 0.5, bounds)).toEqual({ t0: 500, t1: 800 });
    // Respects the minimum span when zooming in hard.
    const tight = zoomRange({ t0: 0, t1: 1000 }, 500, 0.0001, bounds, 100);
    expect(tight.t1 - tight.t0).toBeCloseTo(100, 6);
    // Invalid factor leaves the range clamped, not NaN.
    expect(zoomRange({ t0: 100, t1: 200 }, 150, Number.NaN, bounds)).toEqual({ t0: 100, t1: 200 });
  });

  it("pans and clamps at the data edges", () => {
    const bounds = { t0: 0, t1: 1000 };
    expect(panRange({ t0: 100, t1: 200 }, 50, bounds)).toEqual({ t0: 150, t1: 250 });
    expect(panRange({ t0: 100, t1: 200 }, -500, bounds)).toEqual({ t0: 0, t1: 100 });
    expect(panRange({ t0: 800, t1: 900 }, 500, bounds)).toEqual({ t0: 900, t1: 1000 });
  });

  it("builds calendar presets measured back from the end of the data", () => {
    const bounds = { t0: Date.UTC(2024, 0, 1), t1: Date.UTC(2026, 5, 10) };
    expect(presetRange("ALL", bounds)).toEqual(bounds);
    expect(presetRange("YTD", bounds)).toEqual({ t0: Date.UTC(2026, 0, 1), t1: bounds.t1 });
    const oneMonth = presetRange("1M", bounds);
    expect(oneMonth.t0).toBe(Date.UTC(2026, 4, 10));
    // Five years back is before the data starts, so the preset clamps to the data.
    expect(presetRange("5Y", bounds).t0).toBe(bounds.t0);
  });

  it("clamps the day of month when a preset steps back into a shorter month", () => {
    const bounds = { t0: Date.UTC(2025, 0, 1), t1: Date.UTC(2026, 2, 31, 12) };
    // 31 March less one month is 28 February 2026 (not 3 March), keeping the time of day.
    expect(presetRange("1M", bounds).t0).toBe(Date.UTC(2026, 1, 28, 12));
    // 31 May less three months is 28 February 2026.
    const may = { t0: Date.UTC(2025, 0, 1), t1: Date.UTC(2026, 4, 31) };
    expect(presetRange("3M", may).t0).toBe(Date.UTC(2026, 1, 28));
    expect(monthsBefore(Date.UTC(2024, 2, 31), 1)).toBe(Date.UTC(2024, 1, 29));
    expect(monthsBefore(Date.UTC(2026, 0, 15), 13)).toBe(Date.UTC(2024, 11, 15));
  });
});

describe("spacing, lookup and merged time", () => {
  it("takes the median gap between distinct times", () => {
    expect(medianSpacing([0, 10, 20, 40])).toBe(10);
    expect(medianSpacing([0, 10, 30])).toBe(15);
    expect(medianSpacing([5])).toBe(0);
    expect(medianSpacing([])).toBe(0);
  });

  it("merges every point time into one sorted, unique list", () => {
    const merged = mergedTimes([
      [
        { t: 3, v: 1 },
        { t: 1, v: null },
      ],
      [
        { t: 3, v: 2 },
        { t: 2, v: 2 },
      ],
    ]);
    expect(merged).toEqual([1, 2, 3]);
  });

  it("finds the nearest point by binary search and respects the tolerance", () => {
    const pts = [{ t: 0 }, { t: 10 }, { t: 20 }];
    expect(nearestIndex(pts, 14)).toBe(1);
    expect(nearestIndex(pts, 16)).toBe(2);
    expect(nearestIndex(pts, -50)).toBe(0);
    expect(nearestIndex(pts, 999)).toBe(2);
    expect(nearestIndex([], 5)).toBe(-1);

    const series = [
      { t: 0, v: 1 },
      { t: 10, v: null },
    ];
    expect(pointNear(series, 9, 2)).toEqual({ t: 10, v: null });
    expect(pointNear(series, 5, 2)).toBeNull();
  });
});

describe("visible domain", () => {
  it("only uses values inside the visible window", () => {
    const pts = [
      { t: 0, v: 10 },
      { t: 5, v: 20 },
      { t: 100, v: 1000 },
    ];
    const pd = visibleDomain([pts], { t0: 0, t1: 10 });
    expect(pd).not.toBeNull();
    expect(pd?.log).toBe(false);
    expect(pd ? pd.domain.min <= 10 : false).toBe(true);
    expect(pd ? pd.domain.max >= 20 && pd.domain.max < 100 : false).toBe(true);
  });

  it("uses a log domain only when every visible value is positive", () => {
    const pos = visibleDomain([[{ t: 0, v: 1 }, { t: 1, v: 100 }]], { t0: 0, t1: 1 }, { log: true });
    expect(pos?.log).toBe(true);
    expect(pos ? pos.domain.min < 1 && pos.domain.max > 100 : false).toBe(true);
    const mixed = visibleDomain([[{ t: 0, v: -1 }, { t: 1, v: 100 }]], { t0: 0, t1: 1 }, { log: true });
    expect(mixed?.log).toBe(false);
  });

  it("keeps the zero baseline for bars and returns null with nothing to draw", () => {
    const bars = visibleDomain([[{ t: 0, v: 5 }, { t: 1, v: 8 }]], { t0: 0, t1: 1 }, { includeZero: true });
    expect(bars?.domain.min).toBe(0);
    expect(visibleDomain([[{ t: 0, v: null }]], { t0: 0, t1: 1 })).toBeNull();
    expect(visibleDomain([[{ t: 50, v: 1 }]], { t0: 0, t1: 10 })).toBeNull();
  });

  it("pads a flat series so it still has a domain", () => {
    const flat = visibleDomain([[{ t: 0, v: 7 }, { t: 1, v: 7 }]], { t0: 0, t1: 1 });
    expect(flat).not.toBeNull();
    expect(flat ? flat.domain.max > flat.domain.min : false).toBe(true);
  });
});

describe("values and kinds", () => {
  it("reads the last finite value for the legend", () => {
    expect(
      lastFinite([
        { t: 1, v: 3 },
        { t: 2, v: null },
      ]),
    ).toBe(3);
    expect(lastFinite([])).toBeNull();
  });

  it("lets a chart-wide switch override each series kind", () => {
    expect(effectiveKind({ kind: "area" }, "bar")).toBe("bar");
    expect(effectiveKind({ kind: "step" }, null)).toBe("step");
    expect(effectiveKind({}, null)).toBe("line");
  });

  it("formats values for tooltips and legends without inventing numbers", () => {
    expect(formatSeriesValue(null, "none")).toBe("—");
    expect(formatSeriesValue(Number.NaN, "percent")).toBe("—");
    expect(formatSeriesValue(12.345, "percent")).toBe("+12.35%");
    expect(formatSeriesValue(-1.5, "percent")).toBe("-1.50%");
    expect(formatSeriesValue(100, "index100")).toBe("100.00");
    expect(formatSeriesValue(1.25, "none", { multiplier: 2, decimals: 1, suffix: "x" })).toBe("2.5x");
    expect(formatSeriesValue(1_234_567, "none")).toBe("1.23M");
  });
});
