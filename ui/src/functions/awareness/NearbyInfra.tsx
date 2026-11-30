import { useFunction } from "@/lib/useFunction";
import { BarChart, WorldMap, type MapMarker } from "@/viz";
import type { NewsRow } from "./news-types";

/** Radius used for the drawer lookup; the backend accepts up to 300 km. */
export const NEARBY_RADIUS_KM = 150;

/** Entity types that name a place a lookup can be geocoded from. Countries are excluded: a centroid is not a story location. */
const PLACE_ENTITY_TYPES = new Set(["location", "city", "place", "gpe", "facility", "port", "airport"]);

export interface NinfItem {
  kind: string;
  kind_label?: string;
  name: string;
  distance_km: number;
  named?: boolean;
  lat?: number;
  lon?: number;
}

export interface NinfPayload {
  status: string;
  reason?: string | null;
  items?: NinfItem[];
  counts?: Record<string, number>;
  kinds_missing?: string[];
  attribution?: string | null;
  as_of?: string | null;
  radius_km?: number;
  kinds_requested?: string[];
  cached?: boolean;
  geocode?: { name?: string | null; source?: string | null; query?: string } | null;
  /** The point the lookup searched around (the story location or its geocode). */
  center?: { lat: number; lon: number } | null;
}

const KIND_LABEL: Record<string, string> = {
  airport: "Airport",
  military: "Military site",
  power_plant: "Power plant",
  port: "Port",
};

const KIND_PLURAL: Record<string, string> = {
  airport: "Airports",
  military: "Military sites",
  power_plant: "Power plants",
  port: "Ports",
};

/**
 * Markers for the infrastructure map: the story location first, then each item that carries usable
 * coordinates. Items without coordinates stay in the table only. Exported for tests.
 */
export function infraMarkers(
  items: readonly NinfItem[],
  story: { lat: number; lon: number } | null,
): MapMarker[] {
  const out: MapMarker[] = [];
  if (story) {
    out.push({
      id: "story",
      lat: story.lat,
      lon: story.lon,
      label: "Story location",
      category: "Story",
      detail: ["Location the lookup searched around"],
    });
  }
  items.forEach((it, idx) => {
    if (typeof it.lat !== "number" || typeof it.lon !== "number") return;
    if (!Number.isFinite(it.lat) || !Number.isFinite(it.lon)) return;
    const kind = it.kind_label ?? KIND_LABEL[it.kind] ?? it.kind;
    out.push({
      id: `infra-${idx}`,
      lat: it.lat,
      lon: it.lon,
      label: it.name,
      category: kind,
      detail: [kind, `${Number(it.distance_km).toFixed(1)} km from the story`],
    });
  });
  return out;
}

/** A usable geocode on the row, or null. Rows without one get an explicit state, never a guess. */
export function rowLocation(row: NewsRow): { lat: number; lon: number } | null {
  const lat = row.lat;
  const lon = row.lon;
  if (typeof lat !== "number" || typeof lon !== "number") return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

/** The first named place on the story that can be geocoded, or null. */
export function rowPlace(row: NewsRow): string | null {
  for (const entity of row.entities ?? []) {
    const name = (entity.name ?? "").trim();
    if (name && PLACE_ENTITY_TYPES.has(String(entity.type).toLowerCase())) return name;
  }
  return null;
}

/** The NINF request a story maps to: its coordinates, else its first geocodable place, else none. */
export interface NinfRequest {
  enabled: boolean;
  loc: { lat: number; lon: number } | null;
  params: Record<string, unknown>;
}

export function ninfRequestFor(row: NewsRow): NinfRequest {
  const loc = rowLocation(row);
  const place = loc ? null : rowPlace(row);
  const enabled = loc !== null || place !== null;
  const params: Record<string, unknown> = loc
    ? { lat: loc.lat, lon: loc.lon, radius_km: NEARBY_RADIUS_KM }
    : place
      ? { place, radius_km: NEARBY_RADIUS_KM }
      : {};
  return { enabled, loc, params };
}

/**
 * Nearby infrastructure for a story: airports, military sites, power plants and ports within the
 * radius, nearest first, from OpenStreetMap through the NINF lookup. A story with coordinates is
 * looked up by them; otherwise its first named place is geocoded by the backend. Every state is named.
 */
export function NearbyInfra({ row, code = "NINF" }: { row: NewsRow; code?: string }) {
  const { enabled, loc, params } = ninfRequestFor(row);
  const result = useFunction<NinfPayload>({ code, params, enabled });

  return (
    <section className="aw-drawer__section" aria-label="Nearby infrastructure">
      <h4 className="aw-drawer__h">
        Nearby infrastructure <span className="aw-mono">within {NEARBY_RADIUS_KM} km</span>
      </h4>
      {!enabled ? (
        <p className="aw-drawer__empty">
          This story has no located place, so nearby infrastructure is not looked up.
        </p>
      ) : result.state === "loading" || result.state === "idle" ? (
        <p className="aw-drawer__empty">Looking up nearby infrastructure.</p>
      ) : result.state === "error" ? (
        <p className="aw-drawer__empty">Nearby infrastructure could not be loaded.</p>
      ) : (
        <NinfBody payload={result.data?.data ?? null} story={loc} />
      )}
    </section>
  );
}

function NinfBody({
  payload,
  story,
}: {
  payload: NinfPayload | null;
  story: { lat: number; lon: number } | null;
}) {
  if (!payload) {
    return <p className="aw-drawer__empty">Nearby infrastructure returned no data.</p>;
  }
  if (payload.status === "provider_unavailable") {
    return (
      <p className="aw-drawer__empty" role="note">
        The OpenStreetMap lookup failed, so nearby infrastructure is unknown here, not absent.{" "}
        {payload.reason ?? ""}
      </p>
    );
  }
  if (payload.status === "no_geocode") {
    return (
      <p className="aw-drawer__empty" role="note">
        {payload.reason ?? "The story place could not be located."}
      </p>
    );
  }
  if (
    payload.status === "invalid_location" ||
    payload.status === "invalid_radius" ||
    payload.status === "invalid_kinds"
  ) {
    return <p className="aw-drawer__empty">{payload.reason ?? "The lookup was rejected."}</p>;
  }
  const items = payload.items ?? [];
  const counts = payload.counts ?? {};
  const absent = (payload.kinds_requested ?? Object.keys(KIND_LABEL)).filter((k) => !counts[k]);
  const mapPoint = payload.center ?? story;
  const markers = infraMarkers(items, mapPoint ?? null);
  const mapped = markers.filter((m) => m.id !== "story").length;
  return (
    <>
      {payload.geocode?.name ? (
        <p className="aw-drawer__empty aw-mono">
          Located near {payload.geocode.name} ({payload.geocode.source ?? "geocoded"})
        </p>
      ) : null}
      {items.length === 0 ? (
        <p className="aw-drawer__empty">
          {payload.reason ?? `No infrastructure within ${NEARBY_RADIUS_KM} km in OpenStreetMap.`}
        </p>
      ) : (
        <>
          <BarChart
            categories={items.map((it) => it.name)}
            series={[
              {
                id: "distance_km",
                label: "Distance from story (km)",
                values: items.map((it) => (Number.isFinite(it.distance_km) ? Number(it.distance_km) : null)),
              },
            ]}
            orientation="horizontal"
            showValues="always"
            valueFormat={{ suffix: " km", decimals: 1 }}
            height={Math.min(320, 40 + items.length * 22)}
            exportName="nearby-infrastructure"
            source="OpenStreetMap via Overpass API"
            asOf={payload.as_of ?? null}
            emptyText="No infrastructure within the radius."
            testId="ninf-distance-chart"
          />
          <table className="aw-why__table aw-infra__table">
            <tbody>
              {items.map((it, idx) => (
                <tr key={`${it.kind}-${it.name}-${idx}`}>
                  <td>{it.kind_label ?? KIND_LABEL[it.kind] ?? it.kind}</td>
                  <td>{it.name}</td>
                  <td className="aw-why__pts">{Number(it.distance_km).toFixed(1)} km</td>
                </tr>
              ))}
            </tbody>
          </table>
          {markers.length > 0 ? (
            <details className="aw-infra__map">
              <summary>
                Map · {mapped} of {items.length} located
              </summary>
              <WorldMap
                markers={markers}
                height={260}
                source="OpenStreetMap via Overpass API"
                asOf={payload.as_of ?? null}
                exportName="nearby-infrastructure-map"
                emptyText="No located infrastructure to plot."
                note={
                  <>
                    Points within {NEARBY_RADIUS_KM} km of a story sit close together at world scale.
                    Zoom in on the map, or read the table above for exact distances.
                  </>
                }
                testId="ninf-map"
              />
            </details>
          ) : null}
        </>
      )}
      {items.length > 0 && absent.length > 0 ? (
        <p className="aw-drawer__empty">
          None found within {NEARBY_RADIUS_KM} km: {absent.map((k) => KIND_PLURAL[k] ?? k).join(", ")}.
        </p>
      ) : null}
      <p className="aw-drawer__empty aw-mono">
        {payload.attribution ?? "Source: OpenStreetMap contributors (ODbL)"}
        {payload.as_of ? ` · as of ${payload.as_of.slice(0, 16).replace("T", " ")} UTC` : ""}
        {payload.cached ? " · cached" : ""}
      </p>
    </>
  );
}
