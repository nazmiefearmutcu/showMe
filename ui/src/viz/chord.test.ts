import { describe, expect, it } from "vitest";
import {
  TAU,
  arcVisible,
  chordLayout,
  flowValue,
  groupAt,
  groupLabel,
  layingOrder,
  normaliseAngle,
  pointInPolygon,
  polar,
  ribbonAt,
  ribbonSegments,
  segmentsPolygon,
  ribbonFill,
} from "./chord";

// Flows: 0→1 = 10, 1→0 = 4, 1→2 = 6, 2→1 = 2. Diagonal and nulls are not flows.
const M = [
  [null, 10, 0],
  [4, null, 6],
  [0, 2, 0],
];

describe("flow sanitising", () => {
  it("reads only finite positive off-diagonal values", () => {
    expect(flowValue([[5, 3], [Number.NaN, Number.POSITIVE_INFINITY]], 0, 0)).toBe(0);
    expect(flowValue([[5, 3], [-2, 4]], 0, 1)).toBe(3);
    expect(flowValue([[5, 3], [-2, 4]], 1, 0)).toBe(0);
    expect(flowValue([[null]], 0, 3)).toBe(0);
  });

  it("orders groups from a focus group first", () => {
    expect(layingOrder(4, null)).toEqual([0, 1, 2, 3]);
    expect(layingOrder(4, 2)).toEqual([2, 3, 0, 1]);
    expect(layingOrder(4, 9)).toEqual([0, 1, 2, 3]);
  });
});

describe("chordLayout", () => {
  it("returns nothing for an empty matrix", () => {
    expect(chordLayout([])).toEqual({ groups: [], ribbons: [], total: 0 });
  });

  it("sums outflow and inflow per group and the total flow once", () => {
    const layout = chordLayout(M, 0);
    expect(layout.groups[0]).toMatchObject({ out: 10, in: 4, total: 14 });
    expect(layout.groups[1]).toMatchObject({ out: 10, in: 12, total: 22 });
    expect(layout.groups[2]).toMatchObject({ out: 2, in: 6, total: 8 });
    expect(layout.total).toBe(22);
  });

  it("sizes arcs in proportion to group totals and fills the ring", () => {
    const layout = chordLayout(M, 0);
    const span = (i: number) => layout.groups[i].end - layout.groups[i].start;
    expect(span(0)).toBeCloseTo((TAU * 14) / 44, 9);
    expect(span(1)).toBeCloseTo((TAU * 22) / 44, 9);
    expect(span(2)).toBeCloseTo((TAU * 8) / 44, 9);
    expect(layout.groups[2].end).toBeCloseTo(TAU, 9);
  });

  it("leaves a gap of padAngle between consecutive groups", () => {
    const pad = 0.05;
    const layout = chordLayout(M, pad);
    expect(layout.groups[1].start - layout.groups[0].end).toBeCloseTo(pad, 9);
    expect(layout.groups[2].end + pad).toBeCloseTo(TAU, 9);
  });

  it("creates one ribbon per positive directed flow, largest first", () => {
    const layout = chordLayout(M, 0);
    expect(layout.ribbons.map((r) => [r.from, r.to, r.value])).toEqual([
      [0, 1, 10],
      [1, 2, 6],
      [1, 0, 4],
      [2, 1, 2],
    ]);
  });

  it("gives each ribbon source and target slots of the flow's size", () => {
    const layout = chordLayout(M, 0);
    const k = TAU / 44;
    for (const r of layout.ribbons) {
      expect(r.source.end - r.source.start).toBeCloseTo(r.value * k, 9);
      expect(r.target.end - r.target.start).toBeCloseTo(r.value * k, 9);
      const g = layout.groups[r.from];
      expect(r.source.start).toBeGreaterThanOrEqual(g.start - 1e-9);
      expect(r.source.end).toBeLessThanOrEqual(g.end + 1e-9);
      const t = layout.groups[r.to];
      expect(r.target.start).toBeGreaterThanOrEqual(t.start - 1e-9);
      expect(r.target.end).toBeLessThanOrEqual(t.end + 1e-9);
    }
  });

  it("starts the focus group at 12 o'clock", () => {
    const layout = chordLayout(M, 0.02, 1);
    expect(layout.groups[1].start).toBeCloseTo(0, 9);
    expect(layout.groups[1].index).toBe(1);
  });

  it("stays finite with no data, drawing no ribbons", () => {
    const layout = chordLayout([
      [null, null],
      [null, null],
    ]);
    expect(layout.ribbons).toEqual([]);
    expect(layout.total).toBe(0);
    for (const g of layout.groups) {
      expect(Number.isFinite(g.start)).toBe(true);
      expect(Number.isFinite(g.end)).toBe(true);
      expect(g.end - g.start).toBe(0);
    }
  });
});

describe("geometry", () => {
  it("maps d3 angles to screen points (0 is up, clockwise)", () => {
    const up = polar(10, 0);
    const right = polar(10, Math.PI / 2);
    expect(up.x).toBeCloseTo(0, 9);
    expect(up.y).toBeCloseTo(-10, 9);
    expect(right.x).toBeCloseTo(10, 9);
    expect(right.y).toBeCloseTo(0, 9);
  });

  it("normalises angles into [0, TAU)", () => {
    expect(normaliseAngle(-0.5)).toBeCloseTo(TAU - 0.5, 9);
    expect(normaliseAngle(TAU + 1)).toBeCloseTo(1, 9);
  });

  it("builds a five-segment ribbon outline that closes on its start", () => {
    const layout = chordLayout(M, 0);
    const segs = ribbonSegments(layout.ribbons[0], 100);
    expect(segs.map((s) => s.kind)).toEqual(["move", "arc", "quad", "arc", "quad"]);
    const poly = segmentsPolygon(segs, 8);
    expect(poly.length).toBeGreaterThan(20);
    expect(poly.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
  });

  it("finds the group under a point in the ring, and nothing outside it", () => {
    const layout = chordLayout(M, 0);
    const mid0 = (layout.groups[0].start + layout.groups[0].end) / 2;
    const p = polar(90, mid0);
    expect(groupAt(layout, p.x, p.y, 80, 100)).toBe(0);
    expect(groupAt(layout, 0, 0, 80, 100)).toBe(-1);
    expect(groupAt(layout, 500, 500, 80, 100)).toBe(-1);
  });

  it("tests points against polygons with even-odd ray casting", () => {
    const square = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
    ];
    expect(pointInPolygon(5, 5, square)).toBe(true);
    expect(pointInPolygon(15, 5, square)).toBe(false);
    expect(pointInPolygon(-1, -1, square)).toBe(false);
  });

  it("reports no ribbon far from the ring", () => {
    const layout = chordLayout(M, 0);
    expect(ribbonAt(layout, 100, 1000, 1000)).toBe(-1);
  });

  it("places labels just outside the ring, rotated to read outward", () => {
    const right = groupLabel({ start: Math.PI / 2 - 0.1, end: Math.PI / 2 + 0.1 }, 120);
    expect(right.align).toBe("left");
    expect(right.rotation).toBeCloseTo(0, 9);
    expect(right.x).toBeCloseTo(120, 6);

    const left = groupLabel({ start: (3 * Math.PI) / 2 - 0.1, end: (3 * Math.PI) / 2 + 0.1 }, 120);
    expect(left.align).toBe("right");
    expect(left.rotation).toBeCloseTo(2 * Math.PI, 9);
  });

  it("hides arcs too small to carry a label", () => {
    expect(arcVisible({ start: 0, end: 0.001 }, 100)).toBe(false);
    expect(arcVisible({ start: 0, end: 0.2 }, 100)).toBe(true);
  });
});

describe("ribbonFill", () => {
  it("uses the default series colour when the caller gives none", () => {
    expect(ribbonFill(null, "#5aa9ff", true)).toBe("rgba(90, 169, 255, 0.5)");
    expect(ribbonFill(undefined, "#5aa9ff", true)).toBe("rgba(90, 169, 255, 0.5)");
  });

  it("uses the caller colour in place of the series colour", () => {
    expect(ribbonFill("#00ff00", "#5aa9ff", true)).toBe("rgba(0, 255, 0, 0.5)");
  });

  it("resolves a theme token for canvas, using its fallback when the token is not defined", () => {
    expect(ribbonFill("var(--positive, #10b981)", "#5aa9ff", true)).toBe("rgba(16, 185, 129, 0.5)");
  });

  it("dims ribbons that are not part of the hovered group", () => {
    expect(ribbonFill("#00ff00", "#5aa9ff", false)).toBe("rgba(0, 255, 0, 0.06)");
  });
});
