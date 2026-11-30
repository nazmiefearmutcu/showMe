import { describe, expect, it } from "vitest";
import {
  buildChartSeries,
  chooseNormalize,
  computeStats,
  dateMs,
  exportTable,
  lastRecession,
  recessionBands,
  toPoints,
  DAY_MS,
} from "./ECST-model";

const monthly = (values: (number | null)[], start = "2020-01-01") => {
  const out: { date: string; value: number | null }[] = [];
  const d = new Date(`${start}T00:00:00Z`);
  for (const v of values) {
    out.push({ date: d.toISOString().slice(0, 10), value: v });
    d.setUTCMonth(d.getUTCMonth() + 1);
  }
  return out;
};

describe("computeStats", () => {
  it("returns empty stats when there are no usable observations", () => {
    const s = computeStats([{ date: "2026-01-01", value: null }]);
    expect(s.latest).toBeNull();
    expect(s.change).toBeNull();
    expect(s.yoy).toBeNull();
    expect(s.min5y).toBeNull();
    expect(s.n5y).toBe(0);
  });

  it("reports latest, change and percent change against the previous observation", () => {
    const s = computeStats(monthly([100, 110]));
    expect(s.latest).toEqual({ date: "2020-02-01", value: 110 });
    expect(s.prev).toEqual({ date: "2020-01-01", value: 100 });
    expect(s.change).toBe(10);
    expect(s.changePct).toBeCloseTo(10, 6);
  });

  it("measures year over year against the observation a calendar year earlier", () => {
    const values = Array.from({ length: 24 }, (_, i) => 100 + i);
    const s = computeStats(monthly(values));
    // latest is index 23 (2021-12-01); a year earlier is index 11 (2020-12-01) = 111.
    expect(s.yoyBase).toBe("2020-12-01");
    expect(s.yoy).toBeCloseTo((123 / 111 - 1) * 100, 6);
  });

  it("drops year over year when no prior-year observation is within tolerance", () => {
    const s = computeStats(monthly([100, 101]));
    expect(s.yoy).toBeNull();
    expect(s.yoyBase).toBeNull();
  });

  it("does not take a year over year of a series that is already y/y", () => {
    const values = Array.from({ length: 24 }, (_, i) => 100 + i);
    const s = computeStats(monthly(values), { yoyMeaningful: false });
    expect(s.yoy).toBeNull();
  });

  it("computes five-year min, max and the latest value's percentile", () => {
    const values = [1, 2, 3, 4, 5];
    const s = computeStats(monthly(values));
    expect(s.min5y).toBe(1);
    expect(s.max5y).toBe(5);
    expect(s.n5y).toBe(5);
    // latest 5 is the maximum: every observation is at or below it.
    expect(s.pct5y).toBe(100);
  });

  it("leaves the five-year percentile empty for a single observation in the window", () => {
    const s = computeStats(monthly([7]));
    expect(s.n5y).toBe(1);
    expect(s.pct5y).toBeNull();
  });

  it("skips gap observations rather than reading them as zero", () => {
    const s = computeStats(monthly([10, null, 12]));
    expect(s.prev).toEqual({ date: "2020-01-01", value: 10 });
    expect(s.change).toBe(2);
    expect(s.min5y).toBe(10);
  });
});

describe("buildChartSeries", () => {
  const rows = monthly([1, 2, 3]);

  it("puts the main series and same-unit overlays on the left axis", () => {
    const out = buildChartSeries({
      main: { id: "CPIAUCSL", label: "CPI", unit: "index", rows },
      overlays: [{ id: "GDPC1", label: "GDP", unit: "index", rows: monthly([5, 6, 7]) }],
    });
    expect(out.map((s) => [s.id, s.axis])).toEqual([
      ["CPIAUCSL", "left"],
      ["GDPC1", "left"],
    ]);
  });

  it("moves a series in another unit to the right axis", () => {
    const out = buildChartSeries({
      main: { id: "GDPC1", label: "GDP", unit: "billions", rows },
      overlays: [{ id: "UNRATE", label: "UNRATE", unit: "%", rows: monthly([5, 6, 7]) }],
    });
    expect(out.find((s) => s.id === "UNRATE")?.axis).toBe("right");
  });

  it("reads the compare series from each row's compare_value, dashed, with gaps kept", () => {
    const out = buildChartSeries({
      main: { id: "DGS10", label: "10Y", unit: "%", rows },
      compareWith: {
        id: "DGS2",
        label: "2Y",
        unit: "%",
        rows: [
          { date: "2020-01-01", compare_value: 0.5 },
          { date: "2020-02-01", compare_value: null },
          { date: "2020-03-01" },
        ],
      },
      overlays: [],
    });
    const compare = out.find((s) => s.id === "DGS2");
    expect(compare?.dashed).toBe(true);
    expect(compare?.points.map((p) => p.v)).toEqual([0.5, null, null]);
  });

  it("keeps the main series first so it leads the legend", () => {
    const out = buildChartSeries({
      main: { id: "A", label: "A", unit: "x", rows },
      compareWith: { id: "B", label: "B", unit: "x", rows: [] },
      overlays: [{ id: "C", label: "C", unit: "x", rows: [] }],
    });
    expect(out.map((s) => s.id)).toEqual(["A", "B", "C"]);
  });
});

describe("recessionBands", () => {
  it("spans the first day of the start month to one day past the last day of the end month", () => {
    const [band] = recessionBands([{ start: "2020-02-01", end: "2020-04-30" }]);
    expect(band.from).toBe(dateMs("2020-02-01"));
    expect(band.to).toBe((dateMs("2020-04-30") ?? 0) + DAY_MS);
    expect(band.label).toBe("Recession");
  });

  it("returns no bands for missing or inverted periods", () => {
    expect(recessionBands(undefined)).toEqual([]);
    expect(recessionBands([{ start: "2020-05-01", end: "2020-04-01" }])).toEqual([]);
    expect(recessionBands([{ start: "bad", end: "2020-04-01" }])).toEqual([]);
  });
});

describe("lastRecession", () => {
  it("returns the NBER peak (month before the first USREC month) and the last USREC month as trough", () => {
    expect(
      lastRecession([
        { start: "2001-04-01", end: "2001-11-30" },
        { start: "2007-12-01", end: "2009-06-30" },
        { start: "2020-03-01", end: "2020-04-30" },
      ]),
    ).toEqual({ peak: "2020-02", trough: "2020-04" });
  });

  it("picks the latest start even when the list is not in date order", () => {
    expect(
      lastRecession([
        { start: "2020-03-01", end: "2020-04-30" },
        { start: "2001-04-01", end: "2001-11-30" },
      ]),
    ).toEqual({ peak: "2020-02", trough: "2020-04" });
  });

  it("gives no trough while the latest recession still runs into the as-of month", () => {
    expect(
      lastRecession(
        [
          { start: "2001-04-01", end: "2001-11-30" },
          { start: "2020-03-01", end: "2020-04-30" },
        ],
        "2026-04-01",
      ),
    ).toEqual({ peak: "2020-02", trough: "2020-04" });
    expect(
      lastRecession([{ start: "2026-03-01", end: "2026-04-01" }], "2026-04-01"),
    ).toEqual({ peak: "2026-02", trough: null });
  });

  it("takes the peak from the previous calendar year when the recession starts in January", () => {
    expect(lastRecession([{ start: "2001-01-01", end: "2001-11-30" }])).toEqual({
      peak: "2000-12",
      trough: "2001-11",
    });
  });

  it("returns null when there is no readable period", () => {
    expect(lastRecession(undefined)).toBeNull();
    expect(lastRecession([])).toBeNull();
    expect(lastRecession([{ start: "2020-05-01", end: "2020-04-01" }])).toBeNull();
    expect(lastRecession([{ start: "bad", end: "2020-04-01" }])).toBeNull();
  });
});

describe("exportTable", () => {
  it("merges every series on one date column and leaves unobserved cells blank", () => {
    const series = buildChartSeries({
      main: { id: "A", label: "Main", unit: "x", rows: monthly([1, 2]) },
      overlays: [
        {
          id: "B",
          label: "Other",
          unit: "x",
          rows: [
            { date: "2020-02-01", value: 9 },
            { date: "2020-03-01", value: 10 },
          ],
        },
      ],
    });
    const { header, rows } = exportTable(series);
    expect(header).toEqual(["date", "Main", "Other"]);
    expect(rows).toEqual([
      ["2020-01-01", 1, null],
      ["2020-02-01", 2, 9],
      ["2020-03-01", null, 10],
    ]);
  });
});

describe("toPoints", () => {
  it("keeps unreadable values as gaps and drops rows with no usable date", () => {
    const pts = toPoints([
      { date: "2020-01-01", value: "3.5" },
      { date: "2020-02-01", value: "n/a" },
      { date: "", value: 1 },
    ]);
    expect(pts).toEqual([
      { t: dateMs("2020-01-01"), v: 3.5 },
      { t: dateMs("2020-02-01"), v: null },
    ]);
  });
});

describe("review fixes: unknown units and default normalisation", () => {
  const rows = monthly([1, 2, 3]);

  it("never assumes an unknown unit shares the main scale: it goes to the right axis", () => {
    const out = buildChartSeries({
      main: { id: "CPIAUCSL", label: "CPI", unit: "index", rows },
      overlays: [{ id: "PAYEMS", label: "Payrolls", unit: "", rows: monthly([5, 6, 7]) }],
    });
    expect(out.find((s) => s.id === "PAYEMS")?.axis).toBe("right");
  });

  it("an unknown compare unit is not placed on the main left axis", () => {
    const out = buildChartSeries({
      main: { id: "CPIAUCSL", label: "CPI", unit: "index", rows },
      compareWith: { id: "GDPC1", label: "GDP", unit: "", rows: [] },
      overlays: [],
    });
    expect(out.find((s) => s.id === "GDPC1")?.axis).toBe("right");
  });

  it("keeps levels (no rebasing) when at most one series sits on the right axis", () => {
    const series = buildChartSeries({
      main: { id: "CPIAUCSL", label: "CPI", unit: "index", rows },
      overlays: [{ id: "GDPC1", label: "GDP", unit: "billions", rows }],
    });
    expect(chooseNormalize(series)).toBe("none");
    expect(chooseNormalize(buildChartSeries({ main: { id: "A", label: "A", unit: "x", rows }, overlays: [] }))).toBe("none");
  });

  it("rebases to 100 when two or more series would share the right axis", () => {
    const series = buildChartSeries({
      main: { id: "CPIAUCSL", label: "CPI", unit: "index", rows },
      overlays: [
        { id: "GDPC1", label: "GDP", unit: "billions", rows },
        { id: "UNRATE", label: "UNRATE", unit: "%", rows },
      ],
    });
    expect(chooseNormalize(series)).toBe("index100");
  });
});
