import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SurfaceData } from "@/viz";
import { PersistentSurfaceView } from "./PersistentSurfaceView";

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const originalGetContext = HTMLCanvasElement.prototype.getContext;
const KEY = "showme.test.surface-view";

beforeEach(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
  HTMLCanvasElement.prototype.getContext = (() =>
    null) as typeof HTMLCanvasElement.prototype.getContext;
  localStorage.removeItem(KEY);
});

afterEach(() => {
  cleanup();
  HTMLCanvasElement.prototype.getContext = originalGetContext;
  localStorage.removeItem(KEY);
});

const GRID: SurfaceData = {
  x: [90, 100],
  y: [30, 60],
  z: [
    [0.21, 0.2],
    [0.25, null],
  ],
  xLabel: "Strike",
  yLabel: "Expiry",
  zLabel: "IV",
  zFormat: { multiplier: 100, suffix: "%", decimals: 1 },
};

function activeView(): string | undefined {
  return screen
    .getByRole("radiogroup", { name: "Surface view" })
    .querySelector('[aria-checked="true"]')
    ?.textContent?.trim();
}

describe("PersistentSurfaceView", () => {
  it("starts on the initial view when nothing is stored", () => {
    render(<PersistentSurfaceView storageKey={KEY} data={GRID} />);
    expect(activeView()).toBe("Heat");
  });

  it("remembers the view the user picked and restores it on the next mount", () => {
    const first = render(<PersistentSurfaceView storageKey={KEY} data={GRID} />);
    fireEvent.click(within(first.container).getByRole("radio", { name: "Table" }));
    expect(activeView()).toBe("Table");
    expect(localStorage.getItem(KEY)).toBe("table");
    first.unmount();

    render(<PersistentSurfaceView storageKey={KEY} data={GRID} />);
    expect(activeView()).toBe("Table");
  });

  it("remembers a view moved to with the arrow keys, which fire no click", () => {
    const first = render(<PersistentSurfaceView storageKey={KEY} data={GRID} />);
    const group = within(first.container).getByRole("radiogroup", { name: "Surface view" });
    const table = within(group).getByRole("radio", { name: "Table" });
    const heat = within(group).getByRole("radio", { name: "Heat" });
    // The kit moves aria-checked on the arrow key before key-up; mirror that state here.
    heat.setAttribute("aria-checked", "false");
    table.setAttribute("aria-checked", "true");
    fireEvent.keyUp(table, { key: "ArrowRight" });
    expect(localStorage.getItem(KEY)).toBe("table");
    first.unmount();
  });

  it("ignores key presses that do not move the selection", () => {
    localStorage.setItem(KEY, "lines");
    const first = render(<PersistentSurfaceView storageKey={KEY} data={GRID} />);
    const group = within(first.container).getByRole("radiogroup", { name: "Surface view" });
    const table = within(group).getByRole("radio", { name: "Table" });
    table.setAttribute("aria-checked", "true");
    fireEvent.keyUp(table, { key: "a" });
    expect(localStorage.getItem(KEY)).toBe("lines");
    first.unmount();
  });

  it("never restores a view the surface does not offer and uses the first offered view", () => {
    localStorage.setItem(KEY, "3d");
    render(
      <PersistentSurfaceView storageKey={KEY} data={GRID} views={["heat", "table"]} />,
    );
    expect(activeView()).toBe("Heat");
    expect(screen.queryByRole("radio", { name: "3D" })).toBeNull();
  });

  it("ignores a stored value that is not a known view id", () => {
    localStorage.setItem(KEY, "bogus");
    render(<PersistentSurfaceView storageKey={KEY} data={GRID} initialView="lines" />);
    expect(activeView()).toBe("Lines");
  });

  it("shows the view warning only while the 3D view is the active one", () => {
    const first = render(
      <PersistentSurfaceView storageKey={KEY} data={GRID} viewWarning={<p>sparse badge</p>} />,
    );
    expect(first.queryByText("sparse badge")).toBeNull();
    fireEvent.click(within(first.container).getByRole("radio", { name: "3D" }));
    expect(first.getByText("sparse badge")).toBeTruthy();
    fireEvent.click(within(first.container).getByRole("radio", { name: "Table" }));
    expect(first.queryByText("sparse badge")).toBeNull();
    first.unmount();
  });
});
