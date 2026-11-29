import { useFunction } from "@/lib/useFunction";
import type { NewsRow } from "./news-types";

/** Radius used for the drawer lookup; the backend accepts 1..500 km. */
export const NEARBY_RADIUS_KM = 150;

export interface NinfItem {
  kind: string;
  name: string;
  distance_km: number;
  source?: string | null;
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
}

const KIND_LABEL: Record<string, string> = {
  port: "Ports",
  airport: "Airports",
  power_plant: "Power plants",
};

/** A usable geocode on the row, or null. Rows without one get an explicit state, never a guess. */
export function rowLocation(row: NewsRow): { lat: number; lon: number } | null {
  const lat = row.lat;
  const lon = row.lon;
  if (typeof lat !== "number" || typeof lon !== "number") return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

/**
 * Nearby infrastructure for a located story: ports, airports and power plants within the
 * radius, nearest first, from the bundled dataset (NINF). Every state is named.
 */
export function NearbyInfra({ row, code = "NINF" }: { row: NewsRow; code?: string }) {
  const loc = rowLocation(row);
  const result = useFunction<NinfPayload>({
    code,
    params: loc ? { lat: loc.lat, lon: loc.lon, radius_km: NEARBY_RADIUS_KM } : {},
    enabled: loc !== null,
  });

  return (
    <section className="aw-drawer__section" aria-label="Nearby infrastructure">
      <h4 className="aw-drawer__h">
        Nearby infrastructure <span className="aw-mono">within {NEARBY_RADIUS_KM} km</span>
      </h4>
      {!loc ? (
        <p className="aw-drawer__empty">
          This story has no geocoded location, so nearby infrastructure is not looked up.
        </p>
      ) : result.state === "loading" || result.state === "idle" ? (
        <p className="aw-drawer__empty">Looking up nearby infrastructure.</p>
      ) : result.state === "error" ? (
        <p className="aw-drawer__empty">Nearby infrastructure could not be loaded.</p>
      ) : (
        <NinfBody payload={result.data?.data ?? null} />
      )}
    </section>
  );
}

function NinfBody({ payload }: { payload: NinfPayload | null }) {
  if (!payload) {
    return <p className="aw-drawer__empty">Nearby infrastructure returned no data.</p>;
  }
  if (payload.status === "dataset_missing" || payload.status === "dataset_invalid") {
    return (
      <p className="aw-drawer__empty" role="note">
        {payload.reason ?? "The infrastructure dataset is not available."}
      </p>
    );
  }
  if (
    payload.status === "invalid_location" ||
    payload.status === "invalid_radius" ||
    payload.status === "invalid_kinds"
  ) {
    return (
      <p className="aw-drawer__empty">{payload.reason ?? "The lookup was rejected."}</p>
    );
  }
  const items = payload.items ?? [];
  const missing = payload.kinds_missing ?? [];
  return (
    <>
      {items.length === 0 ? (
        <p className="aw-drawer__empty">
          {payload.reason ?? `Nothing within ${NEARBY_RADIUS_KM} km in the dataset.`}
        </p>
      ) : (
        <table className="aw-why__table aw-infra__table">
          <tbody>
            {items.map((it, idx) => (
              <tr key={`${it.kind}-${it.name}-${idx}`}>
                <td>
                  {KIND_LABEL[it.kind] ? KIND_LABEL[it.kind].replace(/s$/, "") : it.kind}
                </td>
                <td>{it.name}</td>
                <td className="aw-why__pts">{it.distance_km.toFixed(1)} km</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {missing.length > 0 ? (
        <p className="aw-drawer__empty">
          Not covered by the dataset: {missing.map((k) => KIND_LABEL[k] ?? k).join(", ")}.
        </p>
      ) : null}
      <p className="aw-drawer__empty aw-mono">
        {payload.attribution ?? "Source not named"}
        {payload.as_of ? ` · dataset as of ${payload.as_of}` : ""}
      </p>
    </>
  );
}
