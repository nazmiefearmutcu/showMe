/**
 * Titlebar "Close pane" must be grid-aware. A single-tile free-form grid is the
 * only pane on screen, so the button must be disabled exactly like a lone
 * leaf; before the fix it stayed enabled and clicking it did nothing because
 * removeLeaf returns null for the last tile.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Titlebar } from "./Titlebar";
import { useAppStore } from "@/lib/store";
import { gridNode, gridTile, leaf, useWorkspace, type GridTile } from "@/lib/workspace";

vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(async () => undefined),
  listen: vi.fn(async () => () => undefined),
}));

beforeEach(() => {
  window.location.hash = "#/";
  useAppStore.setState({
    paletteOpen: false,
    sidebarVisible: false,
    functionIndex: [],
    sidecarStatus: "healthy",
  });
});

afterEach(() => cleanup());

function closeButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "Close pane" }) as HTMLButtonElement;
}

describe("Titlebar close-pane guard is grid-aware", () => {
  it("disables Close pane on a single-tile grid", () => {
    const tile: GridTile = gridTile("HOME", { x: 0, y: 0, w: 12, h: 8 });
    useWorkspace.setState({ tree: gridNode([tile]), focusedId: tile.id });
    render(<Titlebar />);
    expect(closeButton().disabled).toBe(true);
    expect(closeButton().getAttribute("aria-disabled")).toBe("true");
  });

  it("still disables Close pane on a lone leaf", () => {
    useWorkspace.setState({ tree: leaf("HOME"), focusedId: "HOME" });
    render(<Titlebar />);
    expect(closeButton().disabled).toBe(true);
  });

  it("enables Close pane on a grid with two or more tiles and closes the focused tile", () => {
    const a = gridTile("HOME", { x: 0, y: 0, w: 6, h: 8 });
    const b = gridTile("TOP", { x: 6, y: 0, w: 6, h: 8 });
    useWorkspace.setState({ tree: gridNode([a, b]), focusedId: a.id });
    render(<Titlebar />);
    const btn = closeButton();
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    const tree = useWorkspace.getState().tree;
    expect(tree.kind).toBe("grid");
    if (tree.kind !== "grid") throw new Error("expected grid");
    expect(tree.tiles.map((t) => t.id)).toEqual([b.id]);
  });
});
