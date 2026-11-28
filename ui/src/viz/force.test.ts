import { describe, expect, it } from "vitest";
import {
  DEFAULT_VIEW,
  boundsOf,
  clampZoom,
  createSim,
  hashSeed,
  layout,
  mulberry32,
  nodeAt,
  projection,
  step,
  toScreen,
  toWorld,
  weightRatio,
} from "./force";

const OPTS = { width: 1000, height: 700 };

const NODES = [
  { id: "AAPL", weight: 9 },
  { id: "VANG", weight: 6 },
  { id: "BLK", weight: 4 },
  { id: "STATE", weight: 2 },
  { id: "GS", weight: 1 },
];
const EDGES = [
  { source: "AAPL", target: "VANG", weight: 8 },
  { source: "AAPL", target: "BLK", weight: 2 },
  { source: "VANG", target: "STATE", weight: 4 },
  { source: "BLK", target: "GS" },
];

describe("seeded randomness", () => {
  it("hashes ids deterministically and differently", () => {
    expect(hashSeed("AAPL")).toBe(hashSeed("AAPL"));
    expect(hashSeed("AAPL")).not.toBe(hashSeed("MSFT"));
  });

  it("produces the same PRNG stream for the same seed, values in [0, 1)", () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    for (let i = 0; i < 200; i++) {
      const v = a();
      expect(v).toBe(b());
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});

describe("force layout", () => {
  it("is deterministic: the same input gives identical positions", () => {
    const one = layout(NODES, EDGES, OPTS);
    const two = layout(NODES, EDGES, OPTS);
    expect(one.nodes.map((n) => [n.x, n.y])).toEqual(two.nodes.map((n) => [n.x, n.y]));
  });

  it("keeps every coordinate finite and inside the canvas", () => {
    const sim = layout(NODES, EDGES, OPTS);
    for (const n of sim.nodes) {
      expect(Number.isFinite(n.x)).toBe(true);
      expect(Number.isFinite(n.y)).toBe(true);
      expect(n.x).toBeGreaterThanOrEqual(n.radius);
      expect(n.x).toBeLessThanOrEqual(OPTS.width - n.radius);
      expect(n.y).toBeGreaterThanOrEqual(n.radius);
      expect(n.y).toBeLessThanOrEqual(OPTS.height - n.radius);
    }
  });

  it("drops duplicate nodes, self-loops and edges to unknown nodes", () => {
    const sim = createSim(
      [{ id: "A", weight: 1 }, { id: "A", weight: 99 }, { id: "B" }],
      [
        { source: "A", target: "B" },
        { source: "A", target: "A" },
        { source: "A", target: "ZZZ" },
        { source: "ZZZ", target: "B" },
      ],
      OPTS,
    );
    expect(sim.nodes.map((n) => n.id)).toEqual(["A", "B"]);
    expect(sim.nodes[0].weight).toBe(1);
    expect(sim.links).toHaveLength(1);
    expect(sim.links[0].index).toBe(0);
  });

  it("pins the centre node at the middle of the layout and never moves it", () => {
    const sim = layout(NODES, EDGES, { ...OPTS, centerId: "AAPL" });
    const centre = sim.nodes[sim.centerIndex];
    expect(centre.id).toBe("AAPL");
    expect(centre.fixed).toBe(true);
    expect(centre.x).toBe(500);
    expect(centre.y).toBe(350);
  });

  it("ignores a centre id that matches no node", () => {
    const sim = createSim(NODES, EDGES, { ...OPTS, centerId: "NOPE" });
    expect(sim.centerIndex).toBe(-1);
    expect(sim.nodes.every((n) => !n.fixed)).toBe(true);
  });

  it("gives heavier edges shorter rest lengths", () => {
    const sim = createSim(NODES, EDGES, OPTS);
    const heavy = sim.links.find((l) => l.index === 0);
    const light = sim.links.find((l) => l.index === 1);
    expect(heavy?.length).toBeDefined();
    expect(light?.length).toBeDefined();
    expect(heavy?.length ?? Number.POSITIVE_INFINITY).toBeLessThan(light?.length ?? 0);
    expect(heavy?.weight).toBe(1);
  });

  it("sizes nodes by weight: heavier nodes are larger", () => {
    const sim = createSim(NODES, EDGES, OPTS);
    const byId = new Map(sim.nodes.map((n) => [n.id, n.radius]));
    expect(byId.get("AAPL") ?? 0).toBeGreaterThan(byId.get("GS") ?? Number.POSITIVE_INFINITY);
  });

  it("separates overlapping nodes instead of stacking them", () => {
    const sim = layout([{ id: "P" }, { id: "Q" }], [{ source: "P", target: "Q" }], OPTS);
    const [p, q] = sim.nodes;
    const d = Math.hypot(p.x - q.x, p.y - q.y);
    expect(d).toBeGreaterThan(p.radius + q.radius);
  });

  it("survives coincident starting positions without NaN", () => {
    const sim = createSim([{ id: "A" }, { id: "B" }], [], { width: 1, height: 1 });
    sim.nodes[1].x = sim.nodes[0].x;
    sim.nodes[1].y = sim.nodes[0].y;
    const energy = step(sim);
    expect(Number.isFinite(energy)).toBe(true);
    expect(sim.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
  });

  it("cools: kinetic energy falls to near zero and alpha decays", () => {
    const sim = createSim(NODES, EDGES, OPTS);
    let energy = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 400; i++) energy = step(sim);
    expect(energy).toBeLessThan(1e-3);
    expect(sim.alpha).toBeLessThan(0.01);
  });

  it("does nothing on an empty graph", () => {
    const sim = layout([], [], OPTS);
    expect(sim.nodes).toEqual([]);
    expect(step(sim)).toBe(0);
  });
});

describe("helpers", () => {
  it("weightRatio clamps and guards against empty maxima", () => {
    expect(weightRatio(5, 10)).toBe(0.5);
    expect(weightRatio(20, 10)).toBe(1);
    expect(weightRatio(5, 0)).toBe(0);
    expect(weightRatio(Number.NaN, 10)).toBe(0);
  });

  it("nodeAt returns the topmost node under the pointer, or -1", () => {
    const nodes = [
      { id: "a", x: 10, y: 10, vx: 0, vy: 0, radius: 5, weight: 0, fixed: false },
      { id: "b", x: 12, y: 10, vx: 0, vy: 0, radius: 5, weight: 0, fixed: false },
    ];
    expect(nodeAt(nodes, 11, 10)).toBe(1);
    expect(nodeAt(nodes, 100, 100)).toBe(-1);
    expect(nodeAt(nodes, 30, 10, 20)).toBe(1);
  });

  it("boundsOf widens centres by radius and handles empty input", () => {
    expect(boundsOf([])).toEqual({ x0: 0, y0: 0, x1: 1, y1: 1 });
    expect(boundsOf([{ x: 10, y: 20, radius: 3 }])).toEqual({ x0: 7, y0: 17, x1: 13, y1: 23 });
  });

  it("projection and toWorld are inverses, and zoom is clamped", () => {
    const bounds = { x0: 0, y0: 0, x1: 400, y1: 200 };
    const size = { width: 800, height: 600 };
    const view = { zoom: 2, panX: 15, panY: -8 };
    const p = projection(bounds, size, view);
    const s = toScreen(p, 123, 45);
    const w = toWorld(p, s.x, s.y);
    expect(w.x).toBeCloseTo(123, 6);
    expect(w.y).toBeCloseTo(45, 6);
    expect(projection(bounds, size, DEFAULT_VIEW).k).toBeGreaterThan(0);
    expect(clampZoom(1000)).toBe(8);
    expect(clampZoom(0.0001)).toBe(0.25);
    expect(clampZoom(Number.NaN)).toBe(1);
  });
});

describe("degenerate inputs", () => {
  it("falls back to a unit canvas when width or height is not finite", () => {
    const sim = createSim([{ id: "A" }, { id: "B" }], [{ source: "A", target: "B" }], {
      width: Number.NaN,
      height: Number.POSITIVE_INFINITY,
    });
    expect(sim.width).toBe(1);
    expect(sim.height).toBe(1);
    const settled = layout([{ id: "A" }, { id: "B" }], [{ source: "A", target: "B" }], {
      width: Number.NaN,
      height: 300,
    });
    expect(settled.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
  });
});
