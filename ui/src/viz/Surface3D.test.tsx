import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Surface3D, cellOfVertex, selectedVertex } from "./Surface3D.tsx";
import { prepareSurface, type SurfaceData } from "./surface-math";

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const originalGetContext = HTMLCanvasElement.prototype.getContext;

beforeEach(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
  /* jsdom has no 2D context: the paint callback is never called, which is what we want here. */
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
});

afterEach(() => {
  cleanup();
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});

const GOOD: SurfaceData = {
  x: [90, 100, 110],
  y: [30, 60],
  z: [
    [0.21, 0.19, 0.22],
    [0.25, 0.23, 0.27],
  ],
  xLabel: "Strike",
  yLabel: "Expiry (days)",
  zLabel: "Implied vol",
  zFormat: { multiplier: 100, suffix: "%", decimals: 1 },
};

describe("Surface3D frame", () => {
  it("renders the title, subtitle and provenance footer", () => {
    render(
      <Surface3D
        data={GOOD}
        title="SPX implied vol"
        subtitle="Surface"
        source="Options chain"
        asOf="2026-11-28"
        note="Mid prices"
        testId="vol-3d"
      />,
    );
    expect(screen.getByTestId("vol-3d")).toBeInTheDocument();
    expect(screen.getByText("SPX implied vol")).toBeInTheDocument();
    expect(screen.getByText("Surface")).toBeInTheDocument();
    expect(screen.getByText("Source: Options chain")).toBeInTheDocument();
    expect(screen.getByText("As of 2026-11-28")).toBeInTheDocument();
    expect(screen.getByText("Mid prices")).toBeInTheDocument();
  });

  it("names the surface in an accessible label and keeps the host focusable", () => {
    render(<Surface3D data={GOOD} />);
    const host = screen.getByRole("img", {
      name: /3D surface of Implied vol by Expiry \(days\) and Strike, 3 by 2 grid/,
    });
    expect(host).toHaveAttribute("tabindex", "0");
  });

  it("shows the z range on the colour bar in the grid's own units", () => {
    render(<Surface3D data={GOOD} />);
    expect(screen.getByText("27.0%")).toBeInTheDocument();
    expect(screen.getByText("19.0%")).toBeInTheDocument();
  });
});

describe("Surface3D empty states", () => {
  it("explains why nothing can be drawn and hides the canvas", () => {
    const data: SurfaceData = {
      ...GOOD,
      z: [
        [null, null, null],
        [null, null, null],
      ],
    };
    render(<Surface3D data={data} testId="vol-3d" />);
    expect(screen.getByRole("status")).toHaveTextContent(/No complete cell/);
    const canvas = screen.getByRole("img", { name: /3D surface:/ }).querySelector("canvas");
    expect(canvas).toHaveStyle({ display: "none" });
  });

  it("reports a shape mismatch rather than reading past the grid", () => {
    render(<Surface3D data={{ ...GOOD, z: [[0.2, 0.3]] }} />);
    expect(screen.getByRole("status")).toHaveTextContent(/Grid shape mismatch/);
  });

  it("uses emptyText in place of the computed reason", () => {
    render(<Surface3D data={{ ...GOOD, z: [] }} emptyText="No vol surface for SPX today" />);
    expect(screen.getByRole("status")).toHaveTextContent("No vol surface for SPX today");
  });
});

describe("Surface3D controls", () => {
  it("offers the four view presets and starts on the requested one", () => {
    render(<Surface3D data={GOOD} initialView="top" />);
    expect(screen.getByRole("radio", { name: "Top" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: "Iso" })).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByRole("radio", { name: "Side" }));
    expect(screen.getByRole("radio", { name: "Side" })).toHaveAttribute("aria-checked", "true");
  });

  it("toggles the wireframe", () => {
    render(<Surface3D data={GOOD} />);
    const wire = screen.getByRole("button", { name: "Wire" });
    expect(wire).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(wire);
    expect(wire).toHaveAttribute("aria-pressed", "true");
  });

  it("clears the preset when the view is moved by wheel and returns on the reset key", () => {
    render(<Surface3D data={GOOD} />);
    const host = screen.getByRole("img", { name: /3D surface of/ });
    fireEvent.wheel(host, { deltaY: -120 });
    expect(screen.getByRole("radio", { name: "Iso" })).toHaveAttribute("aria-checked", "false");
    fireEvent.keyDown(host, { key: "0" });
    expect(screen.getByRole("radio", { name: "Iso" })).toHaveAttribute("aria-checked", "true");
  });

  it("rotates with the arrow keys when focused", () => {
    render(<Surface3D data={GOOD} />);
    const host = screen.getByRole("img", { name: /3D surface of/ });
    fireEvent.keyDown(host, { key: "ArrowLeft" });
    expect(screen.getByRole("radio", { name: "Iso" })).toHaveAttribute("aria-checked", "false");
  });

  it("offers CSV and PNG only when an export name is given", () => {
    const { rerender } = render(<Surface3D data={GOOD} />);
    expect(screen.queryByRole("button", { name: "CSV" })).toBeNull();
    rerender(<Surface3D data={GOOD} exportName="SPX vol" />);
    expect(screen.getByRole("button", { name: "CSV" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "PNG" })).toBeInTheDocument();
  });

  it("hides the export buttons when nothing can be drawn", () => {
    render(<Surface3D data={{ ...GOOD, z: [] }} exportName="SPX vol" />);
    expect(screen.queryByRole("button", { name: "CSV" })).toBeNull();
  });
});

describe("Surface3D shared cell selection", () => {
  it("maps a picked grid cell to its vertex and ignores gaps and out-of-range cells", () => {
    const data: SurfaceData = {
      ...GOOD,
      z: [
        [0.21, null, 0.22],
        [0.25, 0.23, 0.27],
      ],
    };
    const model = prepareSurface(data);
    expect(selectedVertex(data, model, { iy: 1, ix: 2 })).toBe(1 * 3 + 2);
    expect(selectedVertex(data, model, { iy: 0, ix: 1 })).toBe(-1);
    expect(selectedVertex(data, model, { iy: 2, ix: 0 })).toBe(-1);
    expect(selectedVertex(data, model, { iy: 0, ix: -1 })).toBe(-1);
    expect(selectedVertex(data, model, { iy: 0.5, ix: 0 })).toBe(-1);
    expect(selectedVertex(data, model, null)).toBe(-1);
    expect(selectedVertex(data, null, { iy: 0, ix: 0 })).toBe(-1);
  });

  it("inverts the vertex numbering back to a grid cell", () => {
    expect(cellOfVertex(5, 3)).toEqual({ iy: 1, ix: 2 });
    expect(cellOfVertex(0, 3)).toEqual({ iy: 0, ix: 0 });
  });

  it("renders with a selected cell and a select handler without a paint context", () => {
    render(<Surface3D data={GOOD} selected={{ iy: 0, ix: 1 }} onSelect={() => {}} testId="sel-3d" />);
    expect(screen.getByTestId("sel-3d")).toBeInTheDocument();
  });
});
