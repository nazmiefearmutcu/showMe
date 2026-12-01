import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  histogramBins,
  historicalCVaR,
  historicalVaR,
  Histogram,
  moments,
  normalPdf,
  percentile,
} from "./Histogram";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Give every element a fixed 400 × 200 box so canvas geometry and pointer maths work in jsdom. */
function mockBox(width = 400, height = 200): void {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect);
}

describe("histogramBins", () => {
  it("bins a sample into equal-width bins with the last edge inclusive", () => {
    const b = histogramBins([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 5);
    expect(b.counts).toEqual([2, 2, 2, 2, 2]);
    expect(b.edges).toHaveLength(6);
    expect(b.edges[0]).toBe(1);
    expect(b.edges[5]).toBe(10);
    expect(b.edges[1]).toBeCloseTo(2.8, 10);
    expect(b.width).toBeCloseTo(1.8, 10);
    expect(b.n).toBe(10);
  });

  it("ignores null, NaN and infinite values and never counts them as zero", () => {
    const b = histogramBins([1, Number.NaN, Number.POSITIVE_INFINITY, 2, 3], 2);
    expect(b.n).toBe(3);
    expect(b.counts.reduce((s, c) => s + c, 0)).toBe(3);
  });

  it("uses a single bin centred on a flat sample", () => {
    const b = histogramBins([0.02, 0.02, 0.02], "auto");
    expect(b.counts).toEqual([3]);
    expect(b.edges).toEqual([0.02 - 0.5, 0.02 + 0.5]);
  });

  it("returns no bins for an empty sample", () => {
    expect(histogramBins([])).toEqual({ edges: [], counts: [], width: 0, n: 0 });
  });

  it("clamps automatic bin counts to 5..80", () => {
    const small = histogramBins([1, 2, 3], "auto");
    expect(small.counts.length).toBeGreaterThanOrEqual(5);
    const big = histogramBins(
      Array.from({ length: 5000 }, (_, i) => Math.sin(i) * 100 + i * 0.001),
      "auto",
    );
    expect(big.counts.length).toBeGreaterThanOrEqual(5);
    expect(big.counts.length).toBeLessThanOrEqual(80);
  });

  it("keeps an explicit bin count within 1..500", () => {
    expect(histogramBins([1, 2, 3, 4], 0).counts).toHaveLength(1);
    expect(histogramBins([1, 2, 3, 4], 9999).counts).toHaveLength(500);
  });
});

describe("moments", () => {
  it("computes mean, sample std, skew and excess kurtosis", () => {
    const m = moments([1, 2, 3, 4, 5]);
    expect(m.n).toBe(5);
    expect(m.mean).toBeCloseTo(3, 10);
    expect(m.std).toBeCloseTo(Math.sqrt(2.5), 10);
    expect(m.skew).toBeCloseTo(0, 10);
    expect(m.excessKurtosis).toBeCloseTo(-1.3, 10);
  });

  it("leaves undefined moments null rather than zero", () => {
    expect(moments([])).toEqual({ n: 0, mean: null, std: null, skew: null, excessKurtosis: null });
    const one = moments([7]);
    expect(one.mean).toBe(7);
    expect(one.std).toBeNull();
    expect(one.skew).toBeNull();
    const flat = moments([2, 2, 2]);
    expect(flat.std).toBe(0);
    expect(flat.skew).toBeNull();
    expect(flat.excessKurtosis).toBeNull();
  });

  it("ignores non-finite values", () => {
    expect(moments([1, Number.NaN, 3]).n).toBe(2);
  });

  it("signs skew by the long tail: a right tail is positive, a left tail negative", () => {
    expect(moments([1, 1, 1, 10]).skew).toBeGreaterThan(0);
    expect(moments([-10, -1, -1, -1]).skew).toBeLessThan(0);
  });
});

describe("percentile", () => {
  it("interpolates linearly between order statistics", () => {
    expect(percentile([1, 2, 3, 4], 0.5)).toBeCloseTo(2.5, 10);
    expect(percentile([1, 2, 3, 4], 0)).toBe(1);
    expect(percentile([1, 2, 3, 4], 1)).toBe(4);
  });

  it("returns null without finite data or for a non-finite probability", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([Number.NaN], 0.5)).toBeNull();
    expect(percentile([1, 2], Number.NaN)).toBeNull();
  });
});

describe("historicalVaR and historicalCVaR", () => {
  const returns = Array.from({ length: 100 }, (_, i) => (i - 50) / 1000); // -0.050 … 0.049

  it("reports the loss at the tail quantile as a positive number", () => {
    expect(historicalVaR(returns, 0.95)).toBeCloseTo(0.04505, 6);
  });

  it("averages the losses at or beyond VaR for CVaR, which is never below VaR", () => {
    const cvar = historicalCVaR(returns, 0.95);
    expect(cvar).toBeCloseTo(0.048, 6);
    expect(cvar ?? 0).toBeGreaterThanOrEqual(historicalVaR(returns, 0.95) ?? 0);
  });

  it("gives a negative VaR when even the tail is a gain", () => {
    expect(historicalVaR([0.01, 0.02, 0.03, 0.04], 0.95)).toBeCloseTo(-0.0115, 6);
  });

  it("rejects levels outside (0, 1) and empty samples", () => {
    expect(historicalVaR(returns, 1)).toBeNull();
    expect(historicalVaR(returns, 0)).toBeNull();
    expect(historicalCVaR(returns, Number.NaN)).toBeNull();
    expect(historicalVaR([], 0.95)).toBeNull();
    expect(historicalCVaR([], 0.95)).toBeNull();
  });

  it("normalPdf matches the standard normal density at zero", () => {
    expect(normalPdf(0, 0, 1)).toBeCloseTo(0.3989422804, 9);
  });
});

describe("Histogram component", () => {
  it("shows the specific reason when there is nothing to bin", () => {
    render(<Histogram values={[Number.NaN]} />);
    expect(screen.getByRole("status").textContent).toContain("No finite values to bin");
    expect(screen.getByRole("img", { name: "Histogram of 0 values" })).toBeTruthy();
  });

  it("lets emptyText override the automatic reason", () => {
    render(<Histogram values={[]} emptyText="No returns yet" />);
    expect(screen.getByRole("status").textContent).toBe("No returns yet");
  });

  it("labels the plot and mirrors every bin in a table for screen readers", () => {
    const { container } = render(<Histogram values={[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]} bins={5} />);
    expect(screen.getByRole("img", { name: "Histogram of 10 values" })).toBeTruthy();
    const rows = container.querySelectorAll("table tbody tr");
    expect(rows).toHaveLength(5);
    expect(rows[0].querySelectorAll("td")[2].textContent).toBe("2");
  });

  it("shows the distribution statistics row in the footer", () => {
    const { container } = render(<Histogram values={[1, 2, 3, 4, 5]} />);
    const stats = container.querySelector(".viz-stats")?.textContent ?? "";
    expect(stats).toContain("n5");
    expect(stats).toContain("mean3.0000");
    expect(stats).toContain("kurtosis-1.300");
  });

  it("lists reference lines in the legend and toggles them on click", () => {
    render(
      <Histogram
        values={[-0.04, -0.01, 0, 0.01, 0.02, 0.03]}
        normalOverlay
        refLines={[{ value: -0.03, label: "VaR 95%" }]}
      />,
    );
    // VizFrame legend chips are buttons with role="listitem" named by their title, so find them by text.
    const toggle = screen.getByText("VaR 95%").closest("button") as HTMLButtonElement;
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("Normal fit")).toBeTruthy();
  });

  it("omits the normal-fit legend entry when the sample has no spread", () => {
    render(<Histogram values={[1, 1, 1]} normalOverlay />);
    expect(screen.queryByText("Normal fit")).toBeNull();
  });

  it("offers CSV and PNG export only when exportName is set", () => {
    const { unmount } = render(<Histogram values={[1, 2, 3]} />);
    expect(screen.queryByRole("button", { name: "CSV" })).toBeNull();
    unmount();
    render(<Histogram values={[1, 2, 3]} exportName="returns" />);
    expect(screen.getByRole("button", { name: "CSV" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "PNG" })).toBeTruthy();
  });

  it("stops reading out bins once the bars are hidden in the legend", () => {
    mockBox();
    const { container } = render(<Histogram values={[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]} bins={5} />);
    const host = container.querySelector(".viz-hist") as HTMLElement;
    fireEvent.click(screen.getByText("Observations").closest("button") as HTMLButtonElement);
    fireEvent(host, new MouseEvent("pointermove", { bubbles: true, clientX: 41, clientY: 50 }));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("reports the hovered bin range, count and share", () => {
    mockBox();
    const { container } = render(<Histogram values={[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]} bins={5} />);
    const host = container.querySelector(".viz-hist") as HTMLElement;
    // Plot spans x 8..344 (400 - 8 - 56); x = 41 falls in the first of five bins.
    fireEvent(host, new MouseEvent("pointermove", { bubbles: true, clientX: 41, clientY: 50 }));
    const tip = screen.getByRole("tooltip");
    expect(tip.textContent).toContain("1.00 to 2.80");
    expect(tip.textContent).toContain("Count2");
    expect(tip.textContent).toContain("Share20.0%");
  });
});

describe("Histogram fitted densities", () => {
  it("lists each extra density in the legend and skips non-finite density values", () => {
    render(
      <Histogram
        values={[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]}
        bins={5}
        densities={[
          { id: "student_t", label: "Student-t fit", pdf: (x) => (x > 9 ? Number.NaN : 0.1) },
        ]}
      />,
    );
    expect(screen.getByText("Student-t fit")).toBeTruthy();
  });
});
