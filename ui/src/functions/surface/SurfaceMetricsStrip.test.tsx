import { render, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SurfaceMetricsStrip } from "./SurfaceMetricsStrip";

function cards(container: HTMLElement) {
  return within(container).getByTestId("surface-metrics-strip");
}

describe("SurfaceMetricsStrip", () => {
  it("computes count, range, mean, median, std over finite cells and counts the gaps", () => {
    const { container } = render(
      <SurfaceMetricsStrip
        z={[
          [1, 2, null],
          [3, 4, 5],
        ]}
        unit="%"
      />,
    );
    const strip = cards(container);
    expect(strip.textContent).toContain("5 / 6");
    expect(strip.textContent).toContain("1 GAP EXCLUDED");
    expect(strip.textContent).toContain("1.000 – 5.000 %");
    expect(strip.textContent).toContain("MEAN 3.000 % · MEDIAN 3.000 %");
    // sample std of 1,2,3,4,5 is sqrt(2.5)
    expect(strip.textContent).toContain("1.581 %");
  });

  it("excludes NaN and Infinity cells explicitly, reporting them as gaps", () => {
    const { container } = render(
      <SurfaceMetricsStrip z={[[1, Number.NaN, Number.POSITIVE_INFINITY, 3]]} unit="" />,
    );
    const strip = cards(container);
    expect(strip.textContent).toContain("2 / 4");
    expect(strip.textContent).toContain("2 GAPS EXCLUDED");
    expect(strip.textContent).toContain("1.000 – 3.000");
  });

  it("shows an em dash, never zero, when no cell is finite", () => {
    const { container } = render(<SurfaceMetricsStrip z={[[null, null]]} unit="%" />);
    const strip = cards(container);
    expect(strip.textContent).toContain("0 / 2");
    expect(strip.textContent).toContain("—");
    expect(strip.textContent).not.toContain("0.000");
  });

  it("applies the display multiplier to level statistics but not to skew or kurtosis", () => {
    const { container } = render(
      <SurfaceMetricsStrip z={[[0.1, 0.2, 0.3]]} unit="%" multiplier={100} />,
    );
    const strip = cards(container);
    expect(strip.textContent).toContain("10.000 – 30.000 %");
    // Symmetric data: skew is zero up to float noise (it may print as -0.000).
    expect(strip.textContent).toMatch(/SKEW -?0\.000 · EXCESS KURT/);
  });

  it("places a pane's leading card before the statistics", () => {
    const { container } = render(
      <SurfaceMetricsStrip
        z={[[1, 2]]}
        unit=""
        leading={<div data-testid="lead">Snapshots 1</div>}
      />,
    );
    const strip = cards(container);
    const lead = within(strip).getByTestId("lead");
    expect(strip.firstElementChild).toBe(lead);
  });
});
