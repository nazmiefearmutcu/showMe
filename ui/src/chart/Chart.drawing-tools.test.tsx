/**
 * Chart shell — milestone 4 interaction contract: the full drawing menu, the
 * multi-anchor commit gesture, select / move / delete, the right-click chart
 * menu and the view toggles. jsdom has no canvas backend, so drawings are
 * observed through the persisted layout (the same store a reload restores).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { BarsResponse } from "./types";
import type { Drawing } from "./drawings";
import { LAYOUT_STORE_KEY } from "./chart-layout";

const bar = (i: number) => ({
  t: 1_700_000_000_000 + i * 60_000,
  o: 100 + i * 0.1,
  h: 100.5 + i * 0.1,
  l: 99.5 + i * 0.1,
  c: 100.2 + i * 0.1,
  v: 10 + i,
});

const payload: BarsResponse = {
  symbol: "BTCUSDT",
  interval: "1m",
  bars: Array.from({ length: 300 }, (_, i) => bar(i)),
  source: "binance",
  asOf: "2026-09-15T00:00:00Z",
};

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: vi.fn(async () => payload),
}));

vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);

import { Chart, type ChartProps } from "./Chart";

beforeEach(() => {
  cleanup();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
});

async function mountChart(props: Partial<ChartProps> = {}) {
  const { container } = render(<Chart symbol="BTCUSDT" height={400} {...props} />);
  const canvas = container.querySelector("canvas.sm-chart__canvas") as HTMLCanvasElement;
  await waitFor(() => expect(canvas.dataset.viewFrom).toBeTruthy());
  return canvas;
}

function savedDrawings(): Drawing[] {
  const raw = localStorage.getItem(LAYOUT_STORE_KEY);
  if (!raw) return [];
  return (JSON.parse(raw).BTCUSDT?.drawings ?? []) as Drawing[];
}

const click = (canvas: HTMLCanvasElement, x: number, y: number) => {
  fireEvent.pointerDown(canvas, { clientX: x, clientY: y, pointerId: 1, button: 0 });
  fireEvent.pointerUp(canvas, { clientX: x, clientY: y, pointerId: 1, button: 0 });
};

describe("drawing menu", () => {
  it("lists every tool and arms the one picked", async () => {
    await mountChart();
    fireEvent.click(screen.getByTestId("sm-chart-draw-menu"));
    for (const id of [
      "vline",
      "ray",
      "line",
      "hray",
      "hsegment",
      "channel",
      "parallel",
      "rect",
      "circle",
      "triangle",
      "note",
      "tag",
    ]) {
      expect(screen.getByTestId(`sm-chart-draw-item-${id}`)).toBeInTheDocument();
    }
    fireEvent.click(screen.getByTestId("sm-chart-draw-item-channel"));
    expect(screen.getByRole("img")).toHaveClass("is-drawing");
    expect(screen.getByTestId("sm-chart-tool-hint")).toHaveTextContent("Price channel");
    // the menu closes once a tool is armed
    expect(screen.queryByTestId("sm-chart-draw-item-ray")).toBeNull();
  });

  it("commits a three-anchor drawing only on the third click", async () => {
    const canvas = await mountChart();
    fireEvent.click(screen.getByTestId("sm-chart-draw-menu"));
    fireEvent.click(screen.getByTestId("sm-chart-draw-item-triangle"));
    click(canvas, 200, 150);
    click(canvas, 320, 220);
    expect(savedDrawings()).toHaveLength(0);
    click(canvas, 260, 100);
    await waitFor(() => expect(savedDrawings()).toHaveLength(1));
    const tri = savedDrawings()[0];
    expect(tri.kind).toBe("triangle");
    expect(tri.p1 && tri.p2 && tri.p3).toBeTruthy();
  });

  it("a note carries the text typed in the toolbar", async () => {
    const canvas = await mountChart();
    fireEvent.click(screen.getByTestId("sm-chart-draw-menu"));
    fireEvent.click(screen.getByTestId("sm-chart-draw-item-note"));
    fireEvent.change(screen.getByTestId("sm-chart-draw-text"), {
      target: { value: "FOMC" },
    });
    click(canvas, 300, 180);
    await waitFor(() => expect(savedDrawings()).toHaveLength(1));
    expect(savedDrawings()[0]).toMatchObject({ kind: "note", text: "FOMC" });
  });

  it("Esc and right-click both cancel the gesture in progress", async () => {
    const canvas = await mountChart();
    fireEvent.click(screen.getByTestId("sm-chart-draw-trend"));
    click(canvas, 200, 150);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("img")).not.toHaveClass("is-drawing");
    fireEvent.click(screen.getByTestId("sm-chart-draw-trend"));
    fireEvent.contextMenu(canvas, { clientX: 220, clientY: 160 });
    expect(screen.getByRole("img")).not.toHaveClass("is-drawing");
    expect(screen.queryByTestId("sm-chart-context-menu")).toBeNull();
    expect(savedDrawings()).toHaveLength(0);
  });
});

describe("select, move and delete", () => {
  async function withHline() {
    const canvas = await mountChart();
    fireEvent.click(screen.getByTestId("sm-chart-draw-hline"));
    click(canvas, 300, 180);
    await waitFor(() => expect(savedDrawings()).toHaveLength(1));
    fireEvent.click(screen.getByTestId("sm-chart-draw-hline")); // disarm
    return canvas;
  }

  it("a click on a drawing selects it instead of deleting it", async () => {
    const canvas = await withHline();
    click(canvas, 400, 180);
    expect(savedDrawings()).toHaveLength(1);
  });

  it("Delete removes the selected drawing", async () => {
    const canvas = await withHline();
    click(canvas, 400, 180);
    fireEvent.keyDown(canvas, { key: "Delete" });
    await waitFor(() => expect(savedDrawings()).toHaveLength(0));
  });

  it("dragging a selected drawing moves it without panning the chart", async () => {
    const canvas = await withHline();
    const before = savedDrawings()[0].price as number;
    const viewBefore = canvas.dataset.viewFrom;
    fireEvent.pointerDown(canvas, { clientX: 400, clientY: 180, pointerId: 2, button: 0 });
    fireEvent.pointerMove(canvas, { clientX: 460, clientY: 120, pointerId: 2 });
    fireEvent.pointerUp(canvas, { clientX: 460, clientY: 120, pointerId: 2 });
    await waitFor(() => expect(savedDrawings()[0].price).not.toBe(before));
    // y went up 60 px -> a higher price; the time window did not move
    expect(savedDrawings()[0].price as number).toBeGreaterThan(before);
    expect(canvas.dataset.viewFrom).toBe(viewBefore);
  });
});

describe("right-click chart menu", () => {
  it("adds a horizontal line at the cursor price and deletes a drawing under the cursor", async () => {
    const canvas = await mountChart();
    fireEvent.contextMenu(canvas, { clientX: 300, clientY: 200 });
    fireEvent.click(await screen.findByTestId("sm-chart-context-hline"));
    await waitFor(() => expect(savedDrawings()).toHaveLength(1));
    expect(screen.queryByTestId("sm-chart-context-menu")).toBeNull();

    fireEvent.contextMenu(canvas, { clientX: 500, clientY: 200 });
    fireEvent.click(await screen.findByTestId("sm-chart-context-delete"));
    await waitFor(() => expect(savedDrawings()).toHaveLength(0));
  });

  it("offers buy / sell at the cursor price only when the host wires it", async () => {
    const canvas = await mountChart();
    fireEvent.contextMenu(canvas, { clientX: 300, clientY: 200 });
    await screen.findByTestId("sm-chart-context-menu");
    expect(screen.queryByTestId("sm-chart-context-buy")).toBeNull();
    cleanup();

    const onTradeAtPrice = vi.fn();
    const wired = await mountChart({ onTradeAtPrice });
    fireEvent.contextMenu(wired, { clientX: 300, clientY: 200 });
    fireEvent.click(await screen.findByTestId("sm-chart-context-sell"));
    expect(onTradeAtPrice).toHaveBeenCalledTimes(1);
    expect(onTradeAtPrice.mock.calls[0][0]).toBe("sell");
    expect(Number.isFinite(onTradeAtPrice.mock.calls[0][1])).toBe(true);
  });
});

describe("view menu", () => {
  it("persists the last-price and high/low toggles and clears indicators", async () => {
    await mountChart();
    fireEvent.click(screen.getByTestId("sm-chart-view-menu"));
    const last = screen.getByTestId("sm-chart-toggle-last-price");
    expect(last).toHaveAttribute("aria-checked", "true");
    fireEvent.click(last);
    fireEvent.click(screen.getByTestId("sm-chart-toggle-high-low"));
    await waitFor(() => {
      const saved = JSON.parse(localStorage.getItem(LAYOUT_STORE_KEY) ?? "{}").BTCUSDT;
      expect(saved.showLastPrice).toBe(false);
      expect(saved.showHighLow).toBe(false);
    });
    expect(screen.getByTestId("sm-chart-clear-indicators")).toBeDisabled();
  });

  it("zoom buttons narrow / widen the visible window and Latest returns to the newest bar", async () => {
    const canvas = await mountChart();
    const span = () => Number(canvas.dataset.viewTo) - Number(canvas.dataset.viewFrom);
    const base = span();
    fireEvent.click(screen.getByTestId("sm-chart-zoom-in"));
    await waitFor(() => expect(span()).toBeLessThan(base));
    fireEvent.click(screen.getByTestId("sm-chart-zoom-out"));
    fireEvent.click(screen.getByTestId("sm-chart-zoom-out"));
    await waitFor(() => expect(span()).toBeGreaterThan(base));
    // pan into history, then jump back
    fireEvent.pointerDown(canvas, { clientX: 300, clientY: 150, pointerId: 5, button: 0 });
    fireEvent.pointerMove(canvas, { clientX: 600, clientY: 150, pointerId: 5 });
    fireEvent.pointerUp(canvas, { clientX: 600, clientY: 150, pointerId: 5 });
    await waitFor(() => expect(Number(canvas.dataset.viewTo)).toBeLessThan(299));
    fireEvent.click(screen.getByTestId("sm-chart-latest"));
    await waitFor(() => expect(Number(canvas.dataset.viewTo)).toBeCloseTo(299, 3));
  });
});
