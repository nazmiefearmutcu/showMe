/**
 * Geography of the loaded news stories: which countries the stories name, how many stories
 * per country, the mean tone of the scored ones, and how much of the feed could be placed.
 *
 * Placement uses only the rows' own fields: `countries` (ISO codes from the Awareness taxonomy),
 * country- or location-typed `entities` (matched by ISO code or country name) and finite
 * `lat`/`lon` when the feed carries coordinates. A story that matches none of these is NOT
 * placed; it is counted in the total and in the uncovered share, never shown at a guessed spot.
 * Country centroids and names come from the viz kit's bundled Natural Earth geometry (public
 * domain), so no gazetteer is fetched and no key is needed.
 */
import { countryCentroid, worldCountries, type Country, type LonLat } from "@/viz";
import type { NewsRow } from "./news-types";

const LOCATION_ENTITY_TYPES = new Set(["country", "location", "gpe", "geo", "place"]);

/** Filter-key prefix for a coordinate cell, e.g. "pt:41.0,29.0". Country keys are ISO2 codes. */
export const GEO_POINT_PREFIX = "pt:";

/** Coordinate cell key at one decimal place (about 11 km), the same key the map uses. */
export function pointKey(lat: number, lon: number): string {
  // toFixed keeps the sign of values that round to zero ("-0.0"); one cell must have one key.
  const cell = (v: number) => {
    const s = v.toFixed(1);
    return s === "-0.0" ? "0.0" : s;
  };
  return `${cell(lat)},${cell(lon)}`;
}

export interface GeoCountry {
  /** ISO 3166-1 alpha-2, upper case. The same key the feed's country filter uses. */
  iso2: string;
  iso3: string | null;
  name: string;
  /** Stories that place in this country (each story counts once). */
  count: number;
  /** Mean sentiment score over the scored stories in this country, or null when none are scored. */
  meanTone: number | null;
  /** Centroid [lon, lat] from the bundled geometry, or null when the shape has none. */
  centroid: LonLat | null;
}

export interface GeoPoint {
  /** Stable key from the rounded coordinates (see pointKey). */
  id: string;
  lat: number;
  lon: number;
  count: number;
  meanTone: number | null;
}

export interface GeoSummary {
  /** Stories considered (the rows the pane loaded). */
  total: number;
  /** Stories placed in a country or at coordinates. */
  located: number;
  /** Share of stories placed, 0..1, or null when there are no stories (never a zero). */
  coverage: number | null;
  countries: GeoCountry[];
  points: GeoPoint[];
}

interface CountryIndex {
  byCode: Map<string, Country>;
  byName: Map<string, Country>;
}

let indexCache: CountryIndex | null = null;

/** Lookup tables from ISO alpha-2, alpha-3 and names to the bundled countries (built once). */
export function countryIndex(): CountryIndex {
  if (indexCache) return indexCache;
  const byCode = new Map<string, Country>();
  const byName = new Map<string, Country>();
  for (const c of worldCountries()) {
    if (c.iso2) byCode.set(c.iso2.toUpperCase(), c);
    if (c.iso3) byCode.set(c.iso3.toUpperCase(), c);
    if (c.name) byName.set(c.name.trim().toLowerCase(), c);
  }
  indexCache = { byCode, byName };
  return indexCache;
}

/** Resolve a country code or name to a bundled country, or null when it does not match. */
export function resolveCountry(raw: string | null | undefined): Country | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text) return null;
  const idx = countryIndex();
  if (text.length <= 3) {
    const hit = idx.byCode.get(text.toUpperCase());
    if (hit) return hit;
  }
  return idx.byName.get(text.toLowerCase()) ?? null;
}

function finiteScore(row: NewsRow): number | null {
  const v = row.sentiment_score;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function finiteCoord(value: number | null | undefined, limit: number): number | null {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= limit
    ? value
    : null;
}

/** A row's own coordinates when both are finite and in range, otherwise null. */
export function rowPoint(row: NewsRow): { lat: number; lon: number } | null {
  const lat = finiteCoord(row.lat, 90);
  const lon = finiteCoord(row.lon, 180);
  return lat !== null && lon !== null ? { lat, lon } : null;
}

/**
 * Place names that are also a US state or a city, so a location entity with one of these names
 * is NOT placed as the country. "Georgia" in an Atlanta story must not become a dot in the
 * Caucasus. A country-typed entity or an ISO code still places the row.
 */
const AMBIGUOUS_PLACE_NAMES = new Set(["georgia", "congo"]);

/** Countries a row places in, de-duplicated, by ISO2 key. */
export function rowCountries(row: NewsRow): Country[] {
  const found = new Map<string, Country>();
  const take = (raw: string | null | undefined) => {
    const c = resolveCountry(raw);
    if (c?.iso2 && !found.has(c.iso2)) found.set(c.iso2, c);
  };
  const takeLocation = (raw: string | null | undefined) => {
    if (typeof raw === "string" && AMBIGUOUS_PLACE_NAMES.has(raw.trim().toLowerCase())) return;
    take(raw);
  };
  for (const code of row.countries ?? []) take(code);
  for (const e of row.entities ?? []) {
    const type = (e.type ?? "").toLowerCase();
    if (type === "country") {
      take(e.id);
      take(e.name ?? null);
    } else if (LOCATION_ENTITY_TYPES.has(type)) {
      takeLocation(e.id);
      takeLocation(e.name ?? null);
    }
  }
  return [...found.values()];
}

/** Summarise the loaded rows by country and by coordinate. Pure; never invents a location. */
export function geoSummary(rows: readonly NewsRow[]): GeoSummary {
  const countries = new Map<
    string,
    { country: Country; count: number; tone: number; scored: number }
  >();
  const points = new Map<
    string,
    { lat: number; lon: number; count: number; tone: number; scored: number }
  >();
  let located = 0;

  for (const row of rows) {
    const score = finiteScore(row);
    const placed = rowCountries(row);
    const point = rowPoint(row);
    if (placed.length === 0 && !point) continue;
    located += 1;

    for (const country of placed) {
      let hit = countries.get(country.iso2 ?? "");
      if (!hit) {
        hit = { country, count: 0, tone: 0, scored: 0 };
        countries.set(country.iso2 ?? "", hit);
      }
      hit.count += 1;
      if (score !== null) {
        hit.tone += score;
        hit.scored += 1;
      }
    }

    if (point) {
      const key = pointKey(point.lat, point.lon);
      let hit = points.get(key);
      if (!hit) {
        hit = { lat: point.lat, lon: point.lon, count: 0, tone: 0, scored: 0 };
        points.set(key, hit);
      }
      hit.count += 1;
      if (score !== null) {
        hit.tone += score;
        hit.scored += 1;
      }
    }
  }

  const countryList: GeoCountry[] = [...countries.entries()]
    .map(([iso2, hit]) => ({
      iso2,
      iso3: hit.country.iso3,
      name: hit.country.name,
      count: hit.count,
      meanTone: hit.scored > 0 ? hit.tone / hit.scored : null,
      centroid: countryCentroid(hit.country),
    }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const pointList: GeoPoint[] = [...points.entries()]
    .map(([id, hit]) => ({
      id,
      lat: hit.lat,
      lon: hit.lon,
      count: hit.count,
      meanTone: hit.scored > 0 ? hit.tone / hit.scored : null,
    }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));

  return {
    total: rows.length,
    located,
    coverage: rows.length > 0 ? located / rows.length : null,
    countries: countryList,
    points: pointList,
  };
}

/** Coverage as a whole percentage string, or an em dash when there are no stories. */
export function coveragePct(summary: Pick<GeoSummary, "coverage">): string {
  return summary.coverage === null ? "—" : `${Math.round(summary.coverage * 100)}%`;
}

/** Where one row is placed: the countries it names (ISO2 and name) and its coordinates, if any. */
export interface RowPlacement {
  countries: { iso2: string; name: string }[];
  point: { lat: number; lon: number } | null;
}

export function rowPlacement(row: NewsRow): RowPlacement {
  return {
    countries: rowCountries(row).map((c) => ({ iso2: c.iso2 ?? "", name: c.name })),
    point: rowPoint(row),
  };
}

/**
 * Whether a row is located at a geo filter key: a coordinate cell ("pt:<lat>,<lon>", matched at
 * the same one-decimal precision the map uses) or a country ISO2 code the row is placed in.
 * A row with no placement never matches a geo key.
 */
export function rowMatchesGeo(row: NewsRow, key: string): boolean {
  if (key.startsWith(GEO_POINT_PREFIX)) {
    const point = rowPoint(row);
    return (
      point !== null &&
      pointKey(point.lat, point.lon) === key.slice(GEO_POINT_PREFIX.length)
    );
  }
  const upper = key.toUpperCase();
  return rowCountries(row).some((c) => c.iso2 === upper);
}

/** Display name for a geo filter key: a coordinate cell reads "Stories at 41.0,29.0". */
export function geoKeyLabel(key: string): string {
  return key.startsWith(GEO_POINT_PREFIX)
    ? `Stories at ${key.slice(GEO_POINT_PREFIX.length)}`
    : key;
}
