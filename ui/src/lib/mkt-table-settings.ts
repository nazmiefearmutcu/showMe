/**
 * Table settings for the MKT market board: sort, hidden columns, and the
 * debounced persistence that writes them.
 *
 * One settings object covers every panel table on the board, so a sort or a
 * hidden column applies to all panels at once. The object lives under a single
 * storage key and is written through a debounced writer: a burst of header clicks
 * costs one write, a remount inside the quiet window reads the newest pending
 * choice, and page hide flushes whatever is still pending.
 *
 * Honesty: sorting never invents a value. A missing price (null) always sorts
 * last, whatever the direction, so gaps are never mistaken for zero moves.
 * Storage is a convenience; a failed read or write falls back to the defaults.
 */
import { createDebouncedWriter } from "@/lib/debounced-writer";

export const MKT_TABLE_SETTINGS_KEY = "showme.mkt.table-settings";

export const MKT_SORT_KEYS = ["symbol", "name", "last", "chg"] as const;
export type MktSortKey = (typeof MKT_SORT_KEYS)[number];
export type MktSortDir = "ascending" | "descending";
export interface MktSort {
  key: MktSortKey;
  dir: MktSortDir;
}

/** Columns the user may hide. Symbol, last price and the remove control always show. */
export const MKT_HIDEABLE_COLUMNS = ["name", "chg"] as const;
export type MktHideableColumn = (typeof MKT_HIDEABLE_COLUMNS)[number];

export const MKT_COLUMN_LABELS: Record<MktSortKey, string> = {
  symbol: "Symbol",
  name: "Name",
  last: "Last",
  chg: "Chg",
};

export interface MktTableSettings {
  /** The active sort, or null for board order. */
  sort: MktSort | null;
  hidden: MktHideableColumn[];
}

/** The default is the largest move first; gaps still sort last. */
export const DEFAULT_MKT_SORT: MktSort = { key: "chg", dir: "descending" };

export const DEFAULT_MKT_TABLE_SETTINGS: MktTableSettings = {
  sort: DEFAULT_MKT_SORT,
  hidden: [],
};

/** Keeps only known sort keys and hideable columns; malformed input falls back to the defaults. */
export function sanitizeMktTableSettings(raw: unknown): MktTableSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { sort: DEFAULT_MKT_SORT, hidden: [] };
  }
  const obj = raw as Record<string, unknown>;

  let sort: MktSort | null = DEFAULT_MKT_SORT;
  if ("sort" in obj) {
    if (obj.sort === null) {
      sort = null;
    } else if (obj.sort && typeof obj.sort === "object") {
      const s = obj.sort as Record<string, unknown>;
      const keyOk = (MKT_SORT_KEYS as readonly unknown[]).includes(s.key);
      const dirOk = s.dir === "ascending" || s.dir === "descending";
      sort =
        keyOk && dirOk
          ? { key: s.key as MktSortKey, dir: s.dir as MktSortDir }
          : DEFAULT_MKT_SORT;
    }
  }

  const hidden: MktHideableColumn[] = [];
  if (Array.isArray(obj.hidden)) {
    for (const value of obj.hidden) {
      if (
        typeof value === "string" &&
        (MKT_HIDEABLE_COLUMNS as readonly string[]).includes(value) &&
        !hidden.includes(value as MktHideableColumn)
      ) {
        hidden.push(value as MktHideableColumn);
      }
    }
  }
  return { sort, hidden };
}

/** Reads the saved settings from storage. Missing, malformed or blocked storage gives the defaults. */
function readStoredSettings(): MktTableSettings {
  try {
    if (typeof localStorage === "undefined") return { ...DEFAULT_MKT_TABLE_SETTINGS };
    const raw = localStorage.getItem(MKT_TABLE_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_MKT_TABLE_SETTINGS, hidden: [] };
    return sanitizeMktTableSettings(JSON.parse(raw));
  } catch {
    return { sort: DEFAULT_MKT_SORT, hidden: [] };
  }
}

function writeStoredSettings(settings: MktTableSettings): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(
      MKT_TABLE_SETTINGS_KEY,
      JSON.stringify(sanitizeMktTableSettings(settings)),
    );
  } catch {
    /* Convenience only; the in-memory settings still apply. */
  }
}

function clearStoredSettings(): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(MKT_TABLE_SETTINGS_KEY);
  } catch {
    /* Convenience only. */
  }
}

/** Debounced writer for the MKT table settings. One board means one scope. */
export const mktTableWriter = createDebouncedWriter<MktTableSettings>((_scope, value) =>
  writeStoredSettings(value),
);

/** Settings to start with: a pending choice first, then storage, then the defaults. */
export function readMktTableSettings(): MktTableSettings {
  if (mktTableWriter.has(MKT_TABLE_SETTINGS_KEY)) {
    const pending = mktTableWriter.peek(MKT_TABLE_SETTINGS_KEY);
    if (pending) return sanitizeMktTableSettings(pending);
  }
  return readStoredSettings();
}

/** Queues a settings write. A newer choice inside the quiet window replaces the pending one. */
export function queueMktTableSettings(settings: MktTableSettings): void {
  mktTableWriter.queue(MKT_TABLE_SETTINGS_KEY, sanitizeMktTableSettings(settings));
}

if (typeof window !== "undefined") {
  // A pending settings choice is written when the page is hidden or closed.
  window.addEventListener("pagehide", () => mktTableWriter.flush());
}

/** Restores the default sort and columns now, dropping any pending write. */
export function resetMktTableSettings(): MktTableSettings {
  mktTableWriter.cancel(MKT_TABLE_SETTINGS_KEY);
  clearStoredSettings();
  return { sort: DEFAULT_MKT_SORT, hidden: [] };
}

/** The direction a column takes the first time it is sorted: numbers largest first, text A to Z. */
export function defaultDirFor(key: MktSortKey): MktSortDir {
  return key === "last" || key === "chg" ? "descending" : "ascending";
}

/**
 * Header click. A column not yet active takes its default direction. The active
 * column cycles default direction, then the opposite, then board order, then the
 * default again.
 */
export function nextSortFor(current: MktSort | null, key: MktSortKey): MktSort | null {
  const primary = defaultDirFor(key);
  if (current?.key !== key) return { key, dir: primary };
  if (current.dir === primary)
    return { key, dir: primary === "ascending" ? "descending" : "ascending" };
  return null;
}

/** Hide or show one column. Hiding the sorted column drops the sort to board order. */
export function toggleMktHidden(
  settings: MktTableSettings,
  column: MktHideableColumn,
): MktTableSettings {
  const isHidden = settings.hidden.includes(column);
  const hidden = isHidden
    ? settings.hidden.filter((c) => c !== column)
    : [...settings.hidden, column];
  const sort = !isHidden && settings.sort?.key === column ? null : settings.sort;
  return { sort, hidden };
}

/** Columns that show, in table order. */
export function visibleMktColumns(settings: MktTableSettings): MktSortKey[] {
  return MKT_SORT_KEYS.filter(
    (key) =>
      !(MKT_HIDEABLE_COLUMNS as readonly string[]).includes(key) ||
      !settings.hidden.includes(key as MktHideableColumn),
  );
}

/** Plain-language sort for the pane footer, e.g. "Chg, largest first". */
export function describeMktSort(sort: MktSort | null): string {
  if (!sort) return "board order";
  const text = sort.key === "symbol" || sort.key === "name";
  const way =
    sort.dir === "ascending"
      ? text
        ? "A to Z"
        : "lowest first"
      : text
        ? "Z to A"
        : "largest first";
  return `${MKT_COLUMN_LABELS[sort.key]}, ${way}`;
}

/** Minimal row shape the sorter needs. Values are null for a gap. */
export interface MktSortableRow {
  symbol: string;
  name: string;
  price: number | null;
  changePct: number | null;
}

function compareValues(
  a: MktSortableRow,
  b: MktSortableRow,
  key: MktSortKey,
): number | null {
  switch (key) {
    case "symbol":
      return a.symbol.localeCompare(b.symbol);
    case "name":
      return a.name.localeCompare(b.name);
    case "last":
      return numericOrNull(a.price, b.price);
    case "chg":
      return numericOrNull(a.changePct, b.changePct);
  }
}

/** Compares two numbers; null when either side is a gap, so the caller can place gaps. */
function numericOrNull(a: number | null, b: number | null): number | null {
  if (a == null || b == null) return null;
  return a - b;
}

/**
 * Returns a sorted copy. Gaps (null) always come last, in either direction, and
 * ties keep board order. A null sort returns the rows in board order.
 */
export function sortMktRows<T extends MktSortableRow>(
  rows: readonly T[],
  sort: MktSort | null,
): T[] {
  if (!sort) return [...rows];
  const sign = sort.dir === "ascending" ? 1 : -1;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((x, y) => {
      const aGap = gapFor(x.row, sort.key);
      const bGap = gapFor(y.row, sort.key);
      if (aGap !== bGap) return aGap ? 1 : -1;
      const cmp = compareValues(x.row, y.row, sort.key);
      if (cmp === null || cmp === 0) return x.index - y.index;
      return cmp * sign;
    })
    .map((entry) => entry.row);
}

function gapFor(row: MktSortableRow, key: MktSortKey): boolean {
  if (key === "last") return row.price == null;
  if (key === "chg") return row.changePct == null;
  return false;
}
