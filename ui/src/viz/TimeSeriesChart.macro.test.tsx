import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TimeSeriesChart, type TimeSeriesChartProps } from "./TimeSeriesChart";
import type { TsSeries } from "./timeseries";

/* jsdom has no ResizeObserver, no 2D context and no PointerEvent. */
class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
class PointerEventPolyfill extends MouseEvent {}
const originalGetContext = HTMLCanvasElement.prototype.getContext;

beforeEach(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
  (globalThis as { PointerEvent?: unknown }).PointerEvent = PointerEventPolyfill;
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof originalGetContext;
});

afterEach(() => {
  cleanup();
  HTMLCanvasElement.prototype.getContext = originalGetContext;
  delete (globalThis as { PointerEvent?: unknown }).PointerEvent;
});

const T0 = Date.UTC(2026, 0, 1);
const DAY = 86_400_000;
const days = (n: number) => Array.from({ length: n }, (_, i) => T0 + i * DAY);

const gdp: TsSeries = {
  id: "gdp",
  label: "GDP",
  unit: "USD",
  source: "FRED",
  points: days(10).map((t, i) => ({ t, v: 2_000_000_000_000 + i * 1000 })),
};
const cpi: TsSeries = {
  id: "cpi",
  label: "CPI",
  points: days(10).map((t, i) => ({ t, v: 100 + i })),
};

function renderChart(props: Partial<TimeSeriesChartProps> = {}) {
  return render(
    <TimeSeriesChart series={[gdp, cpi]} title="Macro" testId="ts" {...props} />,
  );
}

const mainPane = () => document.querySelector(".ts-pane") as HTMLElement;
/* With no left-axis series the plot starts 8px in, so a point at 12px sits inside it. */
const PLOT_LEFT_X = 12;

describe("TimeSeriesChart T key chart type", () => {
  it("cycles the chart type on T and announces each change", () => {
    renderChart({ allowTypeSwitch: true });
    const group = screen.getByRole("radiogroup", { name: "Chart type" });
    const checked = () =>
      within(group).getByRole("radio", { name: /./, checked: true }).textContent;
    expect(checked()).toBe("Line");
    fireEvent.keyDown(mainPane(), { key: "t" });
    expect(checked()).toBe("Area");
    expect(document.querySelector(".ts-live")?.textContent).toBe("Chart type: Area");
    fireEvent.keyDown(mainPane(), { key: "T" });
    expect(checked()).toBe("Bar");
    expect(document.querySelector(".ts-live")?.textContent).toBe("Chart type: Bar");
  });

  it("ignores T when the chart does not offer a type switch", () => {
    renderChart();
    fireEvent.keyDown(mainPane(), { key: "t" });
    expect(screen.queryByRole("radiogroup", { name: "Chart type" })).toBeNull();
    expect(document.querySelector(".ts-live")?.textContent).toBe("");
  });

  it("advertises the T shortcut only when the switch is offered", () => {
    const { unmount } = renderChart({ allowTypeSwitch: true });
    expect(mainPane().getAttribute("aria-keyshortcuts")).toContain("T");
    unmount();
    renderChart();
    expect(mainPane().getAttribute("aria-keyshortcuts")).not.toContain("T");
  });
});

describe("TimeSeriesChart tooltip source line and units", () => {
  it("names the series' own source and the observation under the readout", () => {
    renderChart();
    fireEvent.pointerMove(mainPane(), { clientX: PLOT_LEFT_X, clientY: 20 });
    const tip = screen.getByRole("tooltip");
    expect(tip.querySelector(".viz-tooltip__foot")?.textContent).toMatch(
      /^Source: FRED · observation 2026-01-\d{2}$/,
    );
  });

  it("falls back to the chart's source, then to an honest 'not stated'", () => {
    const { unmount } = renderChart({ series: [cpi], source: "DBnomics" });
    fireEvent.pointerMove(mainPane(), { clientX: PLOT_LEFT_X, clientY: 20 });
    expect(screen.getByRole("tooltip").textContent).toContain("Source: DBnomics");
    unmount();
    renderChart({ series: [cpi] });
    fireEvent.pointerMove(mainPane(), { clientX: PLOT_LEFT_X, clientY: 20 });
    expect(screen.getByRole("tooltip").textContent).toContain("Source: not stated");
  });

  it("shows the exact value with the series unit in the tooltip", () => {
    renderChart();
    fireEvent.pointerMove(mainPane(), { clientX: PLOT_LEFT_X, clientY: 20 });
    expect(screen.getByRole("tooltip").textContent).toMatch(/2,000,000,0\d{2},\d{3} USD/);
  });

  it("adds the unit to the legend value of a plain level series", () => {
    renderChart();
    const gdpChip = screen.getByText("GDP").closest("button") as HTMLElement;
    expect(gdpChip.textContent).toContain("USD");
  });
});
