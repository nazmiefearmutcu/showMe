import { describe, expect, it } from "vitest";
import {
  circleToBbox,
  destinationPortLabel,
  firstVesselOfRoute,
  formatCacheAge,
  formatStoreWindow,
  joinBbox,
  portKey,
  routeDestinationMarkers,
  routeMapMarkers,
  routeProgressLabel,
  splitBbox,
} from "./vsl-area";
import type { VslRoute, VslVessel } from "./vsl-model";

function vessel(over: Partial<VslVessel>): VslVessel {
  return {
    mmsi: 211000001,
    imo: null,
    name: "EXAMPLE TANKER",
    lat: 51.95,
    lon: 4.2,
    sog: 12.4,
    cog: null,
    heading: null,
    speed_band: "cruise",
    moving: true,
    destination: "ROTTERDAM",
    ship_type: null,
    last_ais_utc: null,
    age_min: 5,
    ...over,
  };
}

function route(over: Partial<VslRoute>): VslRoute {
  return {
    destination: "ROTTERDAM",
    vessels: 1,
    moving: 1,
    avg_speed_kn: 12.4,
    progress: null,
    destination_port: null,
    first_mmsi: 211000001,
    ...over,
  };
}

const ROTTERDAM = {
  name: "Rotterdam",
  locode: "NLRTM",
  lat: 51.916667,
  lon: 4.5,
  country: "NL",
};

describe("splitBbox and joinBbox", () => {
  it("splits a stored box into four editable fields and joins them back", () => {
    expect(splitBbox("50,0,60,10")).toEqual(["50", "0", "60", "10"]);
    expect(splitBbox("")).toEqual(["", "", "", ""]);
    expect(joinBbox(["50", " 0", "60", "10 "])).toBe("50,0,60,10");
    expect(joinBbox(["50", "", "60", "10"])).toBe("50,,60,10");
  });
});

/** Points on a circle by the spherical destination formula (written here, independent of the module). */
function circlePoints(lat: number, lon: number, radiusKm: number, n = 360): [number, number][] {
  const R = 6371.0088;
  const d = radiusKm / R;
  const p1 = (lat * Math.PI) / 180;
  const l1 = (lon * Math.PI) / 180;
  const out: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const b = (2 * Math.PI * i) / n;
    const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
    const l2 =
      l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
    out.push([(p2 * 180) / Math.PI, ((((l2 * 180) / Math.PI + 540) % 360) + 360) % 360 - 180]);
  }
  return out;
}

/** Whether a point lies in the written box; lon_min greater than lon_max wraps the antimeridian. */
function inBox(lat: number, lon: number, bbox: string): boolean {
  const [latMin, lonMin, latMax, lonMax] = bbox.split(",").map(Number);
  if (lat < latMin || lat > latMax) return false;
  return lonMin <= lonMax ? lon >= lonMin && lon <= lonMax : lon >= lonMin || lon <= lonMax;
}

describe("circleToBbox", () => {
  it("returns a box that contains a circle at the equator", () => {
    const r = circleToBbox({ lat: "0", lon: "0", radiusKm: "111.32" });
    expect(r.problem).toBeNull();
    const [latMin, , latMax] = (r.bbox as string).split(",").map(Number);
    // The angular radius of 111.32 km is about 1.001 degrees (not 1 degree).
    expect(latMax).toBeGreaterThan(1.0009);
    expect(latMin).toBeLessThan(-1.0009);
    expect(latMax).toBeLessThanOrEqual(1.0012);
  });

  it("contains every point of the circle (the box is only a pre-filter)", () => {
    for (const [lat, lon, radius] of [
      [0, 0, 1000],
      [60, 10, 1000],
      [70, 30, 1000],
      [35, -120, 500],
      [51.9, 4.1, 8.5],
      [0, 179.9, 50],
      [-45, -179.5, 300],
    ] as const) {
      const r = circleToBbox({ lat: String(lat), lon: String(lon), radiusKm: String(radius) });
      expect(r.bbox).not.toBeNull();
      for (const [pl, po] of circlePoints(lat, lon, radius)) {
        expect(inBox(pl, po, r.bbox as string)).toBe(true);
      }
    }
  });

  it("widens the longitude span away from the equator, with the exact spherical extent", () => {
    const r = circleToBbox({ lat: "60", lon: "10", radiusKm: "111.32" });
    expect(r.bbox).not.toBeNull();
    const [latMin, lonMin, latMax, lonMax] = (r.bbox as string).split(",").map(Number);
    expect(latMax - latMin).toBeCloseTo(2, 2);
    expect(lonMax - lonMin).toBeCloseTo(4, 1); // cos(60) = 0.5 doubles the longitude span
  });

  it("writes a box crossing the antimeridian as a wrapping box", () => {
    const r = circleToBbox({ lat: "0", lon: "179.5", radiusKm: "111.32" });
    const [, lonMin, , lonMax] = (r.bbox as string).split(",").map(Number);
    expect(lonMin).toBeGreaterThan(lonMax); // backend reads lon_min > lon_max as a wrap
    expect(lonMin).toBeCloseTo(178.5, 2);
    expect(lonMax).toBeCloseTo(-179.5, 2); // 180.5 wrapped back into the -180..180 range
  });

  it("covers every longitude when the circle reaches a pole", () => {
    const r = circleToBbox({ lat: "89.9", lon: "0", radiusKm: "500" });
    expect(r.bbox).toMatch(/,-180,/);
    expect(r.bbox).toMatch(/,180$/);
  });

  it("names what is wrong instead of producing a box", () => {
    expect(circleToBbox({ lat: "", lon: "0", radiusKm: "10" }).problem).toMatch(
      /Enter the centre/,
    );
    expect(circleToBbox({ lat: "95", lon: "0", radiusKm: "10" }).problem).toMatch(/±90/);
    expect(circleToBbox({ lat: "0", lon: "0", radiusKm: "0" }).problem).toMatch(/above 0/);
    expect(circleToBbox({ lat: "0", lon: "0", radiusKm: "5000" }).problem).toMatch(
      /at most 1000 km/,
    );
    expect(circleToBbox({ lat: "0", lon: "0", radiusKm: "10" }).bbox).not.toBeNull();
  });
});

describe("route pins and rows", () => {
  it("pins each resolved destination once, summing the vessels bound for it", () => {
    const markers = routeDestinationMarkers([
      route({ destination: "ROTTERDAM", vessels: 2, destination_port: ROTTERDAM }),
      route({ destination: "NL RTM", vessels: 1, destination_port: ROTTERDAM }),
      route({ destination: "SINGAPORE", vessels: 4, destination_port: null }),
    ]);
    expect(markers).toHaveLength(1);
    expect(markers[0].id).toBe("dest-NLRTM");
    expect(markers[0].category).toBe("Destination port");
    expect(markers[0].detail.join(" ")).toContain("Vessels reporting this port: 3");
  });

  it("adds vessel pins for vessels with a position to the route map", () => {
    const markers = routeMapMarkers(
      [vessel({}), vessel({ mmsi: 2, lat: null, lon: null })],
      [route({ destination_port: ROTTERDAM })],
    );
    expect(markers.map((m) => m.id)).toEqual([
      expect.stringContaining("vsl-"),
      "dest-NLRTM",
    ]);
  });

  it("finds the vessel a route row points at only when it has a position", () => {
    expect(firstVesselOfRoute([vessel({})], route({ first_mmsi: 211000001 }))?.mmsi).toBe(
      211000001,
    );
    expect(
      firstVesselOfRoute(
        [vessel({ lat: null, lon: null })],
        route({ first_mmsi: 211000001 }),
      ),
    ).toBeNull();
    expect(firstVesselOfRoute([vessel({})], route({ first_mmsi: null }))).toBeNull();
  });

  it("shows an em dash, never zero, for progress and destination without a port", () => {
    expect(routeProgressLabel(route({ progress: null }))).toBe("—");
    expect(routeProgressLabel(route({ progress: 0.42 }))).toBe("42%");
    expect(destinationPortLabel(route({ destination_port: null }))).toBe("—");
    expect(destinationPortLabel(route({ destination_port: ROTTERDAM }))).toBe(
      "Rotterdam (NLRTM)",
    );
  });

  it("gives ports a stable key from the UN/LOCODE or the name and position", () => {
    expect(portKey({ locode: "NLRTM", name: "Rotterdam", lat: 1, lon: 2 })).toBe("NLRTM");
    expect(portKey({ name: "Harbour", lat: 1, lon: 2 })).toBe("Harbour@1,2");
  });
});

describe("area header formatters", () => {
  it("states the store window and the cache age, with an em dash when unknown", () => {
    expect(formatStoreWindow({ hours: 2 })).toBe("last 2 h");
    expect(formatStoreWindow(null)).toBe("—");
    expect(formatCacheAge(3.2)).toBe("3 min");
    expect(formatCacheAge(0.4)).toBe("under 1 min");
    expect(formatCacheAge(300)).toBe("5 h");
    expect(formatCacheAge(null)).toBe("—");
  });
});
