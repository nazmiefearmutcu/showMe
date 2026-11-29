import { describe, expect, it } from "vitest";
import {
  BOX_EDGES,
  VIEW_PRESETS,
  axisCube,
  axisTicks,
  backCorner,
  buildQuads,
  clampCamera,
  formatAxisValue,
  formatPlain,
  formatSurfaceValue,
  layoutFor,
  lineSeries,
  nearestCorner,
  nearestPoint,
  pickQuad,
  prepareSurface,
  projectGrid,
  projectPoint,
  rampCss,
  rampGradient,
  rampIndex,
  sampleIndices,
  surfaceCsv,
  surfaceProblem,
  tickDecimals,
  usableCellCount,
  viewProblem,
  zRampIndex,
  type SurfaceData,
} from "./surface-math";
import { valueScale } from "./ticks";

function grid(z: (number | null)[][], extra: Partial<SurfaceData> = {}): SurfaceData {
  const rows = z.length;
  const cols = z[0]?.length ?? 0;
  return {
    x: Array.from({ length: cols }, (_, i) => i),
    y: Array.from({ length: rows }, (_, i) => i),
    z,
    xLabel: "Strike",
    yLabel: "Expiry",
    zLabel: "IV",
    ...extra,
  };
}

const FLAT_LAYOUT = { cx: 100, cy: 100, scale: 50 };

describe("surfaceProblem", () => {
  it("accepts a complete grid", () => {
    expect(
      surfaceProblem(
        grid([
          [1, 2],
          [3, 4],
        ]),
      ),
    ).toBeNull();
  });

  it("explains an empty grid and a grid of fewer than two values per axis", () => {
    expect(surfaceProblem({ ...grid([[1]]), x: [], y: [] })).toMatch(/No surface loaded/);
    expect(surfaceProblem(grid([[1]]))).toMatch(/at least two x and two y/);
  });

  it("reports a shape mismatch instead of reading past the grid", () => {
    const data = grid([[1, 2], [3]]);
    expect(surfaceProblem(data)).toMatch(/Grid shape mismatch/);
    expect(
      surfaceProblem({
        ...grid([
          [1, 2],
          [3, 4],
        ]),
        y: [0, 1, 2],
      }),
    ).toMatch(/Grid shape mismatch/);
  });

  it("says why nothing can be drawn when every 2 × 2 block has a gap", () => {
    const data = grid([
      [1, null],
      [null, 4],
    ]);
    expect(surfaceProblem(data)).toMatch(/No complete cell/);
  });
});

describe("usableCellCount", () => {
  it("counts only 2 × 2 blocks without any gap", () => {
    const corner = grid([
      [null, 2, 3],
      [4, 5, 6],
      [7, 8, 9],
    ]);
    expect(usableCellCount(corner)).toBe(3);
    const centre = grid([
      [1, 2, 3],
      [4, null, 6],
      [7, 8, 9],
    ]);
    expect(usableCellCount(centre)).toBe(0);
  });

  it("treats non-finite axis values as gaps too", () => {
    const data = {
      ...grid([
        [1, 2],
        [3, 4],
      ]),
      x: [0, Number.NaN],
    };
    expect(usableCellCount(data)).toBe(0);
  });
});

describe("prepareSurface", () => {
  it("normalises x, y and z into the unit cube and flags gaps", () => {
    const model = prepareSurface(
      grid([
        [0, 5],
        [null, 10],
      ]),
    );
    expect(model).not.toBeNull();
    if (!model) return;
    expect(model.bounds.z).toEqual({ min: 0, max: 10 });
    expect([model.cx[0], model.cx[1], model.cx[3]]).toEqual([-1, 1, 1]);
    expect(Array.from(model.cy.slice(0, 2))).toEqual([-1, 0]);
    expect(Array.from(model.valid)).toEqual([1, 1, 0, 1]);
    expect(Number.isNaN(model.zv[2])).toBe(true);
    expect(model.cy[2]).toBeNaN();
  });

  it("centres a flat domain instead of dividing by zero", () => {
    const model = prepareSurface(
      grid([
        [3, 3],
        [3, 3],
      ]),
    );
    expect(model?.cy[0]).toBe(0);
  });

  it("returns null when no value is finite", () => {
    expect(
      prepareSurface(
        grid([
          [null, null],
          [null, null],
        ]),
      ),
    ).toBeNull();
  });
});

describe("clampCamera", () => {
  it("keeps elevation and zoom inside the control ranges", () => {
    const c = clampCamera({ azimuth: 0, elevation: 9, zoom: 0.01 });
    expect(c.elevation).toBeCloseTo(1.55);
    expect(c.zoom).toBe(0.4);
    expect(clampCamera({ azimuth: 0, elevation: -1, zoom: 99 })).toMatchObject({ elevation: 0.05, zoom: 4 });
  });

  it("wraps azimuth into (-π, π] and survives NaN", () => {
    const wrapped = clampCamera({ azimuth: 3 * Math.PI, elevation: 0.5, zoom: 1 }).azimuth;
    expect(wrapped).toBeGreaterThan(-Math.PI - 1e-9);
    expect(wrapped).toBeLessThanOrEqual(Math.PI + 1e-9);
    expect(Math.abs(wrapped)).toBeCloseTo(Math.PI, 6);
    expect(clampCamera({ azimuth: Number.NaN, elevation: 0.5, zoom: 1 }).azimuth).toBe(0);
  });
});

describe("projection", () => {
  it("puts higher values above lower ones in every preset", () => {
    for (const cam of Object.values(VIEW_PRESETS)) {
      const hi = projectPoint(0, 1, 0, cam, FLAT_LAYOUT);
      const lo = projectPoint(0, -1, 0, cam, FLAT_LAYOUT);
      expect(hi.sy).toBeLessThan(lo.sy);
    }
  });

  it("shows the far side of the grid higher on screen in the top view", () => {
    const top = VIEW_PRESETS.top;
    const far = projectPoint(0, 0, 1, top, FLAT_LAYOUT);
    const near = projectPoint(0, 0, -1, top, FLAT_LAYOUT);
    expect(far.sy).toBeLessThan(near.sy);
  });

  it("marks missing vertices as NaN and projects the rest", () => {
    const model = prepareSurface(
      grid([
        [1, null],
        [3, 4],
      ]),
    );
    if (!model) throw new Error("expected a model");
    const proj = projectGrid(model, VIEW_PRESETS.iso, FLAT_LAYOUT);
    expect(Number.isNaN(proj.data[1 * 6])).toBe(true);
    expect(Number.isFinite(proj.data[0])).toBe(true);
    const again = projectGrid(model, VIEW_PRESETS.iso, FLAT_LAYOUT, proj);
    expect(again).toBe(proj);
  });

  it("derives layout from the box size and zoom", () => {
    const l = layoutFor(400, 300, { azimuth: 0, elevation: 0, zoom: 2 });
    expect(l.cx).toBeCloseTo(184);
    expect(l.cy).toBeCloseTo(156);
    expect(l.scale).toBeCloseTo(300 * 0.34 * 2);
  });
});

describe("buildQuads", () => {
  it("draws every complete 2 × 2 block and skips blocks touching a gap", () => {
    const model = prepareSurface(
      grid([
        [null, 2, 3],
        [4, 5, 6],
        [7, 8, 9],
      ]),
    );
    if (!model) throw new Error("expected a model");
    const proj = projectGrid(model, VIEW_PRESETS.iso, FLAT_LAYOUT);
    const quads = buildQuads(model, proj);
    expect(quads.count).toBe(3);
    for (let q = 0; q < quads.count; q++) {
      for (let e = 0; e < 4; e++) expect(model.valid[quads.verts[q * 4 + e]]).toBe(1);
    }
  });

  it("orders quads farthest first so nearer ones paint on top", () => {
    const model = prepareSurface(
      grid([
        [1, 1, 1],
        [1, 1, 1],
        [1, 1, 1],
      ]),
    );
    if (!model) throw new Error("expected a model");
    const quads = buildQuads(model, projectGrid(model, VIEW_PRESETS.iso, FLAT_LAYOUT));
    const depths = Array.from(quads.order.subarray(0, quads.count), (q) => quads.depth[q]);
    for (let k = 1; k < depths.length; k++) expect(depths[k - 1]).toBeGreaterThanOrEqual(depths[k]);
  });

  it("keeps shading inside the ambient-to-full range", () => {
    const values = [
      [0, 1, 4],
      [9, 2, 0],
      [3, 3, 7],
    ];
    const model = prepareSurface(grid(values));
    if (!model) throw new Error("expected a model");
    const quads = buildQuads(model, projectGrid(model, VIEW_PRESETS.iso, FLAT_LAYOUT));
    for (let q = 0; q < quads.count; q++) {
      expect(quads.shade[q]).toBeGreaterThanOrEqual(0.55 - 1e-9);
      expect(quads.shade[q]).toBeLessThanOrEqual(1 + 1e-9);
    }
  });

  it("samples large grids down to at most the cell budget and keeps the far edge", () => {
    const idx = sampleIndices(201, 120);
    expect(idx.length).toBeLessThanOrEqual(121);
    expect(idx[0]).toBe(0);
    expect(idx[idx.length - 1]).toBe(200);
    expect(sampleIndices(60)).toHaveLength(60);
  });

  it("skips a decimated block when a gap sits between its sampled corners", () => {
    const row = Array.from({ length: 201 }, (_, i) => (i === 1 ? null : i));
    const model = prepareSurface(grid([row, [...row]]));
    if (!model) throw new Error("expected a model");
    const quads = buildQuads(model, projectGrid(model, VIEW_PRESETS.iso, FLAT_LAYOUT));
    expect(quads.count).toBe(99);
  });
});

describe("picking", () => {
  it("finds the quad under a point and nothing outside the surface", () => {
    const model = prepareSurface(
      grid([
        [1, 2],
        [3, 4],
      ]),
    );
    if (!model) throw new Error("expected a model");
    const proj = projectGrid(model, VIEW_PRESETS.top, FLAT_LAYOUT);
    const quads = buildQuads(model, proj);
    const v = [0, 1, 2, 3].map((id) => ({ x: proj.data[id * 6], y: proj.data[id * 6 + 1] }));
    const cx = (v[0].x + v[1].x + v[2].x + v[3].x) / 4;
    const cy = (v[0].y + v[1].y + v[2].y + v[3].y) / 4;
    expect(pickQuad(quads, proj, cx, cy)).toBe(0);
    expect(pickQuad(quads, proj, -500, -500)).toBe(-1);
  });

  it("returns the corner closest to the pointer", () => {
    const model = prepareSurface(
      grid([
        [1, 2],
        [3, 4],
      ]),
    );
    if (!model) throw new Error("expected a model");
    const proj = projectGrid(model, VIEW_PRESETS.top, FLAT_LAYOUT);
    const quads = buildQuads(model, proj);
    const corner = 3;
    const vx = proj.data[corner * 6];
    const vy = proj.data[corner * 6 + 1];
    expect(nearestCorner(quads, proj, 0, vx + 0.5, vy + 0.5)).toBe(corner);
  });
});

describe("box and ticks", () => {
  it("has twelve edges, each changing exactly one coordinate", () => {
    expect(BOX_EDGES).toHaveLength(12);
    for (const [a, b] of BOX_EDGES) {
      const diff = Number(a[0] !== b[0]) + Number(a[1] !== b[1]) + Number(a[2] !== b[2]);
      expect(diff).toBe(1);
    }
  });

  it("picks the floor corner farthest from the viewer", () => {
    expect(backCorner(VIEW_PRESETS.iso)).toEqual({ x: 1, z: 1 });
  });

  it("maps data values onto the cube", () => {
    const bounds = { x: { min: 0, max: 10 }, y: { min: 0, max: 1 }, z: { min: 0, max: 1 } };
    expect(axisCube(0, bounds, "x")).toBe(-1);
    expect(axisCube(5, bounds, "x")).toBe(0);
    expect(axisCube(10, bounds, "x")).toBe(1);
  });

  it("uses nice numeric ticks inside the extent", () => {
    const data = grid([
      [0, 1],
      [2, 3],
    ]);
    const bounds = prepareSurface(data)?.bounds;
    if (!bounds) throw new Error("expected bounds");
    const ticks = axisTicks(data, bounds, "x", 5);
    expect(ticks).toHaveLength(6);
    expect(ticks[0]).toEqual({ value: 0, label: "0.0" });
    expect(ticks[5].value).toBeCloseTo(1, 9);
    expect(ticks[1].label).toBe("0.2");
  });

  it("uses labelled positions for categorical axes and drops non-finite values", () => {
    const data = grid(
      [
        [1, 2, 3],
        [4, 5, 6],
      ],
      { xTickLabels: ["Jan", "Feb", "Mar"] },
    );
    const bounds = prepareSurface(data)?.bounds;
    if (!bounds) throw new Error("expected bounds");
    expect(axisTicks(data, bounds, "x").map((t) => t.label)).toEqual(["Jan", "Feb", "Mar"]);
  });

  it("applies the z multiplier and suffix to tick labels", () => {
    const data = grid(
      [
        [0, 0.25],
        [0.5, 0.5],
      ],
      { zFormat: { multiplier: 100, suffix: "%" } },
    );
    const bounds = prepareSurface(data)?.bounds;
    if (!bounds) throw new Error("expected bounds");
    const labels = axisTicks(data, bounds, "z").map((t) => t.label);
    expect(labels[0]).toBe("0%");
    expect(labels.every((l) => l.endsWith("%"))).toBe(true);
  });
});

describe("colour ramp", () => {
  it("builds the ramp from the sequential colour and clamps its input", () => {
    expect(rampIndex(0)).toBe(0);
    expect(rampIndex(1)).toBe(255);
    expect(rampIndex(Number.NaN)).toBe(0);
    expect(rampIndex(4)).toBe(255);
    expect(rampCss(0)).toBe("rgb(68, 1, 84)");
    expect(rampCss(0, 0.5)).toBe("rgb(34, 1, 42)");
  });

  it("puts a flat z domain mid-ramp and a gradient for the legend", () => {
    expect(zRampIndex(5, { min: 5, max: 5 })).toBe(128);
    expect(zRampIndex(0, { min: 0, max: 10 })).toBe(0);
    expect(zRampIndex(10, { min: 0, max: 10 })).toBe(255);
    expect(rampGradient(4)).toMatch(/^linear-gradient\(to top, rgb\(/);
  });
});

describe("number formatting", () => {
  it("picks decimals that keep neighbouring ticks apart", () => {
    expect(tickDecimals(1)).toBe(0);
    expect(tickDecimals(2)).toBe(0);
    expect(tickDecimals(2.5)).toBe(1);
    expect(tickDecimals(0.5)).toBe(1);
    expect(tickDecimals(0.25)).toBe(2);
    expect(tickDecimals(10)).toBe(0);
  });

  it("never prints -0 or a number for a gap", () => {
    expect(formatPlain(-0, 2)).toBe("0.00");
    expect(formatSurfaceValue(null)).toBe("—");
    expect(formatSurfaceValue(Number.NaN)).toBe("—");
    expect(formatSurfaceValue(0.0123, { multiplier: 100, suffix: "%", decimals: 1 })).toBe("1.2%");
    expect(formatAxisValue(3)).toBe("3");
    expect(formatAxisValue(1.5)).toBe("1.50");
  });
});

describe("line series and export", () => {
  const data = grid(
    [
      [1, null, 3],
      [4, 5, 6],
    ],
    { yTickLabels: ["1M", "3M"] },
  );

  it("builds one series per row or per column", () => {
    const rows = lineSeries(data, "row");
    expect(rows.map((s) => s.label)).toEqual(["1M", "3M"]);
    expect(rows[0].ys).toEqual([1, null, 3]);
    const cols = lineSeries(data, "column");
    expect(cols).toHaveLength(3);
    expect(cols[1].ys).toEqual([null, 5]);
  });

  it("hits the nearest visible point and ignores hidden series and gaps", () => {
    const series = lineSeries(data, "row");
    const xScale = valueScale({ min: 0, max: 2 }, [0, 200]);
    const yScale = valueScale({ min: 0, max: 6 }, [100, 0]);
    const hit = nearestPoint(series, new Set(), xScale, yScale, xScale.toPx(2), yScale.toPx(3), 4);
    expect(hit).toMatchObject({ series: 0, index: 2 });
    const hidden = nearestPoint(
      series,
      new Set(["row-0"]),
      xScale,
      yScale,
      xScale.toPx(2),
      yScale.toPx(6),
      4,
    );
    expect(hidden?.series).toBe(1);
    expect(nearestPoint(series, new Set(), xScale, yScale, xScale.toPx(1), yScale.toPx(0), 2)).toBeNull();
  });

  it("writes a wide CSV with gaps left empty and provenance", () => {
    const csv = surfaceCsv(data);
    expect(csv.header).toEqual(["Expiry \\ Strike", "0", "1", "2"]);
    expect(csv.rows[0]).toEqual(["1M", 1, null, 3]);
    expect(csv.note).toContain("values: IV");
  });
});

describe("view problems", () => {
  it("lets the flat views plot a single row while the 3D surface still needs two", () => {
    const row = grid([[1, 2, 3]]);
    expect(viewProblem(row)).toBeNull();
    expect(surfaceProblem(row)).toMatch(/at least two x and two y/);
  });

  it("keeps a grid with no complete cell drawable in the flat views", () => {
    const data = grid([
      [1, 2, 3],
      [null, null, null],
    ]);
    expect(viewProblem(data)).toBeNull();
    expect(surfaceProblem(data)).toMatch(/No complete cell/);
  });

  it("says when every value is missing, and reports shape problems in every view", () => {
    expect(viewProblem(grid([[null, null], [null, null]]))).toMatch(/No finite values/);
    expect(viewProblem(grid([[1, 2], [3]]))).toMatch(/Grid shape mismatch/);
  });

  it("counts 3D cells on the sampled lattice, so a non-empty status never hides a blank canvas", () => {
    /* Every even column after the first is missing: the full-resolution block at the left
       edge is complete, but each decimated block touches a gap and the surface draws nothing. */
    const row = Array.from({ length: 201 }, (_, i) => (i > 0 && i % 2 === 0 ? null : i));
    const data = grid([row, [...row]]);
    expect(usableCellCount(data)).toBe(0);
    expect(surfaceProblem(data)).toMatch(/No complete cell/);
  });
});

describe("z range and buffers", () => {
  it("takes the z range only from points whose x and y are finite", () => {
    const data = { ...grid([[1, 100], [2, 200]]), x: [0, Number.NaN] };
    expect(prepareSurface(data)?.bounds.z).toEqual({ min: 1, max: 2 });
  });

  it("refills the previous frame's quad buffers when the cell count is unchanged", () => {
    const model = prepareSurface(
      grid([
        [1, 2, 3],
        [4, 5, 6],
      ]),
    );
    if (!model) throw new Error("expected a model");
    const proj = projectGrid(model, VIEW_PRESETS.iso, FLAT_LAYOUT);
    const first = buildQuads(model, proj);
    const second = buildQuads(model, proj, undefined, first);
    expect(second.verts).toBe(first.verts);
    expect(second.order).toBe(first.order);
    expect(second.count).toBe(first.count);
  });
});

describe("robust colour domain", () => {
  it("clips a few extreme cells so the rest keep their colour range", async () => {
    const { robustColorDomain } = await import("./surface-math");
    const core = Array.from({ length: 98 }, (_, i) => 0.2 + i * 0.001);
    const out = robustColorDomain([...core, 3.4, 3.5]);
    expect(out?.high).toBe(true);
    expect(out?.low).toBe(false);
    expect(out?.domain.max).toBeLessThan(0.4);
    expect(robustColorDomain([1, 2, 3])?.domain).toEqual({ min: 1, max: 3 });
    expect(robustColorDomain([])).toBeNull();
  });
});

