/**
 * Per-scope table layout (column widths and column order) in localStorage.
 *
 * One map under a single key, keyed by scope id (a watchlist id, or "most"),
 * in the same shape as the WATCH hidden-column map. Storage is a convenience:
 * every read and write is wrapped, and a blocked or full store falls back to
 * the declared layout without failing the pane.
 */

export const GRID_LAYOUT_KEY = "showme.grid.layout";
/** Debounce for layout writes, so a column drag does not write on every pixel. */
export const GRID_LAYOUT_SAVE_MS = 250;

export interface GridLayout {
  /** Column widths in px by column key. Missing keys use the declared width. */
  widths: Record<string, number>;
  /** Movable column keys in display order. Missing keys keep their declared place. */
  order: string[];
}

export const EMPTY_GRID_LAYOUT: GridLayout = { widths: {}, order: [] };

type LayoutMap = Record<string, unknown>;

function readMap(): LayoutMap {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(GRID_LAYOUT_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as LayoutMap)
      : {};
  } catch {
    return {};
  }
}

function sanitize(value: unknown): GridLayout {
  if (!value || typeof value !== "object") return EMPTY_GRID_LAYOUT;
  const v = value as { widths?: unknown; order?: unknown };
  const widths: Record<string, number> = {};
  if (v.widths && typeof v.widths === "object" && !Array.isArray(v.widths)) {
    for (const [key, w] of Object.entries(v.widths as Record<string, unknown>)) {
      if (typeof w === "number" && Number.isFinite(w) && w > 0) widths[key] = Math.round(w);
    }
  }
  const order = Array.isArray(v.order)
    ? v.order.filter(
        (k, i, all): k is string => typeof k === "string" && all.indexOf(k) === i,
      )
    : [];
  return { widths, order };
}

/** Saved layout for a scope, or the empty layout when nothing usable is stored. */
export function readGridLayout(scopeId: string): GridLayout {
  if (!scopeId) return EMPTY_GRID_LAYOUT;
  return sanitize(readMap()[scopeId]);
}

/** Writes the layout for one scope, keeping the other scopes intact. */
export function writeGridLayout(scopeId: string, layout: GridLayout): void {
  if (!scopeId) return;
  try {
    if (typeof localStorage === "undefined") return;
    const map = readMap();
    map[scopeId] = { widths: layout.widths, order: layout.order };
    localStorage.setItem(GRID_LAYOUT_KEY, JSON.stringify(map));
  } catch {
    /* Storage is a convenience; the in-memory layout still applies. */
  }
}

export interface GridLayoutSaver {
  /** Schedules a write of the latest layout for a scope (debounced). */
  queue(scopeId: string, layout: GridLayout): void;
  /** Writes any pending layout now (used on unmount so a fresh drag is kept). */
  flush(): void;
  /** Drops any pending write (used by reset, which writes the empty layout itself). */
  cancel(): void;
}

/** Debounced writer. One instance per mounted pane; the timer is cleared on flush. */
export function createGridLayoutSaver(delayMs = GRID_LAYOUT_SAVE_MS): GridLayoutSaver {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: { scopeId: string; layout: GridLayout } | null = null;
  const clear = () => {
    if (timer != null) clearTimeout(timer);
    timer = null;
  };
  const flush = () => {
    clear();
    const next = pending;
    pending = null;
    if (next) writeGridLayout(next.scopeId, next.layout);
  };
  return {
    queue(scopeId, layout) {
      pending = { scopeId, layout };
      clear();
      timer = setTimeout(flush, delayMs);
    },
    flush,
    cancel() {
      clear();
      pending = null;
    },
  };
}

/**
 * Movable column keys in display order: the saved order first (only keys that
 * still exist), then any declared key the save does not mention, in declared order.
 */
export function resolveMovableOrder(
  declared: readonly string[],
  saved: readonly string[] | undefined,
): string[] {
  const known = new Set(declared);
  const out: string[] = [];
  for (const key of saved ?? []) {
    if (known.has(key) && !out.includes(key)) out.push(key);
  }
  for (const key of declared) {
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

/** Moves one key by `delta` positions within the order; out-of-range moves are a no-op. */
export function moveKey(order: readonly string[], key: string, delta: number): string[] {
  const from = order.indexOf(key);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= order.length) return [...order];
  const next = [...order];
  next.splice(from, 1);
  next.splice(to, 0, key);
  return next;
}

/** Full column order: pinned-first keys, the movable middle, then pinned-last keys. */
export function fullColumnOrder(
  pinnedFirst: readonly string[],
  movable: readonly string[],
  pinnedLast: readonly string[],
): string[] {
  return [...pinnedFirst, ...movable, ...pinnedLast];
}
