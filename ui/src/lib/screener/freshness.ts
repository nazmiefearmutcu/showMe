/**
 * EQS freshness line — pure formatting of the provider as-of and cache age the
 * backend reports in response metadata (`as_of`, `as_of_newest`, `cache_age_s`,
 * `as_of_rows`). Nothing here invents a time: a missing value yields no text.
 */

export interface ScreenerFreshness {
  /** Oldest contributing provider fetch (ISO 8601), or null when not reported. */
  asOf: string | null;
  /** Newest contributing provider fetch (ISO 8601), or null. */
  asOfNewest: string | null;
  /** Age in seconds of the oldest contributing record, or null. */
  cacheAgeS: number | null;
  /** How many scanned rows carried a provider timestamp. */
  rows: number;
}

const EMPTY: ScreenerFreshness = { asOf: null, asOfNewest: null, cacheAgeS: null, rows: 0 };

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Reads the freshness keys from response metadata; anything malformed reads as absent. */
export function readFreshness(raw: unknown): ScreenerFreshness {
  if (!raw || typeof raw !== "object") return EMPTY;
  const meta = raw as Record<string, unknown>;
  const age =
    typeof meta.cache_age_s === "number" && Number.isFinite(meta.cache_age_s)
      ? Math.max(0, meta.cache_age_s)
      : null;
  const rows =
    typeof meta.as_of_rows === "number" && Number.isFinite(meta.as_of_rows)
      ? Math.max(0, Math.floor(meta.as_of_rows))
      : 0;
  return {
    asOf: isoOrNull(meta.as_of),
    asOfNewest: isoOrNull(meta.as_of_newest),
    cacheAgeS: age,
    rows,
  };
}

/** HH:MM:SS in UTC, the same clock the received time uses. */
function utcClock(iso: string): string {
  return new Date(iso).toISOString().slice(11, 19);
}

/** "42s" under a minute, then "3m 05s", then "1h 02m". */
export function formatCacheAge(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/**
 * The freshness clause appended after the received time, e.g.
 * " · provider as of 14:02:11 UTC · cache age 42s". Empty when nothing is known.
 */
export function freshnessClause(f: ScreenerFreshness): string {
  const parts: string[] = [];
  if (f.asOf) {
    const newest =
      f.asOfNewest && f.asOfNewest !== f.asOf ? `–${utcClock(f.asOfNewest)}` : "";
    parts.push(`provider as of ${utcClock(f.asOf)}${newest} UTC`);
  }
  if (f.cacheAgeS != null) parts.push(`cache age ${formatCacheAge(f.cacheAgeS)}`);
  return parts.length ? ` · ${parts.join(" · ")}` : "";
}
