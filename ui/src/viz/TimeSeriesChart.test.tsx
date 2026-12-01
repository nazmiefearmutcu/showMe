import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TimeSeriesChart, type TimeSeriesChartProps } from "./TimeSeriesChart";
import type { TsSeries } from "./timeseries";
import { downloadCanvasPng, downloadCsv } from "./export";

vi.mock("./export", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./export")>();
  return {
    ...actual,
    downloadCsv: vi.fn(() => true),
    downloadCanvasPng: vi.fn(() => true),
  };
});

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
  vi.mocked(downloadCsv).mockClear();
  vi.mocked(downloadCanvasPng).mockClear();
});

afterEach(() => {
  cleanup();
  HTMLCanvasElement.prototype.getContext = originalGetContext;
  delete (globalThis as { PointerEvent?: unknown }).PointerEvent;
});

const T0 = Date.UTC(2026, 0, 1);
const DAY = 86_400_000;
const days = (n: number) => Array.from({ length: n }, (_, i) => T0 + i * DAY);

const alpha: TsSeries = {
  id: "alpha",
  label: "Alpha index",
  points: days(10).map((t, i) => ({ t, v: 100 + i * 2 })),
};
const beta: TsSeries = {
  id: "beta",
  label: "Beta rate",
  axis: "left",
  points: days(10).map((t, i) => ({ t, v: i % 3 === 0 ? null : 3 + i / 10 })),
};

function renderChart(props: Partial<TimeSeriesChartProps> = {}) {
  return render(<TimeSeriesChart series={[alpha, beta]} title="Macro panel" testId="ts" {...props} />);
}

/*
 * Legend chips are buttons with role="listitem", which drops name-from-content,
 * so they are found by their visible label text instead of by accessible name.
 */
function chip(label: string): HTMLElement {
  const el = screen.getByText(label).closest("button");
  if (!el) throw new Error(`legend chip for ${label} not found`);
  return el;
}

/* jsdom reports a zero-size host; the main plot starts after the 56px left gutter. */
const PLOT_LEFT_X = 60;

describe("TimeSeriesChart frame and legend", () => {
  it("renders the frame, a labelled plot host and one legend chip per series", () => {
    renderChart();
    expect(screen.getByTestId("ts")).toBeTruthy();
    const host = document.querySelector(".ts-pane");
    expect(host?.getAttribute("role")).toBe("img");
    expect(host?.getAttribute("aria-label")).toBe("Macro panel: 2 of 2 series shown");
    expect(chip("Alpha index").getAttribute("aria-pressed")).toBe("true");
    expect(chip("Beta rate").getAttribute("aria-pressed")).toBe("true");
  });

  it("toggles a series from its legend chip and updates the plot label", () => {
    renderChart();
    fireEvent.click(chip("Alpha index"));
    expect(chip("Alpha index").getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelector(".ts-pane")?.getAttribute("aria-label")).toBe(
      "Macro panel: 1 of 2 series shown",
    );
  });

  it("honours initial hidden flags", () => {
    renderChart({ series: [{ ...alpha, hidden: true }, beta] });
    expect(chip("Alpha index").getAttribute("aria-pressed")).toBe("false");
  });
});

describe("TimeSeriesChart empty states", () => {
  it("says why nothing can be drawn", () => {
    renderChart({ series: [] });
    expect(screen.getByRole("status").textContent).toBe("No series to plot.");
  });

  it("explains when every series is hidden", () => {
    renderChart({ series: [{ ...alpha, hidden: true }] });
    expect(screen.getByRole("status").textContent).toContain("Every series is hidden");
  });

  it("reports an all-gap series as gaps, not zeros", () => {
    renderChart({ series: [{ id: "g", label: "Gap", points: days(3).map((t) => ({ t, v: null })) }] });
    expect(screen.getByRole("status").textContent).toContain("every point is a gap");
  });

  it("lets emptyText override the reason", () => {
    renderChart({ series: [], emptyText: "Waiting for the feed" });
    expect(screen.getByRole("status").textContent).toBe("Waiting for the feed");
  });

  it("shows no empty state when data can be drawn", () => {
    renderChart();
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("TimeSeriesChart controls", () => {
  it("switches the value display to percent change", () => {
    renderChart();
    const group = screen.getByRole("radiogroup", { name: "Value display" });
    const pct = within(group).getByRole("radio", { name: "%" });
    expect(pct.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(pct);
    expect(pct.getAttribute("aria-checked")).toBe("true");
  });

  it("offers calendar presets and marks the active one", () => {
    renderChart();
    const group = screen.getByRole("radiogroup", { name: "Time range" });
    const oneMonth = within(group).getByRole("radio", { name: "1M" });
    fireEvent.click(oneMonth);
    expect(oneMonth.getAttribute("aria-checked")).toBe("true");
    expect(within(group).getByRole("radio", { name: "ALL" }).getAttribute("aria-checked")).toBe("false");
  });

  it("offers a line, area, bar and scatter switch only when allowed", () => {
    const { unmount } = renderChart();
    expect(screen.queryByRole("radiogroup", { name: "Chart type" })).toBeNull();
    unmount();
    renderChart({ allowTypeSwitch: true });
    const group = screen.getByRole("radiogroup", { name: "Chart type" });
    expect(within(group).getByRole("radio", { name: "Line" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(group).getByRole("radio", { name: "Bar" }));
    expect(within(group).getByRole("radio", { name: "Bar" }).getAttribute("aria-checked")).toBe("true");
  });

  it("shows CSV and PNG export only when exportName is set", () => {
    const { unmount } = renderChart();
    expect(screen.queryByRole("button", { name: "CSV" })).toBeNull();
    unmount();
    renderChart({ exportName: "macro panel", source: "FRED", asOf: "2026-01-10" });
    fireEvent.click(screen.getByRole("button", { name: "CSV" }));
    expect(downloadCsv).toHaveBeenCalledTimes(1);
    const [name, header, rows, provenance] = vi.mocked(downloadCsv).mock.calls[0];
    expect(name).toBe("macro-panel");
    expect(header).toEqual(["time_utc", "Alpha index", "Beta rate"]);
    expect(rows.length).toBe(10);
    expect(provenance).toMatchObject({ source: "FRED", asOf: "2026-01-10" });
    fireEvent.click(screen.getByRole("button", { name: "PNG" }));
    expect(downloadCanvasPng).toHaveBeenCalledWith(expect.anything(), "macro-panel");
  });
});

describe("TimeSeriesChart interaction and lower pane", () => {
  it("shows a tooltip listing every visible series when the pointer is over the plot", () => {
    renderChart();
    const host = document.querySelector(".ts-pane") as HTMLElement;
    fireEvent.pointerMove(host, { clientX: PLOT_LEFT_X, clientY: 20 });
    const tip = screen.getByRole("tooltip");
    expect(tip.textContent).toContain("Alpha index");
    expect(tip.textContent).toContain("Beta rate");
  });

  it("clears the crosshair when the pointer leaves", () => {
    renderChart();
    const host = document.querySelector(".ts-pane") as HTMLElement;
    fireEvent.pointerMove(host, { clientX: PLOT_LEFT_X, clientY: 20 });
    expect(screen.queryByRole("tooltip")).not.toBeNull();
    fireEvent.pointerLeave(host);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("renders a lower pane that shares the frame and is labelled", () => {
    renderChart({
      lowerPane: {
        title: "Drawdown",
        series: [
          { id: "dd", label: "Drawdown", kind: "area", points: days(10).map((t, i) => ({ t, v: -i })) },
        ],
      },
    });
    const panes = document.querySelectorAll(".ts-pane");
    expect(panes.length).toBe(2);
    expect(panes[1].getAttribute("data-pane")).toBe("lower");
    expect(panes[1].getAttribute("aria-label")).toContain("Drawdown");
    expect(chip("Drawdown").getAttribute("aria-pressed")).toBe("true");
  });

  it("passes band, marker and reference-line props without breaking the frame", () => {
    renderChart({
      bands: [{ from: T0 + DAY, to: T0 + 3 * DAY, label: "Recession" }],
      markers: [{ t: T0 + 5 * DAY, label: "Rate decision" }],
      refLines: [{ value: 0, label: "Zero" }],
      yLog: true,
      fill: false,
      height: 200,
      note: "Monthly averages",
    });
    expect(screen.getByText("Monthly averages")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });
});

/*
 * Pointer maths needs a real box. A 400px pane with 56px gutters on both sides
 * leaves a 288px plot, and the nine-day data window maps day d to 56 + 32d px.
 */
const dayX = (day: number) => 56 + (day / 9) * 288;

function sizedPane(): HTMLElement {
  const host = document.querySelector(".ts-pane") as HTMLElement;
  vi.spyOn(host, "getBoundingClientRect").mockReturnValue({
    left: 0,
    top: 0,
    right: 400,
    bottom: 200,
    width: 400,
    height: 200,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);
  return host;
}

describe("TimeSeriesChart pointer maths", () => {
  it("reads a gap as a dash in the tooltip and a real value as a number", () => {
    renderChart();
    const host = sizedPane();
    // Beta has no value on day 3 (every third day is a gap), but does on day 4.
    fireEvent.pointerMove(host, { clientX: dayX(3), clientY: 20 });
    expect(screen.getByRole("tooltip").textContent).toContain("—");
    fireEvent.pointerMove(host, { clientX: dayX(4), clientY: 20 });
    expect(screen.getByRole("tooltip").textContent).not.toContain("—");
  });

  it("shows percent change from the first value in the tooltip when % is selected", () => {
    renderChart();
    const host = sizedPane();
    const group = screen.getByRole("radiogroup", { name: "Value display" });
    fireEvent.click(within(group).getByRole("radio", { name: "%" }));
    fireEvent.pointerMove(host, { clientX: dayX(4), clientY: 20 });
    // Alpha goes from 100 on day 0 to 108 on day 4.
    expect(screen.getByRole("tooltip").textContent).toContain("+8.00%");
  });

  it("zooms about the cursor on wheel, leaving the ALL preset, and resets on double-click", () => {
    renderChart();
    const host = sizedPane();
    const range = screen.getByRole("radiogroup", { name: "Time range" });
    const all = within(range).getByRole("radio", { name: "ALL" });
    expect(all.getAttribute("aria-checked")).toBe("true");
    fireEvent.wheel(host, { clientX: dayX(4.5), clientY: 20, deltaY: -300 });
    expect(all.getAttribute("aria-checked")).toBe("false");
    fireEvent.doubleClick(host);
    expect(all.getAttribute("aria-checked")).toBe("true");
  });

  it("zooms with + and pans with the arrow keys when focused, and 0 resets", () => {
    renderChart();
    const host = sizedPane();
    expect(host.getAttribute("tabindex")).toBe("0");
    const range = screen.getByRole("radiogroup", { name: "Time range" });
    const all = within(range).getByRole("radio", { name: "ALL" });
    fireEvent.keyDown(host, { key: "+" });
    expect(all.getAttribute("aria-checked")).toBe("false");
    fireEvent.pointerMove(host, { clientX: dayX(4), clientY: 20 });
    const before = screen.getByRole("tooltip").textContent;
    fireEvent.keyDown(host, { key: "ArrowLeft" });
    fireEvent.pointerMove(host, { clientX: dayX(4), clientY: 20 });
    expect(screen.getByRole("tooltip").textContent).not.toBe(before);
    fireEvent.keyDown(host, { key: "0" });
    expect(all.getAttribute("aria-checked")).toBe("true");
  });

  it("pans a zoomed window by dragging, so the readout at the same pixel moves in time", () => {
    renderChart();
    const host = sizedPane();
    fireEvent.wheel(host, { clientX: dayX(4.5), clientY: 20, deltaY: -300 });
    fireEvent.pointerMove(host, { clientX: 200, clientY: 20 });
    const before = screen.getByRole("tooltip").textContent;
    fireEvent.pointerDown(host, { clientX: 200, clientY: 20, button: 0 });
    fireEvent.pointerMove(host, { clientX: 100, clientY: 20 });
    fireEvent.pointerUp(host, { clientX: 100, clientY: 20 });
    fireEvent.pointerMove(host, { clientX: 200, clientY: 20 });
    expect(screen.getByRole("tooltip").textContent).not.toBe(before);
  });

  it("ends a drag on pointer cancel so later moves do not pan", () => {
    renderChart();
    const host = sizedPane();
    fireEvent.wheel(host, { clientX: dayX(4.5), clientY: 20, deltaY: -300 });
    fireEvent.pointerMove(host, { clientX: 200, clientY: 20 });
    const before = screen.getByRole("tooltip").textContent;
    fireEvent.pointerDown(host, { clientX: 200, clientY: 20, button: 0 });
    fireEvent.pointerCancel(host, { clientX: 200, clientY: 20 });
    // A cancelled drag must not pan: the readout at the same pixel is unchanged after moving away and back.
    fireEvent.pointerMove(host, { clientX: 100, clientY: 20 });
    fireEvent.pointerMove(host, { clientX: 200, clientY: 20 });
    expect(screen.getByRole("tooltip").textContent).toBe(before);
  });
});

describe("TimeSeriesChart fan bands", () => {
  /** Counts canvas fill calls; every other method is a no-op so the paint path runs. */
  function fillCounter(): { ctx: CanvasRenderingContext2D; fills: () => number } {
    let fills = 0;
    const state: Record<string, unknown> = {};
    const ctx = new Proxy(state, {
      get(target, prop) {
        if (typeof prop !== "string") return undefined;
        if (prop in target) return target[prop];
        if (prop === "measureText") return (text: string) => ({ width: text.length * 6 });
        if (prop === "fill")
          return () => {
            fills += 1;
          };
        return () => undefined;
      },
      set(target, prop, value) {
        if (typeof prop === "string") target[prop] = value;
        return true;
      },
    });
    return { ctx: ctx as unknown as CanvasRenderingContext2D, fills: () => fills };
  }

  async function countFills(series: TsSeries[]): Promise<number> {
    const { ctx, fills } = fillCounter();
    HTMLCanvasElement.prototype.getContext = (() => ctx) as unknown as typeof originalGetContext;
    const size = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () =>
        ({ x: 0, y: 0, left: 0, top: 0, right: 400, bottom: 200, width: 400, height: 200, toJSON: () => ({}) }) as DOMRect,
    );
    try {
      render(<TimeSeriesChart series={series} title="Fan" testId="fan" />);
      await new Promise((resolve) => setTimeout(resolve, 60));
      return fills();
    } finally {
      size.mockRestore();
      cleanup();
    }
  }

  const upper: TsSeries = {
    id: "p90",
    label: "Fan 90%",
    fillTo: "p10",
    points: days(10).map((t, i) => ({ t, v: 110 + i })),
  };
  const lower: TsSeries = {
    id: "p10",
    label: "Fan 10%",
    points: days(10).map((t, i) => ({ t, v: 90 + i })),
  };

  it("shades the area between a band edge and its partner when both are visible", async () => {
    const withBand = await countFills([upper, lower]);
    const withoutBand = await countFills([{ ...upper, fillTo: undefined }, lower]);
    expect(withBand).toBeGreaterThan(withoutBand);
  });

  it("draws no band when the partner edge is hidden", async () => {
    const hiddenPartner = await countFills([upper, { ...lower, hidden: true }]);
    const noBand = await countFills([{ ...upper, fillTo: undefined }, { ...lower, hidden: true }]);
    expect(hiddenPartner).toBe(noBand);
  });
});
