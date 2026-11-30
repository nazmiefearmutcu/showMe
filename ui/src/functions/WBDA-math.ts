/**
 * WBDA pure helpers: country selection limits, the year window, request
 * parameters and the rank label. No React, no network.
 *
 * The limits mirror the backend (wbda.py): at most six countries, a custom
 * window from 1960 to the current year and at most 100 years. The pane checks
 * them first so a bad window never reaches the provider.
 */
import type { TsSeries } from "@/viz";

export const WBDA_DEFAULT_INDICATOR = "NY.GDP.MKTP.CD";
export const WBDA_DEFAULT_COUNTRY = "USA";
export const WBDA_MAX_COUNTRIES = 6;
export const WBDA_FIRST_YEAR = 1960;
export const WBDA_MAX_SPAN = 100;

export const WBDA_YEAR_OPTIONS = ["5", "10", "20", "50", "custom"] as const;
export type WbdaYears = (typeof WBDA_YEAR_OPTIONS)[number];
export const WBDA_YEAR_LABELS: Record<WbdaYears, string> = {
  "5": "5Y",
  "10": "10Y",
  "20": "20Y",
  "50": "50Y",
  custom: "Custom",
};

export interface CountrySelection {
  selected: string[];
  /** True when the pick was refused because the limit of six is reached. */
  blocked: boolean;
}

/** Add or remove an ISO3 code from the comparison; a seventh country is refused, never dropped silently. */
export function toggleCountry(selected: readonly string[], iso3: string): CountrySelection {
  const code = iso3.trim().toUpperCase();
  if (selected.includes(code)) {
    return { selected: selected.filter((item) => item !== code), blocked: false };
  }
  if (selected.length >= WBDA_MAX_COUNTRIES) {
    return { selected: [...selected], blocked: true };
  }
  return { selected: [...selected, code], blocked: false };
}

/** The comma separated countries parameter the backend reads. */
export function countriesParam(selected: readonly string[]): string {
  return selected.join(",");
}

/** A comma or space separated stored value back to a clean list (no duplicates, ISO3 upper case). */
export function parseStoredCountries(raw: string): string[] {
  const out: string[] = [];
  for (const token of raw.split(/[\s,;]+/)) {
    const code = token.trim().toUpperCase();
    if (/^[A-Z]{2,3}$/.test(code) && !out.includes(code)) out.push(code);
  }
  return out.slice(0, WBDA_MAX_COUNTRIES);
}

/** The client's check of a custom window, mirroring the backend. Null when the window is fine. */
export function customWindowError(
  startText: string,
  endText: string,
  currentYear: number,
): string | null {
  if (startText.trim() === "" || endText.trim() === "")
    return "Enter a start year and an end year";
  const start = Number(startText);
  const end = Number(endText);
  if (!Number.isInteger(start) || !Number.isInteger(end))
    return "Enter a start year and an end year";
  if (start < WBDA_FIRST_YEAR || end > currentYear)
    return `Years run from ${WBDA_FIRST_YEAR} to ${currentYear}`;
  if (start > end) return "The start year must not be after the end year";
  if (end - start + 1 > WBDA_MAX_SPAN)
    return `A window can span at most ${WBDA_MAX_SPAN} years`;
  return null;
}

export interface SeriesRequest {
  indicator: string;
  countries: readonly string[];
  years: WbdaYears;
  startYear: string;
  endYear: string;
}

/** Request parameters for the WBDA series mode; custom years are sent only with the custom preset. */
export function seriesParams(request: SeriesRequest): Record<string, unknown> {
  const params: Record<string, unknown> = {
    mode: "series",
    indicator: request.indicator,
    countries: countriesParam(request.countries),
    years: request.years,
  };
  if (request.years === "custom") {
    params.start_year = Number(request.startYear);
    params.end_year = Number(request.endYear);
  }
  return params;
}

/** Indicator search parameters; null while the query is too short to search. */
export function indicatorParams(query: string): Record<string, unknown> | null {
  const text = query.trim().replace(/\s+/g, " ");
  return text.length >= 2 ? { mode: "indicators", query: text } : null;
}

/** Country search parameters; null while the query is too short to search. */
export function countryParams(query: string): Record<string, unknown> | null {
  const text = query.trim().replace(/\s+/g, " ");
  return text.length >= 2 ? { mode: "countries", query: text } : null;
}

/** "2 of 5" for a rank, or an em dash when the rank is not available. */
export function rankLabel(
  rank: number | null | undefined,
  of: number | null | undefined,
): string {
  if (rank == null || of == null || !Number.isFinite(rank) || !Number.isFinite(of))
    return "—";
  return `${rank} of ${of}`;
}

export interface WbdaObservation {
  date: string;
  value: number | null;
}

export interface WbdaSeriesRow {
  id: string;
  label: string;
  observations: readonly WbdaObservation[];
}

/** One overlay line per country; a missing year stays a gap (v: null). */
export function overlaySeries(rows: readonly WbdaSeriesRow[]): TsSeries[] {
  return rows.map((row) => ({
    id: row.id,
    label: row.label,
    points: row.observations.flatMap((item) => {
      const t = Date.parse(item.date);
      if (!Number.isFinite(t)) return [];
      return [
        {
          t,
          v:
            typeof item.value === "number" && Number.isFinite(item.value)
              ? item.value
              : null,
        },
      ];
    }),
  }));
}
