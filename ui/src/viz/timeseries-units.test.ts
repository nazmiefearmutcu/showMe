import { describe, expect, it } from "vitest";
import {
  CHART_TYPE_CYCLE,
  axisScale,
  axisTitle,
  chartTypeLabel,
  formatExactValue,
  nextChartType,
  withUnit,
} from "./timeseries";

describe("axisScale: magnitude-aware value axes", () => {
  it("names thousands, millions, billions and trillions from the largest magnitude", () => {
    expect(axisScale(4_200)).toMatchObject({
      name: "thousands",
      unit: { divisor: 1e3, suffix: "K" },
    });
    expect(axisScale(1_234_567)).toMatchObject({
      name: "millions",
      unit: { divisor: 1e6, suffix: "M" },
    });
    expect(axisScale(2.5e9)).toMatchObject({
      name: "billions",
      unit: { divisor: 1e9, suffix: "B" },
    });
    expect(axisScale(4e12)).toMatchObject({
      name: "trillions",
      unit: { divisor: 1e12, suffix: "T" },
    });
  });

  it("prints ordinary magnitudes unscaled, with no name", () => {
    expect(axisScale(950)).toEqual({ unit: { divisor: 1, suffix: "" }, name: "" });
    expect(axisScale(0)).toEqual({ unit: { divisor: 1, suffix: "" }, name: "" });
    expect(axisScale(Number.NaN)).toEqual({ unit: { divisor: 1, suffix: "" }, name: "" });
  });

  it("falls back to a power of ten, in steps of three, for very small values", () => {
    const tiny = axisScale(3e-6);
    expect(tiny.name).toBe("× 1e-6");
    expect(tiny.unit.divisor).toBeCloseTo(1e-6, 12);
    expect(axisScale(4.5e-4).name).toBe("× 1e-6");
  });
});

describe("axisTitle", () => {
  it("joins the scale name and the distinct units", () => {
    expect(axisTitle("billions", ["USD", "USD", "%"])).toBe("billions · USD, %");
    expect(axisTitle("", ["USD"])).toBe("USD");
    expect(axisTitle("millions", [])).toBe("millions");
    expect(axisTitle("", ["", " "])).toBe("");
  });
});

describe("chart type cycle (T key)", () => {
  it("cycles line, area, bar, scatter and back to line", () => {
    expect(CHART_TYPE_CYCLE).toEqual(["line", "area", "bar", "scatter"]);
    expect(nextChartType("line")).toBe("area");
    expect(nextChartType("area")).toBe("bar");
    expect(nextChartType("bar")).toBe("scatter");
    expect(nextChartType("scatter")).toBe("line");
  });

  it("starts a step or unknown kind from line", () => {
    expect(nextChartType("step")).toBe("line");
  });

  it("labels each type for the live announcement", () => {
    expect(chartTypeLabel("line")).toBe("Line");
    expect(chartTypeLabel("area")).toBe("Area");
    expect(chartTypeLabel("bar")).toBe("Bar");
    expect(chartTypeLabel("scatter")).toBe("Scatter");
  });
});

describe("withUnit and formatExactValue", () => {
  it("appends the series unit to a plain level only", () => {
    expect(withUnit("12", "none", undefined, "USD")).toBe("12 USD");
    expect(withUnit("12", "percent", undefined, "USD")).toBe("12");
    expect(withUnit("12", "none", { suffix: "%" }, "USD")).toBe("12");
    expect(withUnit("—", "none", undefined, "USD")).toBe("—");
    expect(withUnit("12", "none", undefined, undefined)).toBe("12");
  });

  it("keeps full precision in the exact readout", () => {
    expect(formatExactValue(1234567.891, "none", undefined, "USD")).toBe(
      "1,234,567.891 USD",
    );
    expect(formatExactValue(0.5, "none", { multiplier: 100 })).toBe("50");
  });

  it("uses the normal formatter for normalised values and explicit formats", () => {
    expect(formatExactValue(3, "percent")).toBe("+3.00%");
    expect(formatExactValue(10, "none", { suffix: "%", decimals: 1 })).toBe("10.0%");
    expect(formatExactValue(null, "none", undefined, "USD")).toBe("—");
  });
});
