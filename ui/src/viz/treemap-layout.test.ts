import { describe, expect, it } from "vitest";
import {
  cleanNodes,
  flatTreemap,
  formatChange,
  groupedTreemap,
  hitTile,
  layoutTreemap,
  planTileLabel,
  squarify,
  truncateText,
  usableColorDomain,
  type Rect,
  type TreemapNode,
  type TreemapTile,
} from "./treemap-layout";

const BOX: Rect = { x: 0, y: 0, w: 300, h: 200 };

function area(r: Rect): number {
  return r.w * r.h;
}

function overlapArea(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

function inside(r: Rect, outer: Rect, eps = 1e-6): boolean {
  return (
    r.x >= outer.x - eps &&
    r.y >= outer.y - eps &&
    r.x + r.w <= outer.x + outer.w + eps &&
    r.y + r.h <= outer.y + outer.h + eps
  );
}

function aspect(r: Rect): number {
  const a = Math.max(r.w, r.h);
  const b = Math.min(r.w, r.h);
  return b > 0 ? a / b : Number.POSITIVE_INFINITY;
}

describe("squarify", () => {
  it("tiles the rectangle: areas proportional to value, no overlap, all inside", () => {
    const items = [
      { id: "a", value: 6 },
      { id: "b", value: 3 },
      { id: "c", value: 2 },
      { id: "d", value: 1 },
    ];
    const rects = squarify(items, BOX);
    expect(rects).toHaveLength(4);
    const sum = rects.reduce((acc, r) => acc + area(r.rect), 0);
    expect(sum).toBeCloseTo(area(BOX), 4);
    for (const r of rects) expect(inside(r.rect, BOX)).toBe(true);
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i];
        const b = rects[j];
        if (a && b) expect(overlapArea(a.rect, b.rect)).toBeLessThan(1e-6);
      }
    }
    const byId = new Map(rects.map((r) => [r.id, area(r.rect)]));
    expect(byId.get("a")).toBeCloseTo(area(BOX) * 0.5, 4);
    expect(byId.get("d")).toBeCloseTo(area(BOX) * (1 / 12), 4);
  });

  it("keeps aspect ratios reasonable for many equal items", () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ id: `i${i}`, value: 1 }));
    const rects = squarify(items, { x: 0, y: 0, w: 100, h: 100 });
    for (const r of rects) expect(aspect(r.rect)).toBeLessThanOrEqual(2.5);
  });

  it("drops non-positive and non-finite values without inventing tiles", () => {
    const rects = squarify(
      [
        { id: "ok", value: 5 },
        { id: "zero", value: 0 },
        { id: "neg", value: -3 },
        { id: "nan", value: Number.NaN },
        { id: "inf", value: Number.POSITIVE_INFINITY },
      ],
      BOX,
    );
    expect(rects.map((r) => r.id)).toEqual(["ok"]);
    expect(area(rects[0]?.rect ?? { x: 0, y: 0, w: 0, h: 0 })).toBeCloseTo(area(BOX), 4);
  });

  it("returns nothing for an empty or degenerate rectangle", () => {
    expect(squarify([{ id: "a", value: 1 }], { x: 0, y: 0, w: 0, h: 10 })).toEqual([]);
    expect(squarify([], BOX)).toEqual([]);
  });
});

describe("cleanNodes", () => {
  it("counts unsizeable nodes and normalises the optional fields", () => {
    const nodes: TreemapNode[] = [
      { id: "a", label: "A", value: 10, change: 0.01, group: "Tech" },
      { id: "b", label: "B", value: Number.NaN },
      { id: "c", label: "C", value: 4, change: Number.NaN, sublabel: "x" },
    ];
    const { items, dropped } = cleanNodes(nodes);
    expect(dropped).toBe(1);
    expect(items).toEqual([
      { id: "a", label: "A", sublabel: null, value: 10, change: 0.01, group: "Tech" },
      { id: "c", label: "C", sublabel: "x", value: 4, change: null, group: null },
    ]);
  });
});

describe("groupedTreemap", () => {
  const nodes: TreemapNode[] = [
    { id: "aapl", label: "AAPL", value: 40, change: 0.01, group: "Tech" },
    { id: "msft", label: "MSFT", value: 35, change: -0.004, group: "Tech" },
    { id: "xom", label: "XOM", value: 25, change: 0.02, group: "Energy" },
    { id: "cash", label: "Cash", value: 10 },
    { id: "bad", label: "Bad", value: 0, group: "Energy" },
  ];

  it("lays out named groups with header strips and keeps tiles inside their group", () => {
    const layout = groupedTreemap(nodes, BOX, 20);
    expect(layout.dropped).toBe(1);
    expect(layout.tiles).toHaveLength(4);
    expect(layout.total).toBe(110);
    const tech = layout.groups.find((g) => g.name === "Tech");
    const energy = layout.groups.find((g) => g.name === "Energy");
    expect(tech?.header?.h).toBe(20);
    expect(tech?.total).toBe(75);
    expect(energy?.total).toBe(25);
    // Ungrouped nodes form their own box with no header.
    const ungrouped = layout.groups.find((g) => g.name == null);
    expect(ungrouped?.header).toBeNull();
    expect(ungrouped?.total).toBe(10);
    for (const t of layout.tiles) {
      const g = layout.groups.find((gr) => (gr.name ?? null) === t.group);
      if (g) expect(inside(t.rect, g.rect)).toBe(true);
      if (g?.header) expect(overlapArea(t.rect, g.header)).toBeLessThan(1e-6);
    }
    const shares = layout.tiles.map((t: TreemapTile) => t.share);
    expect(shares.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
  });

  it("falls back to a flat layout when groups are not requested", () => {
    const flat = layoutTreemap(nodes, BOX, { groupHeaders: false });
    expect(flat.groups).toEqual([]);
    expect(flat.tiles).toHaveLength(4);
    expect(flat.dropped).toBe(1);
    const direct = flatTreemap(cleanNodes(nodes).items, BOX);
    expect(direct.tiles.map((t) => t.id).sort()).toEqual(["aapl", "cash", "msft", "xom"]);
  });
});

describe("planTileLabel", () => {
  it("draws nothing below the minimum tile size", () => {
    expect(planTileLabel({ x: 0, y: 0, w: 30, h: 40 }, "AAPL", "+1%")).toEqual({ label: null, detail: null });
    expect(planTileLabel({ x: 0, y: 0, w: 120, h: 12 }, "AAPL", "+1%")).toEqual({ label: null, detail: null });
  });

  it("truncates the label and adds the detail line only when there is room", () => {
    const small = planTileLabel({ x: 0, y: 0, w: 70, h: 24 }, "A very long holding name", "+1.00%");
    expect(small.label?.endsWith("…")).toBe(true);
    expect(small.detail).toBeNull();
    const roomy = planTileLabel({ x: 0, y: 0, w: 140, h: 80 }, "AAPL", "+1.00%");
    expect(roomy).toEqual({ label: "AAPL", detail: "+1.00%" });
  });
});

describe("colour and text helpers", () => {
  it("formats change values with sign, suffix and decimals", () => {
    expect(formatChange(0.0123)).toBe("+1.23%");
    expect(formatChange(-0.0005)).toBe("-0.05%");
    expect(formatChange(0)).toBe("0.00%");
    expect(formatChange(null)).toBe("—");
    expect(formatChange(Number.NaN)).toBe("—");
    expect(formatChange(1.5, { multiplier: 1, suffix: "x", decimals: 1 })).toBe("+1.5x");
  });

  it("falls back to the default colour domain for unusable input", () => {
    expect(usableColorDomain(undefined)).toBe(0.03);
    expect(usableColorDomain(0)).toBe(0.03);
    expect(usableColorDomain(-1)).toBe(0.03);
    expect(usableColorDomain(0.05)).toBe(0.05);
  });

  it("truncates text to the character budget", () => {
    expect(truncateText("ABC", 5)).toBe("ABC");
    expect(truncateText("ABCDEF", 4)).toBe("ABC…");
    expect(truncateText("ABC", 0)).toBe("");
  });

  it("hit-tests the top-most tile under a point", () => {
    const tiles = [
      { rect: { x: 0, y: 0, w: 10, h: 10 } },
      { rect: { x: 5, y: 5, w: 10, h: 10 } },
    ] as TreemapTile[];
    expect(hitTile(tiles, 7, 7)).toBe(1);
    expect(hitTile(tiles, 1, 1)).toBe(0);
    expect(hitTile(tiles, 50, 50)).toBe(-1);
  });
});

describe("layout integrity", () => {
  it("keeps a group named empty text apart from ungrouped nodes", () => {
    const layout = groupedTreemap(
      [
        { id: "a", label: "A", value: 10, group: "" },
        { id: "b", label: "B", value: 10 },
      ],
      BOX,
      20,
    );
    expect(layout.groups).toHaveLength(2);
    expect(layout.groups.filter((g) => g.name === "")).toHaveLength(1);
    expect(layout.groups.filter((g) => g.name == null)).toHaveLength(1);
    expect(layout.tiles.map((t) => t.id).sort()).toEqual(["a", "b"]);
  });

  it("gives every item its own tile even when ids repeat", () => {
    const layout = flatTreemap(
      [
        { id: "dup", label: "one", sublabel: null, value: 3, change: null, group: null },
        { id: "dup", label: "two", sublabel: null, value: 1, change: null, group: null },
      ],
      BOX,
    );
    expect(layout.tiles.map((t) => t.label).sort()).toEqual(["one", "two"]);
    expect(layout.tiles.reduce((acc, t) => acc + area(t.rect), 0)).toBeCloseTo(area(BOX), 4);
  });

  it("produces only finite rectangles for a mixed, uneven input", () => {
    const nodes: TreemapNode[] = Array.from({ length: 37 }, (_, i) => ({
      id: `n${i}`,
      label: `N${i}`,
      value: (i % 7) + 0.5,
      group: i % 3 === 0 ? undefined : `G${i % 4}`,
    }));
    const layout = groupedTreemap(nodes, { x: 0, y: 0, w: 640, h: 360 }, 20);
    expect(layout.tiles).toHaveLength(37);
    for (const t of layout.tiles) {
      for (const v of [t.rect.x, t.rect.y, t.rect.w, t.rect.h, t.share]) expect(Number.isFinite(v)).toBe(true);
      expect(t.rect.w).toBeGreaterThanOrEqual(0);
      expect(t.rect.h).toBeGreaterThanOrEqual(0);
    }
  });

  it("returns an empty layout rather than dividing by zero when nothing is sizeable", () => {
    const layout = groupedTreemap([{ id: "z", label: "Z", value: 0 }], BOX, 20);
    expect(layout.tiles).toEqual([]);
    expect(layout.groups).toEqual([]);
    expect(layout.total).toBe(0);
    expect(layout.dropped).toBe(1);
  });
});
