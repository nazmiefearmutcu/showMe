import { beforeEach, describe, expect, it, vi } from "vitest";
import { listPaletteActions } from "./palette-actions";
import { gridNode, gridTile, leafCount, useWorkspace } from "./workspace";

function runClosePane(): void {
  const action = listPaletteActions().find((a) => a.id === "workspace.close-pane");
  expect(action).toBeDefined();
  action?.run();
}

beforeEach(() => {
  useWorkspace.getState().resetTo("HOME");
});

describe("palette: Close focused pane", () => {
  it("is a no-op on a lone leaf (the only pane stays)", () => {
    runClosePane();
    expect(leafCount(useWorkspace.getState().tree)).toBe(1);
  });

  it("is a no-op on a single-tile grid instead of silently breaking the tree", () => {
    const tile = gridTile("HOME", { x: 0, y: 0, w: 12, h: 8 });
    const tree = gridNode([tile]);
    useWorkspace.setState({ tree, focusedId: tile.id });
    const close = vi.spyOn(useWorkspace.getState(), "closeFocused");
    runClosePane();
    expect(close).not.toHaveBeenCalled();
    close.mockRestore();
    expect(useWorkspace.getState().tree).toBe(tree);
    expect(leafCount(useWorkspace.getState().tree)).toBe(1);
  });

  it("closes the focused tile on a two-tile grid", () => {
    const a = gridTile("HOME", { x: 0, y: 0, w: 6, h: 8 });
    const b = gridTile("TOP", { x: 6, y: 0, w: 6, h: 8 });
    useWorkspace.setState({ tree: gridNode([a, b]), focusedId: a.id });
    runClosePane();
    expect(leafCount(useWorkspace.getState().tree)).toBe(1);
  });
});
