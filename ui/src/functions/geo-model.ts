/**
 * GEO — pure model for the Geopolitical Events Map pane.
 *
 * Turns the backend payload into map markers, country shading values, centroid
 * placements for country-level events, CSV rows and honest source notices. No
 * React here, so every rule is unit-tested in isolation.
 *
 * Honesty rules encoded here:
 * - A country with no count is absent from the shading map, never shaded zero.
 * - Country-level events are placed at the country centroid and labelled as such.
 * - A null geocoded share renders as an em dash, never as 0%.
 */
import { countryCentroid, countryKey, worldCountries, type LonLat } from "@/viz";

export const GEO_WINDOWS = ["24h", "7d", "30d"] as const;
export type GeoWindow = (typeof GEO_WINDOWS)[number];

export const GEO_CATEGORIES = [
  "all",
  "conflict",
  "diplomacy",
  "economy",
  "regulation",
  "security",
  "crypto",
  "other",
] as const;
export type GeoCategory = (typeof GEO_CATEGORIES)[number];

export const GEO_CATEGORY_LABELS: Record<string, string> = {
  all: "All categories",
  conflict: "Conflict",
  diplomacy: "Diplomacy",
  economy: "Economy",
  regulation: "Regulation",
  security: "Security",
  crypto: "Crypto",
  other: "Other",
  location: "Location",
  country: "Country",
};

export const GEO_AUTO_REFRESH_MS = 5 * 60 * 1000;

export interface GeoFilters {
  window: GeoWindow;
  category: GeoCategory;
  country: string;
  city: string;
  keyword: string;
}

export interface GeoEvent {
  id: string;
  title: string | null;
  category: string | null;
  summary: string | null;
  countries: string[];
  country_names: string[];
  when_utc: string | null;
  undated: boolean;
  lat: number | null;
  lon: number | null;
  precision: "point" | "country" | "none" | null;
  impact: string | null;
  fatalities: number | null;
  url: string | null;
  publisher: string | null;
  source: string | null;
}

export interface GeoLocation {
  id: string;
  name: string | null;
  lat: number;
  lon: number;
  /** Events at this place in the export window. */
  count: number | null;
  url: string | null;
  precision: "point";
  source: string;
  /** GEO category of the place's most frequent CAMEO root. */
  category?: string | null;
  /** CAMEO root label of the most frequent event type (e.g. "Fight"). */
  event_type?: string | null;
  mentions?: number | null;
  /** Mean Goldstein scale (-10 conflict .. +10 cooperation). */
  goldstein?: number | null;
  /** Mean article tone. */
  tone?: number | null;
  when_utc?: string | null;
}

export interface GeoHotspot {
  iso2: string;
  name: string;
  count: number;
  undated: number;
  bucket: "hour" | "day";
  sparkline: { t: string; count: number }[];
}

export interface GeoSourceState {
  id: string;
  status: "ok" | "error" | "skipped" | "configured" | "key_missing" | string;
  count: number | null;
  reason: string | null;
}

export interface GeoKpis {
  events: number;
  geocoded_events: number;
  geocoded_share: number | null;
  country_level_events: number;
  countries: number;
  locations: number;
  categories: { category: string; label: string; count: number }[];
}

export interface GeoPayload {
  status: "ok" | "empty" | "provider_unavailable" | "input_error" | string;
  as_of?: string | null;
  window?: GeoWindow | string;
  filters?: {
    category?: string;
    country?: string | null;
    city?: string | null;
    keyword?: string | null;
  };
  kpis?: GeoKpis | null;
  events?: GeoEvent[];
  events_total?: number;
  locations?: GeoLocation[];
  hotspots?: GeoHotspot[];
  country_counts?: Record<string, number>;
  sources?: GeoSourceState[];
  acled?: { status?: string; reason?: string | null } | null;
  notes?: string[];
  next_actions?: string[];
  reason?: string | null;
  methodology?: string;
}

export interface MapMarkerLike {
  id: string;
  lat: number;
  lon: number;
  label: string;
  value?: number | null;
  category?: string;
  detail?: string[];
}

export const DEFAULT_FILTERS: GeoFilters = {
  window: "7d",
  category: "all",
  country: "",
  city: "",
  keyword: "",
};

/** Trim the free-text filters and drop anything that is not a known option. */
export function normalizeFilters(draft: Partial<GeoFilters>): GeoFilters {
  const window = (GEO_WINDOWS as readonly string[]).includes(String(draft.window))
    ? (draft.window as GeoWindow)
    : DEFAULT_FILTERS.window;
  const category = (GEO_CATEGORIES as readonly string[]).includes(String(draft.category))
    ? (draft.category as GeoCategory)
    : DEFAULT_FILTERS.category;
  return {
    window,
    category,
    country: String(draft.country ?? "").trim(),
    city: String(draft.city ?? "").trim(),
    keyword: String(draft.keyword ?? "").trim(),
  };
}

/** Marker ids are namespaced so a click can be routed back to its row or country. */
export function markerId(kind: "evt" | "loc" | "country", key: string): string {
  return `${kind}:${key}`;
}

export function parseMarkerId(
  id: string,
): { kind: "evt" | "loc" | "country"; key: string } | null {
  const idx = id.indexOf(":");
  if (idx < 0) return null;
  const kind = id.slice(0, idx);
  if (kind !== "evt" && kind !== "loc" && kind !== "country") return null;
  return { kind, key: id.slice(idx + 1) };
}

function finiteCoord(lat: unknown, lon: unknown): boolean {
  return (
    typeof lat === "number" &&
    typeof lon === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lon)
  );
}

/** ISO2 → centroid lon/lat from the bundled Natural Earth shapes. Unknown codes are absent. */
export function buildCentroids(iso2s: readonly string[]): Map<string, LonLat> {
  const wanted = new Set(iso2s.map((c) => c.toUpperCase()));
  const out = new Map<string, LonLat>();
  if (wanted.size === 0) return out;
  for (const country of worldCountries()) {
    const key = countryKey(country, "iso2");
    if (!key || !wanted.has(key.toUpperCase()) || out.has(key.toUpperCase())) continue;
    const centroid = countryCentroid(country);
    if (centroid) out.set(key.toUpperCase(), centroid);
  }
  return out;
}

/**
 * Country shading values: only countries with a real count. The full per-country counts
 * from the payload shade every tagged country; the hotspot ranking (top N) is the fallback
 * for a payload that does not carry them.
 */
export function countryValues(
  hotspots: readonly GeoHotspot[],
  countryCounts?: Readonly<Record<string, number>> | null,
): Record<string, number> {
  const out: Record<string, number> = {};
  if (countryCounts) {
    for (const [iso, count] of Object.entries(countryCounts)) {
      if (iso && Number.isFinite(count) && count > 0) out[iso.toUpperCase()] = count;
    }
    return out;
  }
  for (const h of hotspots) {
    if (h.iso2 && Number.isFinite(h.count)) out[h.iso2.toUpperCase()] = h.count;
  }
  return out;
}

/**
 * A source link is rendered only when it is a plain http(s) URL. Feed-supplied values such as
 * javascript: or data: links never reach an href.
 */
export function safeHttpUrl(url: string | null | undefined): string | null {
  const text = String(url ?? "").trim();
  if (!text) return null;
  try {
    const parsed = new URL(text);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/**
 * Map markers: geocoded places and events at their own coordinates, plus one
 * centroid marker per hotspot country for country-level evidence.
 */
export function buildMapMarkers(
  events: readonly GeoEvent[],
  locations: readonly GeoLocation[],
  hotspots: readonly GeoHotspot[],
  centroids: ReadonlyMap<string, LonLat>,
): MapMarkerLike[] {
  const markers: MapMarkerLike[] = [];
  for (const loc of locations) {
    if (!finiteCoord(loc.lat, loc.lon)) continue;
    markers.push({
      id: markerId("loc", loc.id),
      lat: loc.lat,
      lon: loc.lon,
      label: loc.name || "Place",
      value: loc.count,
      category: "location",
      detail: [
        loc.count == null ? "Document count not reported" : `${loc.count} documents`,
        "Source: GDELT event export (coordinates, last 2 h)",
      ],
    });
  }
  for (const ev of events) {
    if (!finiteCoord(ev.lat, ev.lon)) continue;
    markers.push({
      id: markerId("evt", ev.id),
      lat: ev.lat as number,
      lon: ev.lon as number,
      label: ev.title || "Event",
      value: null,
      category: ev.category ?? "other",
      detail: [
        ev.when_utc ? `When: ${ev.when_utc}` : "Undated",
        `Source: ${ev.source ?? "feed"}`,
      ],
    });
  }
  for (const h of hotspots) {
    const at = centroids.get(h.iso2.toUpperCase());
    if (!at) continue;
    markers.push({
      id: markerId("country", h.iso2.toUpperCase()),
      lat: at[1],
      lon: at[0],
      label: h.name,
      value: h.count,
      category: "country",
      detail: [
        `${h.count} country-level events`,
        "Placed at the country centroid, not an event location",
      ],
    });
  }
  return markers;
}

export function formatShare(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${Math.round(value * 100)}%`;
}

export function formatAsOf(iso: string | null | undefined): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "—";
  return `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Event time for the table: date and minute in UTC, or "undated". */
export function formatWhen(iso: string | null | undefined): string {
  if (!iso) return "undated";
  return formatAsOf(iso);
}

export function precisionLabel(p: GeoEvent["precision"]): string {
  if (p === "point") return "point";
  if (p === "country") return "country";
  return "none";
}

/** Human line for each upstream, so the pane names what is missing. */
export function sourceLabel(id: string): string {
  switch (id) {
    case "gdelt_doc":
      return "GDELT DOC headlines";
    case "gdelt_geo":
      return "GDELT event places";
    case "acled":
      return "ACLED coded events";
    default:
      return id;
  }
}

export function sourceNotice(source: GeoSourceState): string {
  const label = sourceLabel(source.id);
  if (source.status === "ok") return `${label}: ${source.count ?? 0} rows`;
  if (source.status === "skipped") return `${label}: skipped`;
  if (source.status === "key_missing") return `${label}: key missing`;
  if (source.status === "configured") return `${label}: configured`;
  return `${label}: unavailable${source.reason ? ` (${source.reason})` : ""}`;
}

/** Rows for the CSV export of the event table. Header order is fixed. */
export const GEO_CSV_HEADER = [
  "title",
  "category",
  "countries",
  "when_utc",
  "precision",
  "lat",
  "lon",
  "source",
  "publisher",
  "url",
] as const;

export function eventsCsvRows(events: readonly GeoEvent[]): (string | number | null)[][] {
  return events.map((e) => [
    e.title,
    e.category,
    (e.country_names?.length ? e.country_names : e.countries).join("; "),
    e.when_utc,
    e.precision,
    e.lat,
    e.lon,
    e.source,
    e.publisher,
    e.url,
  ]);
}

/** Sort hotspots: count desc, then name for a stable order. */
export function rankHotspots(hotspots: readonly GeoHotspot[]): GeoHotspot[] {
  return [...hotspots].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/** Autocomplete options for the country field: real names from the shape catalogue. */
export function countryOptions(): { iso2: string; name: string }[] {
  const out: { iso2: string; name: string }[] = [];
  const seen = new Set<string>();
  for (const c of worldCountries()) {
    const iso2 = countryKey(c, "iso2");
    if (!iso2 || seen.has(iso2)) continue;
    seen.add(iso2);
    out.push({ iso2, name: c.name });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
