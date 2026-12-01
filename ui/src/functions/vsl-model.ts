/**
 * VSL (Maritime) pure helpers: payload types, speed categories, map markers and display formats.
 *
 * Nothing here invents a value. A null speed, heading, age or progress stays null and is shown as
 * an em dash by the formatters, never as zero.
 */

export const VSL_VIEWS = ["fleet", "lookup", "area", "track", "ports", "routes"] as const;
export type VslView = (typeof VSL_VIEWS)[number];

export const VSL_VIEW_LABELS: Record<VslView, string> = {
  fleet: "Fleet",
  lookup: "IMO / MMSI",
  area: "Area",
  track: "Track",
  ports: "Ports",
  routes: "Routes",
};

export interface VslVessel {
  mmsi: number | null;
  imo: number | null;
  name: string | null;
  lat: number | null;
  lon: number | null;
  sog: number | null;
  cog: number | null;
  heading: number | null;
  speed_band: SpeedBand;
  moving: boolean | null;
  destination: string | null;
  ship_type: number | null;
  last_ais_utc: string | null;
  age_min: number | null;
  /** UTC stamp of the stored static message (name, IMO, destination); null when unknown. */
  static_updated?: string | null;
  static_age_min?: number | null;
}

export type SpeedBand = "anchored" | "slow" | "cruise" | "fast" | "unknown";

export interface VslSource {
  id: string;
  status: string;
  count?: number | null;
  reason?: string | null;
  /** AISStream only: UTC stamp of the newest position message, and its age in minutes. */
  last_position_utc?: string | null;
  position_age_min?: number | null;
  /** AISStream only: UTC stamp of the newest static message written, and its age in minutes. */
  last_static_utc?: string | null;
  static_age_min?: number | null;
  messages?: number | null;
  /** Credit model of the feed; AISStream is free and keyed, so it is "not_metered". */
  credits?: string | null;
}

/** Exact counts of the local AIS store, plus the vessels on screen. Null counts are shown as a dash. */
export interface VslRecords {
  positions_stored: number | null;
  vessels_stored: number | null;
  shown: number | null;
  window_hours: number | null;
  newest_position_utc?: string | null;
  newest_position_age_min?: number | null;
  newest_static_utc?: string | null;
}

export interface VslRoute {
  destination: string;
  vessels: number;
  moving: number;
  avg_speed_kn: number | null;
  /** Null unless both port ends are known; the AIS feed has no origin, so this is null today. */
  progress: number | null;
  /** Port the self-reported destination resolves to (UN/LOCODE file installed); null otherwise. */
  destination_port?: VslPort | null;
  /** MMSI of one vessel bound for this destination, used by the row action. */
  first_mmsi?: number | null;
}

export interface VslPort {
  name: string | null;
  display_name?: string | null;
  lat: number;
  lon: number;
  class?: string | null;
  type?: string | null;
  /** UN/LOCODE, present only for rows from the installed catalogue. */
  locode?: string | null;
  country?: string | null;
  status?: string | null;
}

export interface VslTrackPoint {
  ts: string;
  lat: number;
  lon: number;
  sog: number | null;
  cog: number | null;
  heading: number | null;
  speed_band: SpeedBand;
}

export interface VslSnapshotMeta {
  status: string;
  reason?: string | null;
  cached?: boolean;
  listen_seconds?: number;
  messages?: number;
  elapsed_s?: number;
}

/** Union of the VSL payload fields the panes read; each view fills the subset it owns. */
export interface VslPayload {
  view?: VslView;
  status: string;
  reason?: string | null;
  as_of?: string | null;
  /** Area view: the window of the local store that was searched. */
  store_window?: { hours: number; from_utc: string; to_utc: string } | null;
  /** Area view: the newest stored position and its age; both null for an empty store. */
  cache?: { newest_stored_utc: string | null; age_min: number | null } | null;
  vessels?: VslVessel[];
  not_found?: string[];
  not_looked_up?: string[];
  rejected?: string[];
  total?: number;
  kpis?: {
    loaded: number;
    in_region: number | null;
    moving: number;
    moving_known: number;
    avg_speed_kn: number | null;
  };
  snapshot?: VslSnapshotMeta;
  routes?: VslRoute[];
  /** Fleet and routes views: true when the local store held more vessels than the cap. */
  truncated?: boolean | null;
  /** The vessel cap the backend applied (FLEET_LIMIT); null when the view does not report it. */
  cap?: number | null;
  ports?: VslPort[];
  points?: VslTrackPoint[];
  history_starts?: string | null;
  /** Track view: the vessel the fixes belong to. */
  mmsi?: number | null;
  sources?: VslSource[];
  records?: VslRecords | null;
  notes?: string[];
  next_actions?: string[];
}

export const SPEED_LABELS: Record<SpeedBand, string> = {
  anchored: "Anchored or drifting (under 0.5 kn)",
  slow: "Slow (0.5 to 8 kn)",
  cruise: "Cruising (8 to 15 kn)",
  fast: "Fast (over 15 kn)",
  unknown: "Speed not reported",
};

/** Human label for a speed band, used as the map category and legend key. */
export function speedBandLabel(band: SpeedBand | null | undefined): string {
  return SPEED_LABELS[band ?? "unknown"];
}

export function formatKn(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `${value.toFixed(1)} kn`
    : "—";
}

export function formatCount(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : "—";
}

export function formatPct(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `${Math.round(value * 100)}%`
    : "—";
}

export function formatAge(minutes: number | null | undefined): string {
  if (typeof minutes !== "number" || !Number.isFinite(minutes)) return "—";
  if (minutes < 1) return "under 1 min ago";
  if (minutes < 60) return `${Math.round(minutes)} min ago`;
  const hours = minutes / 60;
  return `${Math.round(hours)} h ago`;
}

export function formatAsOf(iso: string | null | undefined): string {
  if (!iso) return "no fix yet";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function vesselLabel(v: VslVessel): string {
  return v.name ?? (v.mmsi != null ? `MMSI ${v.mmsi}` : "Unnamed vessel");
}

export function hasPosition(v: VslVessel): v is VslVessel & { lat: number; lon: number } {
  return (
    typeof v.lat === "number" &&
    Number.isFinite(v.lat) &&
    typeof v.lon === "number" &&
    Number.isFinite(v.lon)
  );
}

export interface VslMapMarker {
  id: string;
  lat: number;
  lon: number;
  label: string;
  category: string;
  detail: string[];
  /** Reported heading in degrees; null is drawn as no arrow. */
  heading?: number | null;
}

/** Stable id for a vessel pin, shared by the map marker and the selection handler. */
export function vesselKey(v: VslVessel): string {
  return `vsl-${v.mmsi ?? v.imo ?? `${v.lat},${v.lon}`}`;
}

/** Markers for vessels with a position. Heading and speed go in the detail lines, not the pin. */
export function vesselMarkers(vessels: readonly VslVessel[]): VslMapMarker[] {
  return vessels.filter(hasPosition).map((v) => ({
    id: vesselKey(v),
    lat: v.lat,
    lon: v.lon,
    label: vesselLabel(v),
    category: speedBandLabel(v.speed_band),
    heading: v.heading,
    detail: [
      `Speed: ${formatKn(v.sog)}`,
      `Heading: ${v.heading == null ? "not reported" : `${Math.round(v.heading)}°`}`,
      `Last AIS: ${formatAge(v.age_min)}`,
      v.destination
        ? `Destination (self-reported): ${v.destination}`
        : "Destination not reported",
    ],
  }));
}

/** Per-kind lookup limit; mirrors the server's maritime_model.MAX_IMO_LOOKUP. */
export const MAX_LOOKUP_IDS = 50;

/** Category of the recorded fixes drawn for the tracked vessel, shown in the map legend. */
export const TRAIL_CATEGORY = "Recorded fix (tracked vessel)";

/**
 * Recorded fixes of the tracked vessel as map markers, oldest first. Only stored positions are
 * drawn; a fix without coordinates is skipped, never placed at zero.
 */
export function trailMarkers(points: readonly VslTrackPoint[], mmsi: number | null): VslMapMarker[] {
  return points
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon))
    .map((p) => ({
      id: `vsl-trail-${mmsi ?? "vessel"}-${p.ts}`,
      lat: p.lat,
      lon: p.lon,
      label: `Fix ${formatAsOf(p.ts)}`,
      category: TRAIL_CATEGORY,
      heading: p.heading,
      detail: [`Speed: ${formatKn(p.sog)}`, `Heading: ${p.heading == null ? "not reported" : `${Math.round(p.heading)}°`}`],
    }));
}

/** Footer facts for the AISStream feed: status, last position age, stored record counts and credits. */
export interface VslHealthLine {
  feed: string;
  lastPosition: string;
  records: string;
  credits: string;
}

/**
 * The notice shown when the store held more vessels than the backend cap: the counts cover only the
 * newest vessels. Null when the result is complete, or when the payload does not say (never assumed).
 */
export function capNotice(payload: VslPayload | undefined): string | null {
  if (!payload || payload.truncated !== true) return null;
  const cap = payload.cap ?? null;
  return cap != null
    ? `The local store holds more than ${cap} vessels. Counts and listings cover only the newest ${cap}.`
    : "The local store holds more vessels than this view counts. Counts cover only the newest vessels.";
}

export function sourceHealthLine(payload: VslPayload | undefined): VslHealthLine {
  const feed = payload?.sources?.find((s) => s.id === "aisstream");
  const status = feed?.status ?? null;
  const feedLabel =
    status === "ok"
      ? "AISStream live"
      : status === "partial"
        ? "AISStream partial"
        : status === "key_missing"
          ? "AISStream key missing"
          : status === "provider_unavailable"
            ? "AISStream unavailable"
            : status
              ? `AISStream ${status}`
              : "AISStream not queried";
  const r = payload?.records ?? null;
  const count = (n: number | null | undefined, unit: string) =>
    `${typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("en-US") : "—"} ${unit}`;
  // This read's newest fix when it received one; otherwise the newest fix the local store holds, labelled
  // as stored so a quiet listen never reads as "no position" while vessels on screen have fixes.
  const lastPosition = feed?.last_position_utc
    ? `${formatAsOf(feed.last_position_utc)} (${formatAge(feed.position_age_min)})`
    : r?.newest_position_utc
      ? `${formatAsOf(r.newest_position_utc)} (${formatAge(r.newest_position_age_min)}) · stored`
      : "no position yet";
  return {
    feed: feedLabel,
    lastPosition,
    records: r
      ? `${count(r.positions_stored, "positions")} · ${count(r.vessels_stored, "vessels with static data")} stored`
      : "—",
    credits: feed?.credits === "not_metered" ? "not metered (free key)" : "—",
  };
}

/** Parses the id tokens typed in the lookup box, mirroring the server rule (7 or 9 digits). */
export function splitIds(
  raw: string,
  digits: 7 | 9,
): { valid: string[]; rejected: string[] } {
  const valid: string[] = [];
  const rejected: string[] = [];
  const pattern = new RegExp(`^\\d{${digits}}$`);
  for (const token of raw.split(/[\s,;]+/).filter(Boolean)) {
    if (pattern.test(token)) {
      if (!valid.includes(token)) valid.push(token);
    } else {
      rejected.push(token);
    }
  }
  return { valid, rejected };
}

/** Client-side check of a bbox string so the box can say what is wrong before a request. */
export function bboxProblem(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(",").map((p) => p.trim());
  if (parts.length !== 4 || parts.some((p) => p === "" || Number.isNaN(Number(p)))) {
    return "Enter four numbers: lat_min,lon_min,lat_max,lon_max";
  }
  const [latMin, lonMin, latMax, lonMax] = parts.map(Number);
  if (
    Math.abs(latMin) > 90 ||
    Math.abs(latMax) > 90 ||
    Math.abs(lonMin) > 180 ||
    Math.abs(lonMax) > 180
  ) {
    return "Latitudes must be within ±90 and longitudes within ±180";
  }
  if (latMin > latMax) return "lat_min must not exceed lat_max";
  return null;
}
