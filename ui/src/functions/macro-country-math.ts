/**
 * IMFX and OECD pure helpers: ISO3 country lists, year-range checks and key
 * composition for display. No DOM, no network.
 *
 * Honesty rules: an invalid country code or year range is refused in the pane
 * before any request; a country that is not in the list is never sent.
 */

/** IMF DataMapper accepts up to twelve countries in one request; the backend enforces the same cap. */
export const IMFX_MAX_COUNTRIES = 12;
/** OECD accepts up to ten reference areas in one key; the backend enforces the same cap. */
export const OECD_MAX_COUNTRIES = 10;

const ISO3 = /^[A-Za-z]{3}$/;

/**
 * Upper-case ISO3 codes from a comma, space or semicolon separated text, in
 * order and without duplicates. Returns the valid codes and the rejected parts,
 * so the pane can say which text was not a country code.
 */
export function parseCountryList(
  text: string,
  maxCount: number,
): { codes: string[]; rejected: string[]; overLimit: boolean } {
  const codes: string[] = [];
  const rejected: string[] = [];
  for (const part of text.split(/[\s,;]+/)) {
    if (!part) continue;
    if (!ISO3.test(part)) {
      rejected.push(part);
      continue;
    }
    const code = part.toUpperCase();
    if (!codes.includes(code)) codes.push(code);
  }
  return { codes, rejected, overLimit: codes.length > maxCount };
}

/** Adds or removes one code; adding past the limit is refused by returning the list unchanged. */
export function toggleCountry(
  codes: readonly string[],
  iso3: string,
  maxCount: number,
): string[] {
  if (codes.includes(iso3)) return codes.filter((code) => code !== iso3);
  if (codes.length >= maxCount) return [...codes];
  return [...codes, iso3];
}

/**
 * Explains a bad year range, or returns null when the range can be requested.
 * Blank years mean "the backend default" and are valid.
 */
export function yearRangeProblem(from: string, to: string): string | null {
  const a = from.trim();
  const b = to.trim();
  const start = a === "" ? null : Number(a);
  const end = b === "" ? null : Number(b);
  if (start !== null && (!Number.isInteger(start) || start < 1950 || start > 2100)) {
    return "The first year must be a whole year between 1950 and 2100.";
  }
  if (end !== null && (!Number.isInteger(end) || end < 1950 || end > 2100)) {
    return "The last year must be a whole year between 1950 and 2100.";
  }
  if (start !== null && end !== null && start > end) {
    return "The first year is after the last year.";
  }
  return null;
}

/** Chart and table label for a country row, for example "United States (USA)". */
export function countryLabel(name: string | null | undefined, iso3: string): string {
  const trimmed = (name ?? "").trim();
  return trimmed ? `${trimmed} (${iso3})` : iso3;
}

/** IMF indicator codes are upper-case words with underscores; anything else is not sent. */
export function isIndicatorCode(text: string): boolean {
  return /^[A-Za-z0-9_]{2,40}$/.test(text.trim());
}

/** OECD frequency label for the SDMX FREQ code (A, Q or M). */
export function frequencyLabel(code: string): string {
  if (code === "A") return "annual";
  if (code === "Q") return "quarterly";
  if (code === "M") return "monthly";
  return code;
}
