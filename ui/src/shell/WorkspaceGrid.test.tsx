import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import {
  gridNode,
  gridTile,
  leaf,
  useWorkspace,
  type GridNode,
  type GridTile,
} from "@/lib/workspace";
import { WorkspaceGrid, gestureGeometry, gridContentWidth } from "./WorkspaceGrid";

function sampleGrid(): GridNode {
  return gridNode([
    gridTile("GP", { x: 0, y: 0, w: 6, h: 4, minW: 3, minH: 3 }),
    gridTile("TOP", { x: 6, y: 0, w: 6, h: 4, minW: 3, minH: 3 }),
    gridTile("NI", { x: 0, y: 4, w: 4, h: 3, minW: 2, minH: 2 }),
  ]);
}

function tileEl(code: string): HTMLElement {
  const bar = screen.getByRole("button", { name: new RegExp(`^Move ${code} tile`) });
  const el = bar.closest<HTMLElement>("[data-testid='ws-grid-tile']");
  if (!el) throw new Error(`no tile for ${code}`);
  return el;
}

function currentTile(id: string): GridTile {
  const tree = useWorkspace.getState().tree;
  if (tree.kind !== "grid") throw new Error("expected grid");
  const t = tree.tiles.find((x) => x.id === id);
  if (!t) throw new Error("tile missing");
  return t;
}

describe("WorkspaceGrid", () => {
  let grid: GridNode;

  beforeEach(() => {
    grid = sampleGrid();
    useWorkspace.setState({ tree: grid, focusedId: grid.tiles[0].id });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useWorkspace.setState({ tree: leaf("HOME"), focusedId: "" });
  });

  // Mirrors Workspace.tsx: the grid node comes from the store, so every store update re-renders it.
  function Harness() {
    const tree = useWorkspace((s) => s.tree);
    if (tree.kind !== "grid") throw new Error("expected grid");
    return (
      <WorkspaceGrid
        node={tree}
        renderTile={(tile) => <span>{`body ${tile.code}`}</span>}
      />
    );
  }

  function renderGrid(): void {
    render(<Harness />);
  }

  it("places each tile on its cells and renders its body", () => {
    renderGrid();
    const gp = tileEl("GP");
    expect(gp.style.gridColumn).toBe("1 / span 6");
    expect(gp.style.gridRow).toBe("1 / span 4");
    expect(within(gp).getByText("body GP")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Free-form tile grid" })).toBeTruthy();
  });

  it("moves a tile one cell with the arrow keys and commits to the store", () => {
    renderGrid();
    const bar = screen.getByRole("button", { name: /^Move GP tile/ });
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    expect(currentTile(grid.tiles[0].id).x).toBe(1);
    fireEvent.keyDown(bar, { key: "ArrowDown" });
    expect(currentTile(grid.tiles[0].id).y).toBe(1);
  });

  it("resizes with Shift plus arrow and never below the tile minimum", () => {
    renderGrid();
    const bar = screen.getByRole("button", { name: /^Move NI tile/ });
    fireEvent.keyDown(bar, { key: "ArrowLeft", shiftKey: true });
    expect(currentTile(grid.tiles[2].id).w).toBe(3);
    fireEvent.keyDown(bar, { key: "ArrowLeft", shiftKey: true });
    expect(currentTile(grid.tiles[2].id).w).toBe(2);
    fireEvent.keyDown(bar, { key: "ArrowLeft", shiftKey: true });
    expect(currentTile(grid.tiles[2].id).w).toBe(2);
  });

  it("resizes from the corner handle with the keyboard", () => {
    renderGrid();
    const handle = screen.getByRole("button", { name: "Resize TOP tile" });
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(currentTile(grid.tiles[1].id).h).toBe(5);
  });

  it("pushes a neighbour aside when a tile is moved onto it", () => {
    renderGrid();
    const bar = screen.getByRole("button", { name: /^Move NI tile/ });
    // Move NI (0,4) up onto GP's row, then right onto GP's cells.
    fireEvent.keyDown(bar, { key: "ArrowUp" });
    fireEvent.keyDown(bar, { key: "ArrowUp" });
    fireEvent.keyDown(bar, { key: "ArrowUp" });
    fireEvent.keyDown(bar, { key: "ArrowUp" });
    const ni = currentTile(grid.tiles[2].id);
    expect(ni.y).toBe(0);
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    const gp = currentTile(grid.tiles[0].id);
    const nowNi = currentTile(grid.tiles[2].id);
    const overlap =
      nowNi.x < gp.x + gp.w &&
      gp.x < nowNi.x + nowNi.w &&
      nowNi.y < gp.y + gp.h &&
      gp.y < nowNi.y + nowNi.h;
    expect(overlap).toBe(false);
  });

  it("drags a tile with the pointer and commits on release", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    renderGrid();
    const bar = screen.getByRole("button", { name: /^Move GP tile/ });
    // Cell area is 1200 - 2*8 padding = 1184 px; column step is (1184 - 11*8)/12 + 8 = 99.33 px; drag 2 columns right.
    fireEvent.pointerDown(bar, { button: 0, clientX: 0, clientY: 0, pointerId: 1 });
    fireEvent.pointerMove(bar, { clientX: 190, clientY: 0, pointerId: 1 });
    // Preview only: the store is not changed until release.
    expect(currentTile(grid.tiles[0].id).x).toBe(0);
    expect(tileEl("GP").getAttribute("data-x")).toBe("2");
    fireEvent.pointerUp(bar, { clientX: 190, clientY: 0, pointerId: 1 });
    expect(currentTile(grid.tiles[0].id).x).toBe(2);
  });

  it("converts pointer px to cells on the padding-free cell area", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    renderGrid();
    const bar = screen.getByRole("button", { name: /^Move GP tile/ });
    // 150 px is 1.51 columns on the 1184 px cell area (rounds to 2) but 1.49 columns on the
    // padded 1200 px box (would round to 1). The move must follow the cell area.
    fireEvent.pointerDown(bar, { button: 0, clientX: 0, clientY: 0, pointerId: 1 });
    fireEvent.pointerMove(bar, { clientX: 150, clientY: 0, pointerId: 1 });
    expect(tileEl("GP").getAttribute("data-x")).toBe("2");
    fireEvent.pointerCancel(bar, { clientX: 150, clientY: 0, pointerId: 1 });
  });

  it("gridContentWidth removes the grid padding on both sides", () => {
    expect(gridContentWidth(1200)).toBe(1184);
    expect(gridContentWidth(4)).toBe(0);
  });

  it("Escape cancels a pointer drag in progress, so the release commits nothing", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    renderGrid();
    const bar = screen.getByRole("button", { name: /^Move GP tile/ });
    fireEvent.pointerDown(bar, { button: 0, clientX: 0, clientY: 0, pointerId: 1 });
    fireEvent.pointerMove(bar, { clientX: 400, clientY: 0, pointerId: 1 });
    fireEvent.keyDown(bar, { key: "Escape" });
    fireEvent.pointerUp(bar, { clientX: 400, clientY: 0, pointerId: 1 });
    expect(currentTile(grid.tiles[0].id).x).toBe(0);
    expect(currentTile(grid.tiles[0].id).y).toBe(0);
  });

  it("cancels a pointer drag without changing the store", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    renderGrid();
    const bar = screen.getByRole("button", { name: /^Move GP tile/ });
    fireEvent.pointerDown(bar, { button: 0, clientX: 0, clientY: 0, pointerId: 1 });
    fireEvent.pointerMove(bar, { clientX: 400, clientY: 0, pointerId: 1 });
    fireEvent.pointerCancel(bar, { clientX: 400, clientY: 0, pointerId: 1 });
    expect(currentTile(grid.tiles[0].id).x).toBe(0);
  });
});

describe("gestureGeometry", () => {
  const origin = { x: 2, y: 1, w: 4, h: 3, minW: 2, minH: 2 };

  it("clamps a move inside the grid and above the first row", () => {
    expect(gestureGeometry("move", origin, 50, 0).x).toBe(8);
    expect(gestureGeometry("move", origin, -50, -50)).toMatchObject({ x: 0, y: 0 });
  });

  it("clamps a resize to the minimum and to the right edge", () => {
    expect(gestureGeometry("resize", origin, -10, -10)).toMatchObject({ w: 2, h: 2 });
    expect(gestureGeometry("resize", origin, 50, 0).w).toBe(10);
  });
});
