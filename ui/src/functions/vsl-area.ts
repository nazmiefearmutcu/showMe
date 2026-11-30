/**
 * VSL area, port and route helpers: pure functions behind the bounding-box inputs, the circle to
 * box conversion, destination pins and the store-window header.
 *
 * Honesty: a circle becomes its bounding box, which contains the circle, so the box can include
 * vessels just outside the circle. The caller states that. A missing value stays missing: the
 * formatters return an em dash, never zero.
 */
import type { MapArea } from "@/viz";
import {
  formatPct,
  hasPosition,
  vesselMarkers,
  type VslMapMarker,
  type VslRoute,
  type VslVessel,
} from "./vsl-model";

/** Mean Earth radius in km: the same sphere the backend uses for the exact circle test. */
const EARTH_RADIUS_KM = 6371.0088;
const BOX_MARGIN_DEG = 1e-6;
const MAX_RADIUS_KM = 1000;

const toDeg = (rad: number): number => (rad * 180) / Math.PI;

export interface CircleInput {
  lat: string;
  lon: string;
  radiusKm: string;
}

/** Splits a stored bbox string into its four fields so each can be edited on its own. */
export function splitBbox(raw: string): [string, string, string, string] {
  const parts = raw.split(",").map((p) => p.trim());
  while (parts.length < 4) parts.push("");
  return [parts[0], parts[1], parts[2], parts[3]];
}

/** Joins the four edited fields back into the stored bbox string. */
export function joinBbox(parts: readonly string[]): string {
  return parts.map((p) => p.trim()).join(",");
}

function round4(x: number): string {
  return (Math.round(x * 10000) / 10000).toString();
}

/** Four decimals rounded down (for a minimum bound), so the written box never shrinks. */
function floor4(x: number): string {
  return (Math.floor(x * 10000) / 10000).toString();
}

/** Four decimals rounded up (for a maximum bound), so the written box never shrinks. */
function ceil4(x: number): string {
  return (Math.ceil(x * 10000) / 10000).toString();
}

/**
 * Converts a centre and radius into the bounding box that contains it. Returns the box string or a
 * problem to show. Longitudes that cross the antimeridian are written as a wrapping box, which the
 * backend reads as lon_min greater than lon_max.
 */
export function circleToBbox(
  input: CircleInput,
): { bbox: string; problem: null } | { bbox: null; problem: string } {
  const lat = Number(input.lat);
  const lon = Number(input.lon);
  const radius = Number(input.radiusKm);
  if (
    input.lat.trim() === "" ||
    input.lon.trim() === "" ||
    input.radiusKm.trim() === "" ||
    Number.isNaN(lat) ||
    Number.isNaN(lon) ||
    Number.isNaN(radius)
  ) {
    return {
      bbox: null,
      problem: "Enter the centre latitude, longitude and radius in km.",
    };
  }
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return {
      bbox: null,
      problem: "The centre must be within ±90 latitude and ±180 longitude.",
    };
  }
  if (radius <= 0 || radius > MAX_RADIUS_KM) {
    return {
      bbox: null,
      problem: `The radius must be above 0 and at most ${MAX_RADIUS_KM} km.`,
    };
  }
  // Spherical extent, the same as the backend: the latitude span is the angular radius and the
  // longitude half-width is asin(sin d / cos lat). Bounds round outwards so the 4-decimal box
  // never shrinks inside the circle.
  const delta = radius / EARTH_RADIUS_KM;
  const dLat = toDeg(delta) + BOX_MARGIN_DEG;
  const latMin = lat - dLat;
  const latMax = lat + dLat;
  if (latMin <= -90 || latMax >= 90) {
    return {
      bbox: `${floor4(Math.max(-90, latMin))},-180,${ceil4(Math.min(90, latMax))},180`,
      problem: null,
    };
  }
  const ratio = Math.sin(delta) / Math.cos((lat * Math.PI) / 180);
  if (!(ratio < 1)) {
    return {
      bbox: `${floor4(latMin)},-180,${ceil4(latMax)},180`,
      problem: null,
    };
  }
  const dLon = toDeg(Math.asin(ratio)) + BOX_MARGIN_DEG;
  if (dLon >= 180) {
    return { bbox: `${floor4(latMin)},-180,${ceil4(latMax)},180`, problem: null };
  }
  let lonMin = lon - dLon;
  let lonMax = lon + dLon;
  if (lonMin < -180) lonMin += 360;
  if (lonMax > 180) lonMax -= 360;
  return {
    bbox: `${floor4(latMin)},${floor4(lonMin)},${ceil4(latMax)},${ceil4(lonMax)}`,
    problem: null,
  };
}

/** Destination pins for the routes map: one per resolved port, with the vessels bound for it. */
export function routeDestinationMarkers(routes: readonly VslRoute[]): VslMapMarker[] {
  const byPort = new Map<
    string,
    { port: NonNullable<VslRoute["destination_port"]>; vessels: number; names: string[] }
  >();
  for (const r of routes) {
    const port = r.destination_port;
    if (
      !port ||
      !port.locode ||
      typeof port.lat !== "number" ||
      typeof port.lon !== "number"
    )
      continue;
    const entry = byPort.get(port.locode) ?? { port, vessels: 0, names: [] };
    entry.vessels += r.vessels;
    entry.names.push(r.destination);
    byPort.set(port.locode, entry);
  }
  return [...byPort.values()].map(({ port, vessels, names }) => ({
    id: `dest-${port.locode}`,
    lat: port.lat,
    lon: port.lon,
    label: `${port.name ?? port.locode} (destination)`,
    category: "Destination port",
    detail: [
      `UN/LOCODE: ${port.locode}`,
      `Vessels reporting this port: ${vessels}`,
      `Self-reported as: ${names.join(", ")}`,
    ],
  }));
}

/** Vessel and destination pins for the routes map. A vessel without a position is not pinned. */
export function routeMapMarkers(
  vessels: readonly VslVessel[],
  routes: readonly VslRoute[],
): VslMapMarker[] {
  return [...vesselMarkers(vessels), ...routeDestinationMarkers(routes)];
}

/** The vessel a route row points at, so its row action can select it on the map. */
export function firstVesselOfRoute(
  vessels: readonly VslVessel[],
  route: VslRoute,
): VslVessel | null {
  if (route.first_mmsi == null) return null;
  const v = vessels.find((x) => x.mmsi === route.first_mmsi);
  return v && hasPosition(v) ? v : null;
}

/** Store window and cache age for the area header, e.g. "last 2 h · cache age 3 min". */
export function formatStoreWindow(win: { hours: number } | null | undefined): string {
  if (!win || typeof win.hours !== "number") return "—";
  return `last ${win.hours} h`;
}

/** Age of the newest stored position, as a duration (e.g. "3 min"); an em dash when the store is empty. */
export function formatCacheAge(minutes: number | null | undefined): string {
  if (typeof minutes !== "number" || !Number.isFinite(minutes)) return "—";
  if (minutes < 1) return "under 1 min";
  if (minutes < 120) return `${Math.round(minutes)} min`;
  return `${Math.round(minutes / 60)} h`;
}

/** Progress for a route row: a percentage when both ends are known, an em dash otherwise. */
export function routeProgressLabel(route: VslRoute): string {
  return formatPct(route.progress);
}

/** Label for a route's resolved destination, or an em dash when no port is pinned. */
export function destinationPortLabel(route: VslRoute): string {
  const port = route.destination_port;
  if (!port) return "—";
  return `${port.name ?? port.locode} (${port.locode})`;
}

/** Stable id of a port row, shared by the table selection and the detail line. */
export function portKey(p: {
  locode?: string | null;
  name: string | null;
  lat: number;
  lon: number;
}): string {
  return p.locode ?? `${p.name ?? "place"}@${p.lat},${p.lon}`;
}

/** Bounding box string for a rectangle drawn on the map (four decimals, about 10 m). */
export function drawnBbox(area: { latMin: number; lonMin: number; latMax: number; lonMax: number }): string {
  return joinBbox([round4(area.latMin), round4(area.lonMin), round4(area.latMax), round4(area.lonMax)]);
}

/** Circle fields for a circle drawn on the map: centre to four decimals, radius to 0.01 km. */
export function drawnCircleInput(lat: number, lon: number, radiusKm: number): CircleInput {
  return {
    lat: round4(lat),
    lon: round4(lon),
    radiusKm: (Math.round(radiusKm * 100) / 100).toString(),
  };
}

/**
 * The circle as the backend reads it (lat,lon,radius_km), so only vessels within the radius are
 * kept. A circle that is not valid returns the problem to show instead.
 */
export function exactCircleParam(
  input: CircleInput,
): { circle: string; problem: null } | { circle: null; problem: string } {
  const box = circleToBbox(input);
  if (box.bbox === null) return { circle: null, problem: box.problem };
  return {
    circle: `${round4(Number(input.lat))},${round4(Number(input.lon))},${round4(Number(input.radiusKm))}`,
    problem: null,
  };
}

/**
 * The shape a search was run with, for the map overlay. An exact circle wins over the box. A box
 * that wraps the antimeridian or has blank corners has no single rectangle to draw, so it is null.
 */
export function searchShape(bbox: string, circle: string): MapArea | null {
  const c = circle.split(",").map((p) => p.trim());
  if (c.length === 3 && c.every((p) => p !== "" && Number.isFinite(Number(p)))) {
    return { kind: "circle", lat: Number(c[0]), lon: Number(c[1]), radiusKm: Number(c[2]) };
  }
  const parts = splitBbox(bbox).map((p) => p.trim());
  if (parts.some((p) => p === "")) return null;
  const [latMin, lonMin, latMax, lonMax] = parts.map(Number);
  if ([latMin, lonMin, latMax, lonMax].some((n) => !Number.isFinite(n))) return null;
  if (latMin > latMax || lonMin > lonMax) return null;
  return { kind: "rect", latMin, lonMin, latMax, lonMax };
}
