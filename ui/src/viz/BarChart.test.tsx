import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BarChart, type BarChartProps } from "./BarChart";
import { downloadCsv } from "./export";

vi.mock("./export", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./export")>();
  return { ...actual, downloadCsv: vi.fn(() => true), downloadCanvasPng: vi.fn(() => true) };
});

const STRIKES = ["95", "100", "105"];

function host(): HTMLElement {
  const el = screen.getByRole("img");
  return el;
}

/** Give the host a real box so the canvas hook measures it (jsdom reports zeros). */
function sizeHost(width = 400, height = 220): void {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () =>
      ({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: width,
        bottom: height,
        width,
        height,
        toJSON: () => ({}),
      }) as DOMRect,
  );
}

function legendItem(label: string): HTMLElement {
  const items = within(screen.getByRole("list", { name: "Series" })).getAllByRole("listitem");
  const found = items.find((i) => i.textContent === label);
  if (!found) throw new Error(`no legend item ${label}`);
  return found;
}

function renderChart(props: Partial<BarChartProps> = {}) {
  const base: BarChartProps = {
    categories: STRIKES,
    series: [
      { id: "call", label: "Call OI", values: [10, 40, null] },
      { id: "put", label: "Put OI", values: [30, null, 5] },
    ],
    mode: "mirror",
    ...props,
  };
  return render(<BarChart {...base} />);
}

beforeEach(() => {
  // jsdom has no 2D context; the paint path is skipped, which is what we want to test around.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(downloadCsv).mockClear();
});

describe("BarChart frame", () => {
  it("renders title, subtitle, note and provenance footer", () => {
    renderChart({
      title: "OI by strike",
      subtitle: "Mirror",
      note: "Null strikes are gaps",
      source: "NSE",
      asOf: "2026-11-29",
      testId: "oi",
    });
    expect(screen.getByTestId("oi")).toBeTruthy();
    expect(screen.getByText("OI by strike")).toBeTruthy();
    expect(screen.getByText("Mirror")).toBeTruthy();
    expect(screen.getByText("Null strikes are gaps")).toBeTruthy();
    expect(screen.getByText("Source: NSE")).toBeTruthy();
    expect(screen.getByText("As of 2026-11-29")).toBeTruthy();
  });

  it("labels the plot as an image with mode, orientation and counts", () => {
    renderChart({ orientation: "horizontal" });
    expect(host().getAttribute("aria-label")).toBe("horizontal mirror bar chart, 3 categories, 2 series");
    expect(host().className).toContain("viz-host");
  });

  it("renders the controls slot", () => {
    renderChart({ controls: <button type="button">Range 1M</button> });
    expect(screen.getByRole("button", { name: "Range 1M" })).toBeTruthy();
  });
});

describe("BarChart legend", () => {
  it("lists one toggle per series and hides a series when clicked", () => {
    renderChart();
    const items = within(screen.getByRole("list", { name: "Series" })).getAllByRole("listitem");
    expect(items.map((i) => i.textContent)).toEqual(["Call OI", "Put OI"]);
    const call = legendItem("Call OI");
    expect(call.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(call);
    expect(call.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows an honest empty state when every series is hidden", () => {
    renderChart();
    fireEvent.click(legendItem("Call OI"));
    fireEvent.click(legendItem("Put OI"));
    expect(screen.getByRole("status").textContent).toBe("Every series is hidden. Show one from the legend.");
  });

  it("omits the legend for a single series", () => {
    renderChart({ series: [{ id: "only", label: "Only", values: [1, 2, 3] }], mode: "grouped" });
    expect(screen.queryByRole("list", { name: "Series" })).toBeNull();
  });
});

describe("BarChart honest empty states", () => {
  it("explains a chart with no categories", () => {
    renderChart({ categories: [] });
    expect(screen.getByRole("status").textContent).toBe("No categories to plot.");
  });

  it("explains a chart with no series", () => {
    renderChart({ series: [] });
    expect(screen.getByRole("status").textContent).toBe("No series to plot.");
  });

  it("explains a chart whose values are all missing", () => {
    renderChart({ series: [{ id: "a", label: "A", values: [null, Number.NaN, Number.POSITIVE_INFINITY] }] });
    expect(screen.getByRole("status").textContent).toBe("No finite values to plot: every value is missing.");
  });

  it("lets emptyText override the reason", () => {
    renderChart({ categories: [], emptyText: "Waiting for the chain" });
    expect(screen.getByRole("status").textContent).toBe("Waiting for the chain");
  });

  it("draws the canvas when there is data", () => {
    renderChart();
    expect(screen.queryByRole("status")).toBeNull();
    expect(host().querySelector("canvas")).not.toBeNull();
  });
});

describe("BarChart export", () => {
  it("shows no export buttons without exportName", () => {
    renderChart();
    expect(screen.queryByRole("button", { name: "CSV" })).toBeNull();
    expect(screen.queryByRole("button", { name: "PNG" })).toBeNull();
  });

  it("downloads the plotted series as CSV with provenance", () => {
    renderChart({ exportName: "OI Strikes", source: "NSE", asOf: "2026-11-29" });
    fireEvent.click(screen.getByRole("button", { name: "CSV" }));
    expect(downloadCsv).toHaveBeenCalledWith(
      "oi-strikes",
      ["category", "Call OI", "Put OI"],
      [
        ["95", 10, 30],
        ["100", 40, null],
        ["105", null, 5],
      ],
      { source: "NSE", asOf: "2026-11-29" },
    );
  });

  it("offers PNG export when exportName is set", () => {
    renderChart({ exportName: "oi" });
    expect(screen.getByRole("button", { name: "PNG" })).toBeTruthy();
  });
});

describe("BarChart interaction", () => {
  it("hover shows a tooltip with every series at that category and click selects it", () => {
    sizeHost(400, 220);
    const onSelect = vi.fn();
    renderChart({ onSelectCategory: onSelect });
    const el = host();
    // Vertical plot: x 56..392, 3 bands of ~112px; the middle band centre is ~224.
    fireEvent.pointerMove(el, { clientX: 224, clientY: 60 });
    const tip = screen.getByRole("tooltip");
    expect(tip.textContent).toContain("100");
    expect(tip.textContent).toContain("Call OI");
    expect(tip.textContent).toContain("40");
    expect(tip.textContent).toContain("Put OI");
    expect(tip.textContent).toContain("—");
    fireEvent.click(el);
    expect(onSelect).toHaveBeenCalledWith(1);
  });

  it("hides the tooltip when the pointer leaves the plot", () => {
    sizeHost(400, 220);
    renderChart();
    fireEvent.pointerMove(host(), { clientX: 224, clientY: 60 });
    expect(screen.queryByRole("tooltip")).not.toBeNull();
    fireEvent.pointerLeave(host());
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("does not hover from a pointer in the value gutter", () => {
    sizeHost(400, 220);
    renderChart();
    fireEvent.pointerMove(host(), { clientX: 10, clientY: 60 });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});

describe("BarChart robustness", () => {
  it("renders horizontal, stacked, diverging and grouped modes without crashing", () => {
    const modes = ["grouped", "stacked", "diverging"] as const;
    for (const mode of modes) {
      const { unmount } = renderChart({ mode, series: [{ id: "x", label: "X", values: [1, -2, 3] }] });
      expect(host().getAttribute("aria-label")).toContain(mode);
      unmount();
    }
    renderChart({ orientation: "horizontal", mode: "grouped" });
    expect(host().getAttribute("aria-label")).toContain("horizontal");
  });

  it("accepts markers, reference lines, a highlight and line overlays", () => {
    renderChart({
      mode: "grouped",
      series: [
        { id: "bars", label: "Bars", values: [1, 2, 3] },
        { id: "line", label: "Line", values: [0.1, null, 0.3], kind: "line", axis: "right" },
      ],
      markers: [
        { at: "100", label: "Max pain 100" },
        { at: 101.3, label: "Spot 101.3", color: "#ff0000" },
        { at: "Nope", label: "Ignored" },
      ],
      refLines: [{ value: 0, label: "Zero" }, { value: Number.NaN }],
      highlight: "105",
      showValues: "always",
      valueFormat: { suffix: "%", decimals: 1 },
    });
    expect(screen.getByRole("list", { name: "Series" })).toBeTruthy();
    expect(host().querySelector("canvas")).not.toBeNull();
  });

  it("keeps the frame and empty state working when categories are a single point", () => {
    renderChart({ categories: ["100"], series: [{ id: "a", label: "A", values: [7] }], mode: "grouped" });
    expect(screen.queryByRole("status")).toBeNull();
  });
});

interface DrawCall {
  fn: string;
  args: unknown[];
}

/** A 2D context that records draw calls, enough to test the paint path under jsdom. */
function recordingContext(): { ctx: CanvasRenderingContext2D; calls: DrawCall[] } {
  const calls: DrawCall[] = [];
  const state: Record<string, unknown> = {};
  const ctx = new Proxy(state, {
    get(target, prop) {
      if (typeof prop !== "string") return undefined;
      if (prop in target) return target[prop];
      if (prop === "measureText") return (text: string) => ({ width: text.length * 6 });
      return (...args: unknown[]) => {
        calls.push({ fn: prop, args });
      };
    },
    set(target, prop, value) {
      if (typeof prop === "string") target[prop] = value;
      return true;
    },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}

function bandRects(calls: DrawCall[]): { x: number; y: number; w: number; h: number }[] {
  return calls
    .filter((c) => c.fn === "fillRect")
    .map((c) => {
      const [x, y, w, h] = c.args as number[];
      return { x, y, w, h };
    });
}

describe("BarChart paint path", () => {
  const mirrorSeries = [
    { id: "call", label: "Call OI", values: [10, 40, null] },
    { id: "put", label: "Put OI", values: [30, Number.POSITIVE_INFINITY, 5] },
  ];

  function mockCanvas(ctx: CanvasRenderingContext2D): void {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      (() => ctx) as unknown as HTMLCanvasElement["getContext"],
    );
  }

  it("draws one rectangle per drawable bar and only finite coordinates", async () => {
    sizeHost(400, 220);
    const { ctx, calls } = recordingContext();
    mockCanvas(ctx);
    renderChart({ mode: "mirror", showValues: "never", series: mirrorSeries });
    await waitFor(() => expect(bandRects(calls).length).toBeGreaterThan(0));
    // Call 10, Call 40, Put 30 and Put 5 are drawable; the infinite value and the null are gaps.
    expect(bandRects(calls)).toHaveLength(4);
    for (const c of calls) {
      for (const a of c.args.flat()) {
        if (typeof a === "number") expect(Number.isFinite(a)).toBe(true);
      }
    }
    for (const r of bandRects(calls)) {
      expect(r.w).toBeGreaterThan(0);
      expect(r.h).toBeGreaterThanOrEqual(1);
    }
  });

  it("keeps the remaining mirror series on its side when the other is hidden", async () => {
    sizeHost(400, 220);
    const { ctx, calls } = recordingContext();
    mockCanvas(ctx);
    renderChart({ mode: "mirror", showValues: "never", series: mirrorSeries });
    await waitFor(() => expect(bandRects(calls).length).toBeGreaterThan(0));
    calls.length = 0;
    fireEvent.click(legendItem("Call OI"));
    await waitFor(() => expect(bandRects(calls)).toHaveLength(2));
    // Put is the only visible series. It keeps the upward side, so every bar rests on the zero baseline.
    const bottoms = new Set(bandRects(calls).map((r) => r.y + r.h));
    expect(bottoms.size).toBe(1);
  });

  it("draws one whisker stem per bar with an interval and skips missing ends", async () => {
    sizeHost(400, 220);
    const { ctx, calls } = recordingContext();
    mockCanvas(ctx);
    renderChart({
      mode: "grouped",
      showValues: "never",
      series: [
        {
          id: "coef",
          label: "OLS coefficient",
          values: [1, 2, 3],
          interval: { low: [0.5, 1.5, null], high: [1.5, 2.5, 3.5] },
        },
      ],
    });
    await waitFor(() => expect(bandRects(calls).length).toBeGreaterThan(0));
    // A stem is a moveTo followed by a lineTo on the same x (vertical bars). Caps are horizontal, so they are excluded.
    const stems: { x: number; span: number }[] = [];
    calls.forEach((c, i) => {
      const next = calls[i + 1];
      if (c.fn !== "moveTo" || !next || next.fn !== "lineTo") return;
      const [x0, y0] = c.args as number[];
      const [x1, y1] = next.args as number[];
      if (x0 === x1 && y0 !== y1) stems.push({ x: x0, span: Math.abs(y1 - y0) });
    });
    // Category 2 has no high end, so only two bars get a whisker.
    expect(stems).toHaveLength(2);
    for (const stem of stems) {
      expect(Number.isFinite(stem.x)).toBe(true);
      expect(stem.span).toBeGreaterThan(0);
    }
  });
});
