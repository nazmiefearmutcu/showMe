/**
 * User-saved EQS screens.
 *
 * Pure list operations plus a thin, failure-tolerant localStorage adapter.
 * Storage is a per-viewer convenience: every read and write is wrapped so a
 * blocked or full store degrades to an in-memory list and never throws.
 */

export interface SavedScreen {
  name: string;
  dsl: string;
  universe: string;
  limit: number;
  saved_at: string;
  last_run_at: string | null;
  /** Match count of the most recent run, null until the screen has run. */
  last_matched: number | null;
  /** Match count of the run before the most recent one. */
  previous_matched: number | null;
}

export type NewSavedScreen = Pick<SavedScreen, "name" | "dsl" | "universe" | "limit">;

export const SAVED_SCREENS_KEY = "showme.eqs-saved-screens.v1";

export function normalizeScreenName(name: string): string {
  return name.trim().replace(/\s+/g, " ").slice(0, 40);
}

function isNumberOrNull(v: unknown): v is number | null {
  return v === null || (typeof v === "number" && Number.isFinite(v));
}

function parseEntry(raw: unknown): SavedScreen | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === "string" ? normalizeScreenName(r.name) : "";
  const dsl = typeof r.dsl === "string" ? r.dsl : "";
  if (!name || !dsl.trim()) return null;
  return {
    name,
    dsl,
    universe: typeof r.universe === "string" && r.universe ? r.universe : "SP500",
    limit: typeof r.limit === "number" && r.limit > 0 ? r.limit : 50,
    saved_at: typeof r.saved_at === "string" ? r.saved_at : new Date(0).toISOString(),
    last_run_at: typeof r.last_run_at === "string" ? r.last_run_at : null,
    last_matched: isNumberOrNull(r.last_matched) ? r.last_matched : null,
    previous_matched: isNumberOrNull(r.previous_matched) ? r.previous_matched : null,
  };
}

/** Insert, or replace the screen with the same name (case-insensitive). */
export function upsertSavedScreen(
  list: readonly SavedScreen[],
  screen: NewSavedScreen,
  at: string = new Date().toISOString(),
): { list: SavedScreen[]; replaced: boolean } {
  const name = normalizeScreenName(screen.name);
  const key = name.toLowerCase();
  const entry: SavedScreen = {
    name,
    dsl: screen.dsl,
    universe: screen.universe,
    limit: screen.limit,
    saved_at: at,
    last_run_at: null,
    last_matched: null,
    previous_matched: null,
  };
  const exists = list.some((s) => s.name.toLowerCase() === key);
  if (!exists) return { list: [...list, entry], replaced: false };
  return {
    list: list.map((s) => (s.name.toLowerCase() === key ? entry : s)),
    replaced: true,
  };
}

export function findSavedScreen(
  list: readonly SavedScreen[],
  name: string,
): SavedScreen | undefined {
  const key = normalizeScreenName(name).toLowerCase();
  return list.find((s) => s.name.toLowerCase() === key);
}

export function removeSavedScreen(
  list: readonly SavedScreen[],
  name: string,
): SavedScreen[] {
  const key = normalizeScreenName(name).toLowerCase();
  return list.filter((s) => s.name.toLowerCase() !== key);
}

/** Record a run: the previous latest count moves to previous_matched. */
export function recordScreenRun(
  list: readonly SavedScreen[],
  name: string,
  matched: number,
  at: string = new Date().toISOString(),
): SavedScreen[] {
  const key = normalizeScreenName(name).toLowerCase();
  return list.map((s) =>
    s.name.toLowerCase() === key
      ? { ...s, previous_matched: s.last_matched, last_matched: matched, last_run_at: at }
      : s,
  );
}

/** Change in match count since the previous run, or null when unknown. */
export function matchDelta(screen: SavedScreen): number | null {
  if (screen.last_matched == null || screen.previous_matched == null) return null;
  return screen.last_matched - screen.previous_matched;
}

function safeStorage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export function readSavedScreens(
  storage: Storage | undefined = safeStorage(),
): SavedScreen[] {
  try {
    const raw = storage?.getItem(SAVED_SCREENS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: SavedScreen[] = [];
    for (const item of parsed) {
      const e = parseEntry(item);
      if (e && !out.some((o) => o.name.toLowerCase() === e.name.toLowerCase())) out.push(e);
    }
    return out;
  } catch {
    return [];
  }
}

/** Returns false when the store is unavailable; the caller keeps the in-memory list. */
export function writeSavedScreens(
  list: readonly SavedScreen[],
  storage: Storage | undefined = safeStorage(),
): boolean {
  try {
    storage?.setItem(SAVED_SCREENS_KEY, JSON.stringify(list));
    return true;
  } catch {
    return false;
  }
}
