import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { WidgetGrid } from "./WidgetGrid";

function setNarrow(matches: boolean): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: matches && query === "(max-width: 640px)",
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

describe("WidgetGrid at phone width", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    // Remove the stub so other suites see the default (no matchMedia in jsdom).
    delete (window as unknown as { matchMedia?: unknown }).matchMedia;
    vi.restoreAllMocks();
  });

  it("stacks widgets full width in layout order and says so", () => {
    setNarrow(true);
    render(<WidgetGrid scope="alice" />);
    const canvas = screen.getByTestId("grid-canvas");
    expect(canvas).toHaveAttribute("data-narrow", "true");
    expect(canvas.className).toContain("wx-grid__canvas--stacked");
    expect(canvas.style.height).toBe("");
    expect(screen.getByTestId("grid-narrow-note")).toBeInTheDocument();
    const widgets = Array.from(canvas.querySelectorAll<HTMLElement>("[data-testid^='grid-widget-']"));
    expect(widgets.length).toBeGreaterThan(0);
    const ys = widgets.map((w) => Number(w.getAttribute("data-y")));
    expect(ys).toEqual([...ys].sort((a, b) => a - b));
    for (const w of widgets) {
      expect(w.style.left).toBe("");
      expect(w.className).toContain("wx-grid__widget--stacked");
    }
  });

  it("is read-only at phone width: no Customize toggle and no drag or resize handles", () => {
    setNarrow(true);
    render(<WidgetGrid scope="alice" />);
    expect(screen.queryByTestId("grid-customize")).toBeNull();
    expect(screen.queryAllByTestId(/^grid-resize-/)).toHaveLength(0);
    expect(screen.queryAllByTestId(/^grid-remove-/)).toHaveLength(0);
  });

  it("leaves edit mode when the viewport narrows, so no Done button is stranded", () => {
    let listener: (() => void) | null = null;
    let matches = false;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        get matches() {
          return matches && query === "(max-width: 640px)";
        },
        media: query,
        onchange: null,
        addEventListener: (_: string, fn: () => void) => {
          listener = fn;
        },
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }),
    });
    render(<WidgetGrid scope="alice" />);
    fireEvent.click(screen.getByTestId("grid-customize"));
    expect(screen.getByTestId("grid-customize")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getAllByTestId(/^grid-resize-/).length).toBeGreaterThan(0);
    matches = true;
    act(() => listener?.());
    expect(screen.queryByTestId("grid-customize")).toBeNull();
    expect(screen.queryByText("Done")).toBeNull();
    expect(screen.queryAllByTestId(/^grid-resize-/)).toHaveLength(0);
  });

  it("keeps the twelve-column canvas and Customize above the phone breakpoint", () => {
    setNarrow(false);
    render(<WidgetGrid scope="alice" />);
    const canvas = screen.getByTestId("grid-canvas");
    expect(canvas).toHaveAttribute("data-narrow", "false");
    expect(screen.queryByTestId("grid-narrow-note")).toBeNull();
    fireEvent.click(screen.getByTestId("grid-customize"));
    expect(screen.getAllByTestId(/^grid-resize-/).length).toBeGreaterThan(0);
  });
});
