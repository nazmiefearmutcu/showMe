/**
 * FIIF model — formatting, gap handling, CSV rows and the chart model.
 */
import { describe, expect, it } from "vitest";
import {
  CSV_HEADER,
  csvRows,
  flowChartModel,
  formatCrore,
  cumulativeSeries,
  hasIndexOverlay,
  netTone,
  newestFirst,
  rollingCaption,
  type FiifRow,
} from "./FIIF-model";

const ROW_A: FiifRow = {
  date: "2026-11-26",
  fii_buy: 14000,
  fii_sell: 12000,
  fii_net: 2000,
  dii_buy: 15000,
  dii_sell: 16500,
  dii_net: -1500,
  combined_net: 500,
  fii_cum: 2000,
  dii_cum: -1500,
};

const ROW_GAP: FiifRow = {
  date: "2026-11-27",
  fii_buy: 14259.45,
  fii_sell: null,
  fii_net: null,
  dii_buy: 17263.65,
  dii_sell: 17820.07,
  dii_net: -556.42,
  combined_net: null,
  fii_cum: null,
  dii_cum: -2056.42,
};

describe("formatCrore", () => {
  it("renders an em dash for a gap, never zero", () => {
    expect(formatCrore(null)).toBe("—");
    expect(formatCrore(undefined)).toBe("—");
    expect(formatCrore(Number.NaN)).toBe("—");
  });

  it("uses Indian digit grouping with two decimals", () => {
    expect(formatCrore(17263.65)).toBe("17,263.65");
    expect(formatCrore(1234567.5)).toBe("12,34,567.50");
  });

  it("marks negatives with a true minus and positives with a plus only when signed", () => {
    expect(formatCrore(-556.42)).toBe("−556.42");
    expect(formatCrore(1634.33)).toBe("1,634.33");
    expect(formatCrore(1634.33, true)).toBe("+1,634.33");
    expect(formatCrore(0, true)).toBe("0.00");
  });
});

describe("netTone", () => {
  it("is neutral for a gap and for zero", () => {
    expect(netTone(null)).toBe("neutral");
    expect(netTone(0)).toBe("neutral");
  });

  it("maps the sign to positive or negative", () => {
    expect(netTone(10)).toBe("positive");
    expect(netTone(-10)).toBe("negative");
  });
});

describe("rollingCaption", () => {
  it("says how many sessions are still being collected while a sum is withheld", () => {
    expect(rollingCaption(null, 3, 5)).toBe("collecting · 3/5 sessions");
  });

  it("says a leg is missing once enough sessions exist but the sum is still null", () => {
    expect(rollingCaption(null, 7, 5)).toBe("a leg is missing");
  });

  it("names the window a computed sum covers", () => {
    expect(rollingCaption(120.5, 9, 5)).toBe("last 5 stored sessions");
  });
});

describe("csvRows", () => {
  it("keeps the header order and leaves gaps blank", () => {
    expect(CSV_HEADER[0]).toBe("date");
    const [, gap] = csvRows([ROW_A, ROW_GAP]);
    expect(gap).toEqual([
      "2026-11-27",
      14259.45,
      null,
      null,
      17263.65,
      17820.07,
      -556.42,
      null,
      null,
      -2056.42,
    ]);
    expect(gap).toHaveLength(CSV_HEADER.length);
  });
});

describe("flowChartModel", () => {
  it("draws FII and DII net as bars and the NIFTY 50 return as a right-axis line", () => {
    const model = flowChartModel([ROW_A, ROW_GAP]);
    expect(model.categories).toEqual(["2026-11-26", "2026-11-27"]);
    const [fii, dii, index] = model.series;
    expect(fii).toMatchObject({ id: "fii_net", kind: "bar", values: [2000, null] });
    expect(dii).toMatchObject({ id: "dii_net", kind: "bar", values: [-1500, -556.42] });
    expect(index).toMatchObject({
      id: "index_return",
      kind: "line",
      axis: "right",
      values: [null, null],
    });
  });
});

describe("newestFirst", () => {
  it("reverses chronological rows without mutating the input", () => {
    const input = [ROW_A, ROW_GAP];
    expect(newestFirst(input).map((r) => r.date)).toEqual(["2026-11-27", "2026-11-26"]);
    expect(input.map((r) => r.date)).toEqual(["2026-11-26", "2026-11-27"]);
  });
});

describe("index return overlay", () => {
  const WITH_INDEX_A: FiifRow = { ...ROW_A, index_return_pct: 0.42 };
  const WITH_INDEX_GAP: FiifRow = { ...ROW_GAP, index_return_pct: null };

  it("puts the NIFTY 50 return on the flow chart's right axis, aligned to the same sessions", () => {
    const model = flowChartModel([WITH_INDEX_A, WITH_INDEX_GAP]);
    expect(model.categories).toEqual(["2026-11-26", "2026-11-27"]);
    const index = model.series.find((s) => s.id === "index_return");
    expect(index).toMatchObject({ axis: "right", kind: "line", values: [0.42, null] });
  });

  it("keeps the flow bars identical whether or not an index return is present", () => {
    const withIndex = flowChartModel([WITH_INDEX_A, WITH_INDEX_GAP]).series.slice(0, 2);
    const without = flowChartModel([ROW_A, ROW_GAP]).series.slice(0, 2);
    expect(withIndex).toEqual(without);
  });

  it("keeps the crore cumulative lines off the percent axis", () => {
    const model = flowChartModel([WITH_INDEX_A, WITH_INDEX_GAP]);
    expect(model.series.some((s) => s.axis === "right" && s.id.endsWith("_cum"))).toBe(false);
  });

  it("reports an overlay only when some session carries a return", () => {
    expect(hasIndexOverlay([ROW_A, ROW_GAP])).toBe(false);
    expect(hasIndexOverlay([WITH_INDEX_A, WITH_INDEX_GAP])).toBe(true);
  });
});

describe("cumulativeSeries", () => {
  it("plots FII and DII cumulative net on the crore scale, one point per session at UTC midnight", () => {
    const [fii, dii] = cumulativeSeries([ROW_A, ROW_GAP]);
    expect(fii).toMatchObject({ id: "fii_cum", kind: "line" });
    expect(fii.axis).toBeUndefined();
    expect(fii.points).toEqual([
      { t: Date.parse(`${ROW_A.date}T00:00:00Z`), v: 2000 },
      { t: Date.parse(`${ROW_GAP.date}T00:00:00Z`), v: null },
    ]);
    expect(dii.id).toBe("dii_cum");
    expect(dii.points.map((p) => p.v)).toEqual([-1500, -2056.42]);
  });

  it("keeps a missing cumulative value as a gap, and drops a row whose date does not parse", () => {
    const [fii] = cumulativeSeries([{ ...ROW_A, date: "not-a-date" }, ROW_GAP]);
    expect(fii.points).toEqual([{ t: Date.parse(`${ROW_GAP.date}T00:00:00Z`), v: null }]);
  });
});
