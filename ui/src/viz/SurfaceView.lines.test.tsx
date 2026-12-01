import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SurfaceView } from "./SurfaceView";
import type { SurfaceData } from "./surface-math";

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const originalGetContext = HTMLCanvasElement.prototype.getContext;

beforeEach(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
  HTMLCanvasElement.prototype.getContext = (() =>
    null) as typeof HTMLCanvasElement.prototype.getContext;
});

afterEach(() => {
  cleanup();
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});

const GRID: SurfaceData = {
  x: [90, 100, 110],
  y: [30, 60],
  z: [
    [0.21, 0.2, null],
    [0.25, 0.23, 0.27],
  ],
  xLabel: "Strike",
  yLabel: "Expiry",
  zLabel: "Implied vol",
  yTickLabels: ["1M", "2M"],
  zFormat: { multiplier: 100, suffix: "%", decimals: 1 },
};

function hoverLines(): HTMLElement {
  const host = screen.getByRole("img", { name: /Lines of/ });
  fireEvent(
    host,
    new MouseEvent("pointermove", { bubbles: true, clientX: 8, clientY: 11 }),
  );
  return host;
}

describe("SurfaceView line crosshair", () => {
  it("lists one row per visible series at the hovered x", () => {
    render(<SurfaceView data={GRID} defaultView="lines" />);
    hoverLines();
    const tip = screen.getByRole("tooltip");
    expect(tip.querySelectorAll(".viz-tooltip__row")).toHaveLength(2);
    expect(within(tip).getByText("1M")).toBeInTheDocument();
    expect(within(tip).getByText("2M")).toBeInTheDocument();
  });

  it("drops a hidden series from the crosshair", () => {
    render(<SurfaceView data={GRID} defaultView="lines" />);
    const legend = screen.getByRole("list", { name: "Series" });
    fireEvent.click(within(legend).getByText("1M").closest("button") as HTMLElement);
    hoverLines();
    const tip = screen.getByRole("tooltip");
    expect(tip.querySelectorAll(".viz-tooltip__row")).toHaveLength(1);
    expect(within(tip).queryByText("1M")).toBeNull();
    expect(within(tip).getByText("2M")).toBeInTheDocument();
  });

  it("titles the crosshair with the shared x axis name", () => {
    render(<SurfaceView data={GRID} defaultView="lines" />);
    hoverLines();
    expect(screen.getByRole("tooltip").textContent).toMatch(/Strike: /);
  });
});
