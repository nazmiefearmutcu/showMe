import { describe, expect, it } from "vitest";
import {
  areaRing,
  circleRing,
  destinationPoint,
  haversineKm,
  rectFromCorners,
  rectRing,
  unwrapTrail,
} from "./map-shapes";

describe("haversineKm", () => {
  it("is about 111.2 km per degree of latitude and zero for the same point", () => {
    expect(haversineKm(0, 0, 1, 0)).toBeCloseTo(111.2, 0);
    expect(haversineKm(51.9, 4.1, 51.9, 4.1)).toBe(0);
  });
});

describe("destinationPoint", () => {
  it("moves the requested distance along the bearing (north 111 km is about one degree)", () => {
    const [lon, lat] = destinationPoint(10, 20, 0, 111.195);
    expect(lon).toBeCloseTo(20, 3);
    expect(lat).toBeCloseTo(11, 1);
  });

  it("stays on the globe at the antimeridian", () => {
    const [lon] = destinationPoint(0, 179.9, 90, 50);
    expect(lon).toBeGreaterThan(-180);
    expect(lon).toBeLessThanOrEqual(180);
  });
});

describe("circleRing", () => {
  it("samples points that all sit at the radius from the centre", () => {
    const ring = circleRing(51.9, 4.1, 25, 36);
    expect(ring).toHaveLength(36);
    for (const [lon, lat] of ring) {
      expect(haversineKm(51.9, 4.1, lat, lon)).toBeCloseTo(25, 1);
    }
  });
});

describe("rectFromCorners", () => {
  it("orders the corners whichever way the drag ran", () => {
    expect(rectFromCorners(60, 10, 50, 0)).toEqual({
      kind: "rect",
      latMin: 50,
      lonMin: 0,
      latMax: 60,
      lonMax: 10,
    });
  });

  it("keeps latitudes inside ±90", () => {
    const r = rectFromCorners(95, 0, -95, 1);
    expect(r.latMax).toBe(90);
    expect(r.latMin).toBe(-90);
  });

  it("rectRing is a closed four-corner outline in lon, lat order", () => {
    expect(rectRing({ kind: "rect", latMin: 1, lonMin: 2, latMax: 3, lonMax: 4 })).toEqual([
      [2, 1],
      [4, 1],
      [4, 3],
      [2, 3],
    ]);
  });

  it("areaRing dispatches on the shape kind", () => {
    expect(areaRing({ kind: "circle", lat: 0, lon: 0, radiusKm: 10 })).toHaveLength(72);
    expect(
      areaRing({ kind: "rect", latMin: 0, lonMin: 0, latMax: 1, lonMax: 1 }),
    ).toHaveLength(4);
  });
});

describe("unwrapTrail", () => {
  it("removes the jump when a track crosses the antimeridian", () => {
    const out = unwrapTrail([
      { lat: 0, lon: 179 },
      { lat: 0.5, lon: -179.5 },
      { lat: 1, lon: -178 },
    ]);
    expect(out.map(([lon]) => lon)).toEqual([179, 180.5, 182]);
  });

  it("drops points with a missing or impossible position instead of drawing them", () => {
    const out = unwrapTrail([
      { lat: 10, lon: 10 },
      { lat: Number.NaN, lon: 10 },
      { lat: 95, lon: 10 },
      { lat: 11, lon: 11 },
    ]);
    expect(out).toEqual([
      [10, 10],
      [11, 11],
    ]);
  });

  it("returns an empty list for no trail", () => {
    expect(unwrapTrail([])).toEqual([]);
  });
});
