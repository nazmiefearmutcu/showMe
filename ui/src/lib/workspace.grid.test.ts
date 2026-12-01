import { beforeEach, describe, expect, it } from "vitest";
import {
  addGridTileInTree,
  broadcastSymbolToGroup,
  childrenOf,
  firstLeafId,
  gridContaining,
  gridNode,
  gridTile,
  gridTilesAfter,
  leaf,
  leafCount,
  MAX_GRID_TILES,
  moveGridTileInTree,
  removeLeaf,
  resizeGridTileInTree,
  sanitizeGridTiles,
  split,
  useWorkspace,
  type GridNode,
  type GridTile,
  type WorkspaceNode,
} from "./workspace";
import { isValidPersistedWorkspace } from "./workspace-persist";
import { loadBuiltinPreset } from "./builtinPresets";
import { buildWorkspaceFile, parseWorkspaceFile } from "./workspace-file";

function tilesOf(tree: WorkspaceNode): GridTile[] {
  if (tree.kind === "grid") return tree.tiles;
  throw new Error("expected a grid");
}

function geometry(t: GridTile): string {
  return `${t.x},${t.y},${t.w},${t.h}`;
}

function threeTileGrid(): GridNode {
  return gridNode([
    gridTile("GP", { x: 0, y: 0, w: 6, h: 4 }),
    gridTile("TOP", { x: 6, y: 0, w: 6, h: 4 }),
    gridTile("NI", { x: 0, y: 4, w: 4, h: 3 }),
  ]);
}

describe("grid tile cap", () => {
  it("refuses a tile past MAX_GRID_TILES and returns the grid unchanged", () => {
    const tiles = Array.from({ length: MAX_GRID_TILES }, (_, i) =>
      gridTile("GP", { x: i % 12, y: Math.floor(i / 12) * 1, w: 1, h: 1, minW: 1, minH: 1 }),
    );
    const full = gridNode(tiles);
    expect(tilesOf(full)).toHaveLength(MAX_GRID_TILES);
    const tree = split("h", [leaf("WATCH"), full]);
    const next = addGridTileInTree(tree, full.id, "TOP");
    expect(next.tileId).toBe("");
    expect(next.tree).toEqual(tree);
  });

  it("a nine-tile grid survives the workspace file round-trip", () => {
    const tiles = Array.from({ length: 9 }, (_, i) =>
      gridTile("GP", { x: (i % 3) * 4, y: Math.floor(i / 3) * 3, w: 4, h: 3 }),
    );
    const grid = gridNode(tiles);
    const layout = { tree: grid, focusedId: grid.tiles[0].id, savedAt: "2026-11-30T00:00:00.000Z" };
    const parsed = parseWorkspaceFile(
      JSON.stringify(buildWorkspaceFile("Nine", layout, new Date("2026-11-30T00:00:00.000Z"))),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(tilesOf(parsed.layout.tree)).toHaveLength(9);
  });
});

describe("grid tiles as leaves", () => {
  beforeEach(() => {
    useWorkspace.setState({ tree: leaf("HOME"), focusedId: "" });
  });

  it("builds a grid whose tiles carry leaf fields and geometry", () => {
    const grid = threeTileGrid();
    expect(grid.kind).toBe("grid");
    for (const t of grid.tiles) {
      expect(t.kind).toBe("leaf");
      expect(t.restoreKey).toMatch(/^r-/);
      expect(t.w).toBeGreaterThanOrEqual(t.minW);
      expect(t.h).toBeGreaterThanOrEqual(t.minH);
    }
  });

  it("treats tiles as children and finds the grid that holds a tile", () => {
    const grid = threeTileGrid();
    expect(childrenOf(grid)).toEqual(grid.tiles);
    expect(gridContaining(grid, grid.tiles[1].id)?.id).toBe(grid.id);
    expect(gridContaining(grid, "missing")).toBeNull();
    expect(firstLeafId(grid)).toBe(grid.tiles[0].id);
  });

  it("finds a grid tile through a split tree", () => {
    const grid = threeTileGrid();
    const tree = split("h", [leaf("WATCH"), grid]);
    expect(gridContaining(tree, grid.tiles[2].id)?.id).toBe(grid.id);
  });

  it("clamps, de-duplicates and compacts tiles on build", () => {
    const tiles = sanitizeGridTiles([
      gridTile("GP", { x: 0, y: 0, w: 6, h: 4 }),
      { ...gridTile("TOP", { x: 0, y: 0, w: 6, h: 4 }), x: 40, w: 99 },
    ]);
    for (const t of tiles) {
      expect(t.x + t.w).toBeLessThanOrEqual(12);
      expect(t.x).toBeGreaterThanOrEqual(0);
    }
    expect(tiles.length).toBe(2);
    const keys = new Set(tiles.map((t) => t.id));
    expect(keys.size).toBe(2);
  });
});

describe("move and resize with collision swap and compaction", () => {
  it("pushes the tile below an overlapping tile and compacts upward", () => {
    const grid = threeTileGrid();
    const tree = moveGridTileInTree(grid, grid.id, grid.tiles[0].id, 6, 0);
    const moved = tilesOf(tree).find((t) => t.id === grid.tiles[0].id) as GridTile;
    expect(moved.x).toBe(6);
    expect(moved.y).toBe(0);
    const displaced = tilesOf(tree).find((t) => t.id === grid.tiles[1].id) as GridTile;
    // The tile that was at (6,0) is no longer overlapping the moved tile.
    const overlap =
      moved.x < displaced.x + displaced.w &&
      displaced.x < moved.x + moved.w &&
      moved.y < displaced.y + displaced.h &&
      displaced.y < moved.y + moved.h;
    expect(overlap).toBe(false);
  });

  it("never moves a tile outside the 12 columns", () => {
    const grid = threeTileGrid();
    const tree = moveGridTileInTree(grid, grid.id, grid.tiles[0].id, 99, -4);
    const moved = tilesOf(tree).find((t) => t.id === grid.tiles[0].id) as GridTile;
    expect(moved.x + moved.w).toBeLessThanOrEqual(12);
    expect(moved.y).toBeGreaterThanOrEqual(0);
  });

  it("respects the minimum size on resize", () => {
    const grid = gridNode([gridTile("GP", { x: 0, y: 0, w: 6, h: 4, minW: 4, minH: 3 })]);
    const tree = resizeGridTileInTree(grid, grid.id, grid.tiles[0].id, 1, 1);
    const t = tilesOf(tree)[0];
    expect(t.w).toBe(4);
    expect(t.h).toBe(3);
  });

  it("keeps a resized tile inside the grid width", () => {
    const grid = threeTileGrid();
    const tree = resizeGridTileInTree(grid, grid.id, grid.tiles[1].id, 40, 4);
    const t = tilesOf(tree).find((x) => x.id === grid.tiles[1].id) as GridTile;
    expect(t.x + t.w).toBeLessThanOrEqual(12);
  });

  it("previews the same layout the store commits", () => {
    const grid = threeTileGrid();
    const op = { kind: "move" as const, tileId: grid.tiles[2].id, x: 6, y: 0 };
    const preview = gridTilesAfter(grid.tiles, op);
    const committed = tilesOf(moveGridTileInTree(grid, grid.id, op.tileId, op.x, op.y));
    expect(preview.map(geometry)).toEqual(committed.map(geometry));
  });

  it("leaves other grids in the tree alone", () => {
    const a = threeTileGrid();
    const b = threeTileGrid();
    const tree = split("v", [a, b]);
    const next = moveGridTileInTree(tree, a.id, a.tiles[0].id, 6, 4);
    const nextB = childrenOf(next)[1];
    expect(nextB).toEqual(b);
  });
});

describe("add and remove tiles", () => {
  it("adds a tile in the first free slot", () => {
    const grid = threeTileGrid();
    const { tree, tileId } = addGridTileInTree(grid, grid.id, "BMTX", "AAPL");
    const added = tilesOf(tree).find((t) => t.id === tileId) as GridTile;
    expect(added.code).toBe("BMTX");
    expect(added.symbol).toBe("AAPL");
    expect(added.x + added.w).toBeLessThanOrEqual(12);
    expect(tilesOf(tree).length).toBe(4);
  });

  it("closing the last tile of a grid removes the grid from the tree", () => {
    const grid = gridNode([gridTile("GP", { x: 0, y: 0, w: 12, h: 4 })]);
    const tree = split("h", [leaf("WATCH"), grid]);
    const next = removeLeaf(tree, grid.tiles[0].id);
    expect(next?.kind).toBe("leaf");
  });

  it("closing one tile compacts the remaining tiles upward", () => {
    const grid = threeTileGrid();
    const next = removeLeaf(grid, grid.tiles[0].id) as GridNode;
    expect(next.kind).toBe("grid");
    expect(next.tiles.length).toBe(2);
    for (const t of next.tiles) expect(t.y).toBeGreaterThanOrEqual(0);
  });
});

describe("link groups and symbols on tiles", () => {
  it("broadcasts a symbol to linked tiles in the same grid", () => {
    const grid = gridNode([
      { ...gridTile("GP", { x: 0, y: 0, w: 6, h: 4 }), linkGroup: "A" },
      { ...gridTile("DES", { x: 6, y: 0, w: 6, h: 4 }), linkGroup: "A" },
    ]);
    const next = broadcastSymbolToGroup(grid, "A", "msft", grid.tiles[0].id) as GridNode;
    expect(next.tiles[1].symbol).toBe("MSFT");
    expect(next.tiles[0].symbol).toBeUndefined();
  });
});

describe("persistence and validation", () => {
  beforeEach(() => {
    useWorkspace.setState({ tree: leaf("HOME"), focusedId: "" });
  });

  it("accepts a persisted tree that contains a grid", () => {
    const tree = split("h", [leaf("WATCH"), threeTileGrid()]);
    expect(
      isValidPersistedWorkspace({
        tree,
        focusedId: firstLeafId(tree),
        savedAt: new Date().toISOString(),
      }),
    ).toBe(true);
  });

  it("rejects a grid tile with non-numeric geometry", () => {
    const grid = threeTileGrid() as unknown as { tiles: Array<Record<string, unknown>> };
    grid.tiles[0].w = "wide";
    expect(
      isValidPersistedWorkspace({
        tree: grid,
        focusedId: "x",
        savedAt: new Date().toISOString(),
      }),
    ).toBe(false);
  });

  it("round-trips a grid through the workspace file format", () => {
    const grid = threeTileGrid();
    const layout = {
      tree: grid,
      focusedId: grid.tiles[0].id,
      savedAt: "2026-11-30T00:00:00.000Z",
    };
    const built = buildWorkspaceFile("Grid", layout, new Date("2026-11-30T00:00:00.000Z"));
    const parsed = parseWorkspaceFile(JSON.stringify(built));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.layout.tree.kind).toBe("grid");
    expect(tilesOf(parsed.layout.tree).map(geometry)).toEqual(grid.tiles.map(geometry));
  });

  it("store actions move, resize and add tiles and keep focus on an added tile", () => {
    const grid = threeTileGrid();
    useWorkspace.setState({ tree: grid, focusedId: grid.tiles[0].id });
    useWorkspace.getState().moveGridTile(grid.id, grid.tiles[2].id, 8, 0);
    const moved = tilesOf(useWorkspace.getState().tree).find(
      (t) => t.id === grid.tiles[2].id,
    ) as GridTile;
    expect(moved.x).toBe(8);
    useWorkspace.getState().resizeGridTile(grid.id, grid.tiles[2].id, 4, 3);
    const sized = tilesOf(useWorkspace.getState().tree).find(
      (t) => t.id === grid.tiles[2].id,
    ) as GridTile;
    expect(sized.w).toBe(4);
    useWorkspace.getState().addGridTile(grid.id, "CN");
    const tiles = tilesOf(useWorkspace.getState().tree);
    expect(tiles.length).toBe(4);
    expect(useWorkspace.getState().focusedId).toBe(tiles[3].id);
  });

  it("splitting a grid tile adds a tile to its grid instead of splitting the grid", () => {
    const grid = threeTileGrid();
    useWorkspace.setState({ tree: grid, focusedId: grid.tiles[0].id });
    useWorkspace.getState().splitFocused("h", { code: "QUOTE" });
    const tree = useWorkspace.getState().tree;
    expect(tree.kind).toBe("grid");
    expect(tilesOf(tree).length).toBe(4);
  });

  it("the free-form grid preset opens a grid with five tiles and no seeded data", () => {
    expect(loadBuiltinPreset("free-grid")).toBe(true);
    const tree = useWorkspace.getState().tree;
    expect(tree.kind).toBe("grid");
    const tiles = tilesOf(tree);
    expect(tiles.map((t) => t.code)).toEqual(["WEI", "WCRS", "GLCO", "TOP", "ECO"]);
    for (const t of tiles) expect(t.symbol).toBeUndefined();
  });
});

describe("pane count for the close button", () => {
  beforeEach(() => {
    useWorkspace.setState({ tree: leaf("HOME"), focusedId: "" });
  });

  it("counts a single grid tile as the only pane", () => {
    const tree = gridNode([gridTile("WEI", { x: 0, y: 0, w: 6, h: 4 })]);
    expect(leafCount(tree)).toBe(1);
    expect(leafCount(gridNode([
      gridTile("WEI", { x: 0, y: 0, w: 6, h: 4 }),
      gridTile("ECO", { x: 6, y: 0, w: 6, h: 4 }),
    ]))).toBe(2);
  });

  it("closing the last tile of a grid leaves the tree to the caller, never empty", () => {
    const tile = gridTile("WEI", { x: 0, y: 0, w: 6, h: 4 });
    const tree = gridNode([tile]);
    expect(removeLeaf(tree, tile.id)).toBeNull();
  });
});
