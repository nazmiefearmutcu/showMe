import { describe, expect, it } from "vitest";
import {
  GRID_COLS,
  addWidget,
  columnWidth,
  compact,
  emptyLayout,
  findFreeSlot,
  isValidLayout,
  itemRect,
  layoutRows,
  moveByKeys,
  moveItem,
  normalize,
  pixelDeltaToCells,
  removeWidget,
  resizeItem,
  sanitizeLayout,
  type GridItem,
  type GridLayout,
} from "./layout-math";

function item(
  id: string,
  x: number,
  y: number,
  w: number,
  h: number,
  minW = 1,
  minH = 1,
): GridItem {
  return { id, kind: id, x, y, w, h, minW, minH };
}

function layoutOf(...items: GridItem[]): GridLayout {
  return { version: 1, items };
}

const byId = (layout: GridLayout, id: string): GridItem => {
  const found = layout.items.find((it) => it.id === id);
  if (!found) throw new Error(`missing ${id}`);
  return found;
};

describe("compact", () => {
  it("floats an item up into the free row above it", () => {
    const out = compact([item("a", 0, 0, 4, 2), item("b", 0, 5, 4, 2)]);
    expect(byId(layoutOf(...out), "b").y).toBe(2);
  });

  it("never moves items sideways", () => {
    const out = compact([item("a", 0, 0, 4, 2), item("b", 6, 5, 4, 2)]);
    expect(byId(layoutOf(...out), "b").x).toBe(6);
  });

  it("is idempotent", () => {
    const once = compact([
      item("a", 0, 0, 4, 2),
      item("b", 0, 5, 4, 2),
      item("c", 4, 9, 8, 2),
    ]);
    const twice = compact(once);
    expect(twice).toEqual(once);
  });

  it("returns items in the caller's order", () => {
    const out = compact([item("b", 0, 5, 4, 2), item("a", 0, 0, 4, 2)]);
    expect(out.map((it) => it.id)).toEqual(["b", "a"]);
  });
});

describe("moveItem", () => {
  it("moves an item and pushes overlapping items down", () => {
    const layout = layoutOf(item("a", 0, 0, 6, 3), item("b", 6, 0, 6, 3));
    const next = moveItem(layout, "a", 4, 0);
    expect(isValidLayout(next)).toBe(true);
    expect(byId(next, "a").x).toBe(4);
    expect(byId(next, "b").y).toBeGreaterThanOrEqual(3);
  });

  it("clamps the target inside the grid", () => {
    const next = moveItem(layoutOf(item("a", 0, 0, 4, 2)), "a", 99, -5);
    expect(byId(next, "a").x).toBe(GRID_COLS - 4);
    expect(byId(next, "a").y).toBe(0);
  });

  it("ignores unknown ids", () => {
    const layout = layoutOf(item("a", 0, 0, 4, 2));
    expect(moveItem(layout, "missing", 3, 3)).toBe(layout);
  });
});

describe("resizeItem", () => {
  it("respects minimum size and grid width", () => {
    const layout = layoutOf(item("a", 0, 0, 6, 4, 3, 2));
    const small = resizeItem(layout, "a", 1, 1);
    expect(byId(small, "a").w).toBe(3);
    expect(byId(small, "a").h).toBe(2);
    const wide = resizeItem(layout, "a", 40, 4);
    expect(byId(wide, "a").w).toBe(GRID_COLS);
  });

  it("pushes neighbours when growing into them", () => {
    const layout = layoutOf(item("a", 0, 0, 4, 2), item("b", 0, 2, 4, 2));
    const next = resizeItem(layout, "a", 4, 4);
    expect(isValidLayout(next)).toBe(true);
    expect(byId(next, "b").y).toBeGreaterThanOrEqual(4);
  });
});

describe("moveByKeys", () => {
  it("moves one cell per arrow press; the moved widget keeps its requested row", () => {
    const layout = layoutOf(item("a", 3, 3, 2, 2));
    expect(byId(moveByKeys(layout, "a", "ArrowRight"), "a").x).toBe(4);
    expect(byId(moveByKeys(layout, "a", "ArrowLeft"), "a").x).toBe(2);
    expect(byId(moveByKeys(layout, "a", "ArrowDown"), "a").y).toBe(4);
    const stacked = layoutOf(item("a", 0, 0, 4, 2), item("b", 0, 2, 4, 2));
    expect(byId(moveByKeys(stacked, "a", "ArrowDown"), "a").y).toBe(1);
  });

  it("stops at the top and left edges", () => {
    const layout = layoutOf(item("a", 0, 0, 2, 2));
    const up = moveByKeys(layout, "a", "ArrowUp");
    expect(byId(up, "a").y).toBe(0);
    expect(byId(moveByKeys(layout, "a", "ArrowLeft"), "a").x).toBe(0);
  });

  it("resizes with Shift plus an arrow", () => {
    const layout = layoutOf(item("a", 0, 0, 4, 3, 2, 2));
    const grown = moveByKeys(layout, "a", "ArrowRight", true);
    expect(byId(grown, "a").w).toBe(5);
    const shrunk = moveByKeys(layout, "a", "ArrowUp", true);
    expect(byId(shrunk, "a").h).toBe(2);
  });
});

describe("findFreeSlot / addWidget / removeWidget", () => {
  it("finds the first free slot scanning rows top-down", () => {
    const slot = findFreeSlot([item("a", 0, 0, 12, 2)], 4, 2);
    expect(slot).toEqual({ x: 0, y: 2 });
  });

  it("fills a gap on the same row before going lower", () => {
    const slot = findFreeSlot([item("a", 0, 0, 8, 2)], 4, 2);
    expect(slot).toEqual({ x: 8, y: 0 });
  });

  it("adds a widget at a free slot and ignores duplicate ids", () => {
    const base = layoutOf(item("a", 0, 0, 12, 2));
    const added = addWidget(base, "b", "b", { w: 4, h: 3, minW: 2, minH: 2 });
    expect(isValidLayout(added)).toBe(true);
    expect(byId(added, "b").y).toBe(2);
    expect(addWidget(added, "b", "b", { w: 4, h: 3 })).toBe(added);
  });

  it("removes a widget and compacts the rest upward", () => {
    const layout = layoutOf(item("a", 0, 0, 12, 2), item("b", 0, 2, 12, 2));
    const next = removeWidget(layout, "a");
    expect(next.items.map((it) => it.id)).toEqual(["b"]);
    expect(byId(next, "b").y).toBe(0);
  });

  it("returns the same layout when removing an unknown id", () => {
    const layout = emptyLayout();
    expect(removeWidget(layout, "nope")).toBe(layout);
  });
});

describe("normalize and rows", () => {
  it("resolves overlapping input into a valid layout", () => {
    const out = normalize([item("a", 0, 0, 6, 3), item("b", 2, 0, 6, 3)]);
    expect(isValidLayout({ version: 1, items: out })).toBe(true);
  });

  it("reports occupied rows", () => {
    expect(layoutRows(emptyLayout())).toBe(0);
    expect(layoutRows(layoutOf(item("a", 0, 0, 4, 5)))).toBe(5);
  });
});

describe("pixel math", () => {
  const m = { containerWidth: 1200, rowHeight: 40, gap: 8 };

  it("computes column width from the container", () => {
    expect(columnWidth(m)).toBeCloseTo((1200 - 8 * 11) / 12);
    expect(columnWidth({ containerWidth: 0, rowHeight: 40, gap: 8 })).toBe(0);
  });

  it("places an item by its grid cell", () => {
    const rect = itemRect(item("a", 2, 1, 3, 2), m);
    const cw = columnWidth(m);
    expect(rect.left).toBeCloseTo(2 * (cw + 8));
    expect(rect.top).toBe(1 * 48);
    expect(rect.width).toBeCloseTo(3 * cw + 2 * 8);
    expect(rect.height).toBe(2 * 40 + 8);
  });

  it("rounds pointer deltas to whole cells", () => {
    const cw = columnWidth(m) + 8;
    expect(pixelDeltaToCells(cw * 1.6, 48 * 0.4, m)).toEqual({ dx: 2, dy: 0 });
    expect(pixelDeltaToCells(10, 10, { containerWidth: 0, rowHeight: 40, gap: 8 })).toEqual(
      { dx: 0, dy: 0 },
    );
  });
});

describe("sanitizeLayout", () => {
  const kinds = new Set(["brief", "movers"]);

  it("rejects non-layout values", () => {
    expect(sanitizeLayout(null, kinds)).toBeNull();
    expect(sanitizeLayout("text", kinds)).toBeNull();
    expect(sanitizeLayout({ version: 2, items: [] }, kinds)).toBeNull();
    expect(sanitizeLayout({ version: 1, items: "x" }, kinds)).toBeNull();
  });

  it("drops unknown kinds, duplicate ids and malformed entries", () => {
    const out = sanitizeLayout(
      {
        version: 1,
        items: [
          { id: "brief", kind: "brief", x: 0, y: 0, w: 6, h: 4 },
          { id: "brief", kind: "brief", x: 6, y: 0, w: 6, h: 4 },
          { id: "evil", kind: "not-a-widget", x: 0, y: 0, w: 4, h: 4 },
          null,
          { id: "", kind: "movers", x: 0, y: 0, w: 4, h: 4 },
        ],
      },
      kinds,
    );
    expect(out?.items.map((it) => it.id)).toEqual(["brief"]);
  });

  it("clamps numeric fields into the grid", () => {
    const out = sanitizeLayout(
      { version: 1, items: [{ id: "movers", kind: "movers", x: 50, y: -3, w: 99, h: 0 }] },
      kinds,
    );
    const it0 = out?.items[0];
    expect(it0).toBeDefined();
    expect(it0 && it0.x + it0.w <= GRID_COLS).toBe(true);
    expect(it0 && it0.y >= 0).toBe(true);
    expect(it0 && it0.h >= 1).toBe(true);
    expect(out && isValidLayout(out)).toBe(true);
  });
});
