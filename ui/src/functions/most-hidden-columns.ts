/**
 * Persisted hidden-column set for the MOST table.
 *
 * WATCH keeps its hidden set per list; MOST is one table, so its set lives under
 * a single key. Only the columns listed in MOST_HIDEABLE_COLUMNS can be hidden.
 * Rank, symbol, last, change % and volume always show. Storage is a convenience:
 * a failed read or write falls back to showing every column.
 */

export const MOST_HIDEABLE_COLUMNS: readonly string[] = [
  "name",
  "asset_class",
  "exchange",
  "dollar_volume",
  "quote_state",
];

export const MOST_HIDDEN_COLUMNS_KEY = "showme.most.hiddenColumns";

/** Keeps only known hideable keys, drops duplicates, and keeps first-seen order. */
export function sanitizeHiddenColumns(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const value of raw) {
    if (
      typeof value === "string" &&
      MOST_HIDEABLE_COLUMNS.includes(value) &&
      !out.includes(value)
    ) {
      out.push(value);
    }
  }
  return out;
}

/** Reads the saved hidden set. Missing, malformed or unreadable storage means nothing is hidden. */
export function readMostHiddenColumns(): string[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(MOST_HIDDEN_COLUMNS_KEY);
    if (!raw) return [];
    return sanitizeHiddenColumns(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** Writes the hidden set. A storage failure is ignored; the in-memory choice still applies. */
export function writeMostHiddenColumns(hidden: readonly string[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(
      MOST_HIDDEN_COLUMNS_KEY,
      JSON.stringify(sanitizeHiddenColumns([...hidden])),
    );
  } catch {
    /* Convenience only. */
  }
}

/** Flips one key in the set. Keys outside MOST_HIDEABLE_COLUMNS are ignored. */
export function toggleHiddenColumn(hidden: readonly string[], key: string): string[] {
  if (!MOST_HIDEABLE_COLUMNS.includes(key)) return [...hidden];
  return hidden.includes(key) ? hidden.filter((k) => k !== key) : [...hidden, key];
}
