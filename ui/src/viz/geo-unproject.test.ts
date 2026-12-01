import { describe, expect, it } from "vitest";
import { fitWorld, invertProjection, type ProjectionKind } from "./geo";

const KINDS: ProjectionKind[] = ["naturalEarth", "equirectangular"];
const POINTS: [number, number][] = [
  [0, 0],
  [4.1, 51.9],
  [-122.4, 37.8],
  [139.7, 35.7],
  [-58.4, -34.6],
  [151.2, -33.9],
];

describe("fitWorld.unproject", () => {
  for (const kind of KINDS) {
    it(`inverts the ${kind} projection back to the same lon and lat`, () => {
      const proj = fitWorld(900, 500, kind, { zoom: 1 });
      for (const [lon, lat] of POINTS) {
        const [x, y] = proj.project(lon, lat);
        const [l2, p2] = proj.unproject(x, y);
        expect(l2).toBeCloseTo(lon, 3);
        expect(p2).toBeCloseTo(lat, 3);
      }
    });

    it(`inverts a zoomed and panned ${kind} view too`, () => {
      const proj = fitWorld(900, 500, kind, { zoom: 3, panX: 120, panY: -40 });
      const [x, y] = proj.project(10, 45);
      const [lon, lat] = proj.unproject(x, y);
      expect(lon).toBeCloseTo(10, 3);
      expect(lat).toBeCloseTo(45, 3);
    });
  }

  it("clamps latitude and keeps longitude in -180..180 for pixels outside the world", () => {
    const proj = fitWorld(400, 300, "naturalEarth");
    const [lon, lat] = proj.unproject(-5000, 9000);
    expect(lat).toBeGreaterThanOrEqual(-89.9);
    expect(lat).toBeLessThanOrEqual(89.9);
    expect(lon).toBeGreaterThanOrEqual(-180);
    expect(lon).toBeLessThan(180);
  });

  it("invertProjection returns the last estimate for a flat projection instead of NaN", () => {
    const flat = (): [number, number] => [0, 0];
    const [lon, lat] = invertProjection(flat, 5, 5);
    expect(Number.isFinite(lon)).toBe(true);
    expect(Number.isFinite(lat)).toBe(true);
  });
});
