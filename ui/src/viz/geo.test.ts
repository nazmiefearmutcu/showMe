import { describe, expect, it } from "vitest";
import { countryCentroid, fitWorld, normalizeCountryKey, projectRaw, unwrapRing, worldCountries } from "./geo";
import { choroplethColor, clusterPoints, zoomAt } from "./WorldMap";

describe("world geometry", () => {
  it("decodes every atlas shape and joins ISO codes", () => {
    const all = worldCountries();
    expect(all.length).toBe(177);
    const us = all.find((c) => c.iso3 === "USA");
    expect(us?.iso2).toBe("US");
    expect(us?.numeric).toBe("840");
    expect(us?.name).toBe("United States of America");
    expect(all.find((c) => c.name === "Kosovo")?.iso2).toBe("XK");
    expect(all.filter((c) => c.iso3).length).toBe(175);
    const tr = all.find((c) => c.iso3 === "TUR");
    const centroid = tr ? countryCentroid(tr) : null;
    expect(centroid?.[0]).toBeGreaterThan(26);
    expect(centroid?.[0]).toBeLessThan(45);
    expect(centroid?.[1]).toBeGreaterThan(36);
    expect(centroid?.[1]).toBeLessThan(42);
  });

  it("normalises caller keys", () => {
    expect(normalizeCountryKey(840, "numeric")).toBe("840");
    expect(normalizeCountryKey("4", "numeric")).toBe("004");
    expect(normalizeCountryKey(" us ", "iso2")).toBe("US");
  });

  it("projects with Natural Earth I and fits the box", () => {
    const [x0, y0] = projectRaw(0, 0, "naturalEarth");
    expect(x0).toBeCloseTo(0);
    expect(y0).toBeCloseTo(0);
    const [xe] = projectRaw(180, 0, "naturalEarth");
    expect(xe).toBeCloseTo(Math.PI * 0.8707, 3);
    const p = fitWorld(800, 400);
    const [cx] = p.project(0, 0);
    expect(cx).toBeCloseTo(400);
    const [left] = p.project(-180, 0);
    const [right] = p.project(180, 0);
    expect(left).toBeGreaterThanOrEqual(0);
    expect(right).toBeLessThanOrEqual(800);
  });

  it("unwraps antimeridian rings and says where to redraw them", () => {
    const { ring, offsets } = unwrapRing([
      [179, 10],
      [-179, 10],
      [-179, 12],
      [179, 12],
    ]);
    expect(ring.map((p) => p[0])).toEqual([179, 181, 181, 179]);
    expect(offsets).toEqual([0, -360]);
    expect(unwrapRing([[10, 1], [20, 1], [15, 5]]).offsets).toEqual([0]);
  });
});

describe("WorldMap helpers", () => {
  it("colours values, clusters points and zooms about the cursor", () => {
    const theme = { positive: "#2fd480", negative: "#ff5874" };
    expect(choroplethColor(5, "diverging", { min: -10, max: 10 }, theme)).toContain("47, 212, 128");
    expect(choroplethColor(-5, "diverging", { min: -10, max: 10 }, theme)).toContain("255, 88, 116");
    const clusters = clusterPoints([{ x: 1, y: 1 }, { x: 3, y: 2 }, { x: 50, y: 50 }], 10);
    expect(clusters.map((c) => c.items.length).sort()).toEqual([1, 2]);
    const v = zoomAt({ zoom: 1, panX: 0, panY: 0 }, 400, 200, 800, 400, 2);
    expect(v.zoom).toBe(2);
    expect(v.panX).toBeCloseTo(0);
    const off = zoomAt({ zoom: 1, panX: 0, panY: 0 }, 600, 200, 800, 400, 2);
    expect(off.panX).toBeCloseTo(-200);
    expect(zoomAt(off, 600, 200, 800, 400, 0.1)).toEqual({ zoom: 1, panX: 0, panY: 0 });
  });
});
