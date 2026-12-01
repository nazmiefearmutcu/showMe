/**
 * Geometry for WorldMap drawn areas and trails (pure, no DOM).
 *
 * A drawn area is either a latitude / longitude rectangle or a circle given by its centre and
 * great-circle radius. A trail is an ordered list of positions drawn as one polyline; longitudes
 * are unwrapped so a track crossing the antimeridian is drawn without a jump across the map.
 */

export type MapArea =
  | { kind: "rect"; latMin: number; lonMin: number; latMax: number; lonMax: number }
  | { kind: "circle"; lat: number; lon: number; radiusKm: number };

export interface TrailPoint {
  lat: number;
  lon: number;
}

const EARTH_RADIUS_KM = 6371.0088;

/** Great-circle distance in kilometres between two points (degrees). */
export function haversineKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = p2 - p1;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** The point reached from (lat, lon) along a bearing (degrees clockwise from north) for a distance. */
export function destinationPoint(
  lat: number,
  lon: number,
  bearingDeg: number,
  distanceKm: number,
): [number, number] {
  const d = distanceKm / EARTH_RADIUS_KM;
  const brg = (bearingDeg * Math.PI) / 180;
  const p1 = (lat * Math.PI) / 180;
  const l1 = (lon * Math.PI) / 180;
  const p2 = Math.asin(
    Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(brg),
  );
  const l2 =
    l1 +
    Math.atan2(
      Math.sin(brg) * Math.sin(d) * Math.cos(p1),
      Math.cos(d) - Math.sin(p1) * Math.sin(p2),
    );
  return [(((((l2 * 180) / Math.PI + 540) % 360) + 360) % 360) - 180, (p2 * 180) / Math.PI];
}

/** A closed ring [lon, lat][] approximating the circle, sampled every `steps` bearings. */
export function circleRing(
  lat: number,
  lon: number,
  radiusKm: number,
  steps = 72,
): [number, number][] {
  const ring: [number, number][] = [];
  for (let i = 0; i < steps; i++) {
    const [l, p] = destinationPoint(lat, lon, (360 * i) / steps, radiusKm);
    ring.push([l, p]);
  }
  return ring;
}

/** A closed rectangle ring [lon, lat][] for a rect area. */
export function rectRing(area: Extract<MapArea, { kind: "rect" }>): [number, number][] {
  const { latMin, lonMin, latMax, lonMax } = area;
  return [
    [lonMin, latMin],
    [lonMax, latMin],
    [lonMax, latMax],
    [lonMin, latMax],
  ];
}

/** Ring of a drawn area in [lon, lat] order. */
export function areaRing(area: MapArea): [number, number][] {
  return area.kind === "rect"
    ? rectRing(area)
    : circleRing(area.lat, area.lon, area.radiusKm);
}

/**
 * The ring to paint for a drawn area, in [lon, lat] order. A rectangle keeps the longitudes it
 * was given, because the search box uses those exact bounds (a rectangle wider than 180 degrees
 * must not be unwrapped into its complement). A circle is unwrapped so it does not jump across
 * the antimeridian.
 */
export function drawableAreaRing(area: MapArea): [number, number][] {
  if (area.kind === "rect") return rectRing(area);
  return unwrapTrail(circleRing(area.lat, area.lon, area.radiusKm).map(([lon, lat]) => ({ lat, lon })));
}

/** Rectangle from two opposite corners, in any order; latitudes are kept within ±90. */
export function rectFromCorners(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): Extract<MapArea, { kind: "rect" }> {
  return {
    kind: "rect",
    latMin: Math.max(-90, Math.min(lat1, lat2)),
    lonMin: Math.min(lon1, lon2),
    latMax: Math.min(90, Math.max(lat1, lat2)),
    lonMax: Math.max(lon1, lon2),
  };
}

/**
 * Unwraps a trail's longitudes so consecutive points never jump by more than 180 degrees.
 * Returns the unwrapped points; the caller draws the run at offsets 0 and ±360.
 */
export function unwrapTrail(points: readonly TrailPoint[]): [number, number][] {
  const out: [number, number][] = [];
  let offset = 0;
  let prev: number | null = null;
  for (const p of points) {
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon) || Math.abs(p.lat) > 90)
      continue;
    if (prev !== null) {
      const raw = p.lon + offset;
      if (raw - prev > 180) offset -= 360;
      else if (raw - prev < -180) offset += 360;
    }
    const lon = p.lon + offset;
    out.push([lon, p.lat]);
    prev = lon;
  }
  return out;
}
