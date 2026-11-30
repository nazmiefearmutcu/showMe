import { describe, expect, it } from "vitest";
import { buildChartSeries } from "./ECST-model";

describe("buildChartSeries carries each series' unit for the chart", () => {
  it("passes the main, compare and overlay units, leaving an unstated unit undefined", () => {
    const series = buildChartSeries({
      main: {
        id: "GDP",
        label: "GDP",
        unit: "USD",
        rows: [{ date: "2026-01-01", value: 10 }],
      },
      compareWith: {
        id: "CPI",
        label: "CPI",
        unit: "%",
        rows: [{ date: "2026-01-01", compare_value: 2 }],
      },
      overlays: [
        {
          id: "UNR",
          label: "Unemployment",
          unit: "",
          rows: [{ date: "2026-01-01", value: 4 }],
        },
      ],
    });
    expect(series.map((s) => s.unit)).toEqual(["USD", "%", undefined]);
  });
});
