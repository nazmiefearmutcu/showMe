/**
 * SurfaceMetricsStrip — statistics over the finite cells of a surface grid.
 * Gaps are excluded and counted; an empty grid shows em dashes, never zeros.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { SurfaceMetricsStrip } from "./surface/SurfaceMetricsStrip";

afterEach(() => cleanup());

describe("SurfaceMetricsStrip", () => {
  it("excludes the one null cell and names it as a gap, with a std value", () => {
    const { getByTestId } = render(
      <SurfaceMetricsStrip
        z={[
          [1, 2, 3],
          [4, null, 6],
        ]}
        unit="%"
      />,
    );
    const text = getByTestId("surface-metrics-strip").textContent ?? "";
    expect(text).toContain("5 / 6");
    expect(text).toContain("1 GAP EXCLUDED");
    expect(text).toContain("1.000 – 6.000 %");
    expect(text).toMatch(/Std dev[\s\S]*\d+\.\d{3} %/);
  });

  it("shows em dashes and no zeros when every cell is a gap", () => {
    const { getByTestId } = render(<SurfaceMetricsStrip z={[[null, null]]} unit="%" />);
    const text = getByTestId("surface-metrics-strip").textContent ?? "";
    expect(text).toContain("0 / 2");
    expect(text).toContain("2 GAPS EXCLUDED");
    expect(text).toContain("—");
    expect(text).not.toMatch(/\b0\.000\b/);
  });

  it("applies the surface multiplier to value statistics but not to skew or kurtosis", () => {
    const { getByTestId } = render(
      <SurfaceMetricsStrip z={[[0.3, null, 0.32]]} unit="%" multiplier={100} />,
    );
    const text = getByTestId("surface-metrics-strip").textContent ?? "";
    expect(text).toContain("1 GAP EXCLUDED");
    expect(text).toContain("30.000 – 32.000 %");
    expect(text).toContain("MEAN 31.000 % · MEDIAN 31.000 %");
    expect(text).toContain("1.414 %");
    expect(text).toContain("EXCESS KURT -2.000");
  });
});
