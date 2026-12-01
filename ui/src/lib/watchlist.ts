/**
 * Watchlist store — named watchlists persisted via the Tauri preset
 * filesystem with a localStorage fallback.
 *
 * Shape (v2): `{ version: 2, activeId, lists: [{ id, name, rows }] }`. `rows`
 * mirrors the active list so older readers keep working. The v1 shape
 * `{ rows }` is migrated on read into a single default list, so existing
 * users keep every symbol they had.
 *
 * The exported single-list API (`loadWatchlist`, `saveWatchlist`,
 * `addSymbol`, `removeSymbol`, `isWatched`, `useIsWatched`, …) always acts on
 * the ACTIVE list. Multi-list operations take an explicit list id.
 */
import { useSyncExternalStore } from "react";
import { invoke, isInTauri } from "./tauri";
import { safeReadLocal, safeWriteLocal } from "./safe-storage";

const KEY = "showme.watchlist";
export const DEFAULT_WATCHLIST_ID = "default";
export const DEFAULT_WATCHLIST_NAME = "Watchlist";
export const MAX_WATCHLISTS = 20;
export const MAX_SYMBOLS_PER_WATCHLIST = 500;

export interface WatchlistRow {
  symbol: string;
  label?: string;
  added_at?: string;
}

export interface WatchlistGroup {
  id: string;
  name: string;
  rows: WatchlistRow[];
}

export interface WatchlistStore {
  activeId: string;
  lists: WatchlistGroup[];
}

export interface WatchlistSummary {
  id: string;
  name: string;
  count: number;
  active: boolean;
}

/** Result of a bulk symbol import (CSV or paste). */
export interface WatchlistImportResult {
  added: string[];
  duplicates: string[];
  invalid: string[];
  /** Valid tickers that were not added because the list is full. */
  limited: string[];
  rows: WatchlistRow[];
}

const SYMBOL_PATTERN = /^[A-Z0-9][A-Z0-9^.=\-:/]{0,19}$/;

/** Normalize a typed or imported ticker: trim + uppercase. */
export function normalizeWatchSymbol(raw: string): string {
  return String(raw ?? "").trim().toUpperCase();
}

/** True when the normalized ticker is safe to store and quote. */
export function isValidWatchSymbol(sym: string): boolean {
  return SYMBOL_PATTERN.test(sym);
}

function newListId(): string {
  return `wl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function cleanRows(value: unknown): WatchlistRow[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: WatchlistRow[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const sym = normalizeWatchSymbol((raw as { symbol?: unknown }).symbol as string);
    if (!sym || seen.has(sym)) continue;
    seen.add(sym);
    const row: WatchlistRow = { symbol: sym };
    const label = (raw as { label?: unknown }).label;
    const added = (raw as { added_at?: unknown }).added_at;
    if (typeof label === "string" && label) row.label = label;
    if (typeof added === "string" && added) row.added_at = added;
    out.push(row);
  }
  return out;
}

/**
 * Normalize any stored value (v1 `{rows}`, v2 `{lists}`, or junk) into a valid
 * store. Always returns at least one list and an `activeId` that exists.
 */
export function normalizeWatchlistStore(raw: unknown): WatchlistStore {
  const value = (raw && typeof raw === "object" ? raw : {}) as {
    lists?: unknown;
    activeId?: unknown;
    rows?: unknown;
  };
  let lists: WatchlistGroup[] = [];
  if (Array.isArray(value.lists)) {
    const seenIds = new Set<string>();
    for (const item of value.lists) {
      if (!item || typeof item !== "object") continue;
      const it = item as { id?: unknown; name?: unknown; rows?: unknown };
      const id = typeof it.id === "string" && it.id ? it.id : newListId();
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const name =
        typeof it.name === "string" && it.name.trim() ? it.name.trim().slice(0, 40) : "Untitled";
      lists.push({ id, name, rows: cleanRows(it.rows) });
    }
  }
  if (lists.length === 0) {
    // v1 shape or empty: the old single list becomes the default list.
    lists = [{ id: DEFAULT_WATCHLIST_ID, name: DEFAULT_WATCHLIST_NAME, rows: cleanRows(value.rows) }];
  }
  lists = lists.slice(0, MAX_WATCHLISTS);
  const activeId =
    typeof value.activeId === "string" && lists.some((l) => l.id === value.activeId)
      ? value.activeId
      : lists[0].id;
  return { activeId, lists };
}

function readLocal(): WatchlistStore {
  const raw = safeReadLocal<unknown>(KEY, { rows: [] }, {
    label: "Watchlist",
    validate: (v): v is unknown =>
      Boolean(
        v &&
          typeof v === "object" &&
          (Array.isArray((v as { rows?: unknown }).rows) ||
            Array.isArray((v as { lists?: unknown }).lists)),
      ),
  });
  return normalizeWatchlistStore(raw);
}

function writeLocal(store: WatchlistStore): void {
  // HIGH FIX (audit S14): channel the localStorage write through
  // safeWriteLocal so a QuotaExceededError surfaces a single, accurate
  // toast instead of silently dropping the row.
  safeWriteLocal(KEY, toPersisted(store), { label: "Watchlist" });
}

function toPersisted(store: WatchlistStore): Record<string, unknown> {
  const active = store.lists.find((l) => l.id === store.activeId) ?? store.lists[0];
  return { version: 2, activeId: store.activeId, lists: store.lists, rows: active.rows };
}

async function readTauri(): Promise<WatchlistStore | null> {
  if (!isInTauri()) return null;
  try {
    const v = await invoke<unknown>("read_preset", { name: "watchlist" });
    return v ? normalizeWatchlistStore(v) : null;
  } catch {
    return null;
  }
}

async function writeTauri(store: WatchlistStore): Promise<boolean> {
  if (!isInTauri()) return false;
  try {
    await invoke("write_preset", { name: "watchlist", content: toPersisted(store) });
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Reactive cache — single source of truth for synchronous reads.      */
/* ------------------------------------------------------------------ */

const listeners = new Set<() => void>();
let cache: WatchlistStore | null = null;
let initialLoad: Promise<WatchlistStore> | null = null;

function activeRowsOf(store: WatchlistStore): WatchlistRow[] {
  return (store.lists.find((l) => l.id === store.activeId) ?? store.lists[0]).rows;
}

function publish(store: WatchlistStore): void {
  // Notify only on a real change. A listener may reload the watchlist (MSENT
  // does: subscribe -> loadWatchlist); if every load published, that reload
  // would publish again and spin the event loop forever (the page froze).
  const changed = cache === null || JSON.stringify(cache) !== JSON.stringify(store);
  cache = store;
  if (!changed) return;
  for (const listener of listeners) listener();
}

export function subscribeWatchlist(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Load the full multi-list store (Tauri preferred, local fallback). */
export async function loadWatchlistStore(): Promise<WatchlistStore> {
  const remote = await readTauri();
  const store = remote ?? readLocal();
  publish(store);
  return store;
}

async function persist(store: WatchlistStore): Promise<void> {
  if (!(await writeTauri(store))) writeLocal(store);
  publish(store);
}

/** Synchronous snapshot of the full store; null until hydrated. */
export function getWatchlistStoreSnapshot(): WatchlistStore | null {
  return cache;
}

/** Synchronous summary list for pickers and sidebars. */
export function listWatchlists(): WatchlistSummary[] {
  const store = cache ?? normalizeWatchlistStore(null);
  return store.lists.map((l) => ({
    id: l.id,
    name: l.name,
    count: l.rows.length,
    active: l.id === store.activeId,
  }));
}

/** Read the active list rows; Tauri preferred, local fallback. */
export async function loadWatchlist(): Promise<WatchlistRow[]> {
  const store = await loadWatchlistStore();
  return activeRowsOf(store);
}

export async function saveWatchlist(rows: WatchlistRow[]): Promise<void> {
  return enqueue(async () => {
    const store = await loadWatchlistStore();
    await persist(replaceRows(store, store.activeId, cleanRows(rows)));
  });
}

function replaceRows(store: WatchlistStore, listId: string, rows: WatchlistRow[]): WatchlistStore {
  return {
    ...store,
    lists: store.lists.map((l) => (l.id === listId ? { ...l, rows } : l)),
  };
}

/**
 * The last published active-list rows (null before any load or save). A subscriber reads this
 * instead of calling `loadWatchlist()`: a load publishes, so reloading from a listener loops forever.
 */
export function watchlistSnapshot(): WatchlistRow[] | null {
  return cache ? activeRowsOf(cache) : null;
}

/** Synchronous membership check against the active list of the cache. */
export function isWatched(symbol: string): boolean {
  const sym = normalizeWatchSymbol(symbol);
  if (!sym || !cache) return false;
  return activeRowsOf(cache).some((r) => r.symbol === sym);
}

/**
 * One-shot hydration for components that mount before any other surface
 * has read the store (PaneChrome mounts with the desk). Shares a single
 * in-flight read across every caller; a failed read resolves empty so a
 * mount can never hang.
 */
export function ensureWatchlistLoaded(): Promise<WatchlistRow[]> {
  if (!initialLoad) {
    initialLoad = loadWatchlistStore().catch(() => normalizeWatchlistStore(null));
  }
  return initialLoad.then(activeRowsOf);
}

/** Test-only: reset the module cache + in-flight hydration promise. */
export function resetWatchlistStoreForTests(): void {
  cache = null;
  initialLoad = null;
  listeners.clear();
}

/**
 * React binding for the toggle. Returns false (not watched) until the
 * store is hydrated, then tracks every publish.
 */
export function useIsWatched(symbol?: string): boolean {
  const sym = symbol ? normalizeWatchSymbol(symbol) : "";
  return useSyncExternalStore(
    subscribeWatchlist,
    () => (sym ? isWatched(sym) : false),
    () => false,
  );
}

/** React binding for the full store (lists, active id, rows). */
export function useWatchlistStore(): WatchlistStore | null {
  return useSyncExternalStore(
    subscribeWatchlist,
    () => cache,
    () => null,
  );
}

/**
 * Bundle D / TOCTOU-01. Module-level serializer for read-modify-write paths.
 *
 * `addSymbol("AAPL")` and `addSymbol("MSFT")` fired concurrently used to
 * both `loadWatchlist()` against the *same* baseline, both append, both
 * `saveWatchlist()` — second write clobbers the first. Funnelling every
 * mutator through this queue means the second one waits for the first to
 * publish before re-reading the freshest rows. Order matches call order.
 */
let _writeQueue: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const next = _writeQueue.then(task, task);
  // Keep the queue chain alive even if a task throws; never block future writes.
  _writeQueue = next.catch(() => undefined);
  return next;
}

/* ------------------------------------------------------------------ */
/* Single-list mutators (act on the active list).                      */
/* ------------------------------------------------------------------ */

export async function addSymbol(symbol: string, label?: string): Promise<WatchlistRow[]> {
  const store = await addSymbolToList(
    (await loadWatchlistStore()).activeId,
    symbol,
    label,
  );
  return activeRowsOf(store);
}

export async function removeSymbol(symbol: string): Promise<WatchlistRow[]> {
  const store = await removeSymbolFromList(
    (await loadWatchlistStore()).activeId,
    symbol,
  );
  return activeRowsOf(store);
}

export async function clearWatchlist(): Promise<void> {
  return enqueue(async () => {
    const store = await loadWatchlistStore();
    await persist(replaceRows(store, store.activeId, []));
    if (typeof localStorage !== "undefined") localStorage.removeItem(KEY);
  });
}

/* ------------------------------------------------------------------ */
/* Multi-list operations.                                              */
/* ------------------------------------------------------------------ */

/** Add one symbol to a specific list. Duplicates are ignored. */
export async function addSymbolToList(
  listId: string,
  symbol: string,
  label?: string,
): Promise<WatchlistStore> {
  return enqueue(async () => {
    const sym = normalizeWatchSymbol(symbol);
    const store = await loadWatchlistStore();
    const list = store.lists.find((l) => l.id === listId);
    if (!sym || !list || !isValidWatchSymbol(sym)) return store;
    if (list.rows.some((r) => r.symbol === sym)) return store;
    if (list.rows.length >= MAX_SYMBOLS_PER_WATCHLIST) return store;
    const row: WatchlistRow = { symbol: sym, added_at: new Date().toISOString() };
    if (label) row.label = label;
    const next = replaceRows(store, listId, [...list.rows, row]);
    await persist(next);
    return next;
  });
}

export async function removeSymbolFromList(listId: string, symbol: string): Promise<WatchlistStore> {
  return enqueue(async () => {
    const sym = normalizeWatchSymbol(symbol);
    const store = await loadWatchlistStore();
    const list = store.lists.find((l) => l.id === listId);
    if (!list) return store;
    const rows = list.rows.filter((r) => r.symbol !== sym);
    if (rows.length === list.rows.length) return store;
    const next = replaceRows(store, listId, rows);
    await persist(next);
    return next;
  });
}

/**
 * Bulk add (CSV import, paste). Returns what was added, what was already
 * present, and what was rejected as an invalid ticker — never a silent drop.
 */
export async function importSymbolsToList(
  listId: string,
  symbols: readonly string[],
): Promise<WatchlistImportResult> {
  return enqueue(async () => {
    const store = await loadWatchlistStore();
    const list = store.lists.find((l) => l.id === listId);
    const added: string[] = [];
    const duplicates: string[] = [];
    const invalid: string[] = [];
    const limited: string[] = [];
    if (!list) return { added, duplicates, invalid, limited, rows: [] };
    const rows = [...list.rows];
    const present = new Set(rows.map((r) => r.symbol));
    for (const raw of symbols) {
      const sym = normalizeWatchSymbol(raw);
      if (!sym) continue;
      if (!isValidWatchSymbol(sym)) {
        invalid.push(String(raw).trim());
        continue;
      }
      if (present.has(sym)) {
        duplicates.push(sym);
        continue;
      }
      if (rows.length >= MAX_SYMBOLS_PER_WATCHLIST) {
        limited.push(sym);
        continue;
      }
      present.add(sym);
      rows.push({ symbol: sym, added_at: new Date().toISOString() });
      added.push(sym);
    }
    const next = replaceRows(store, listId, rows);
    if (added.length > 0) await persist(next);
    return { added, duplicates, invalid, limited, rows };
  });
}

export async function createWatchlist(name: string): Promise<WatchlistGroup | null> {
  return enqueue(async () => {
    const store = await loadWatchlistStore();
    if (store.lists.length >= MAX_WATCHLISTS) return null;
    const cleanName = name.trim().slice(0, 40) || "Untitled";
    const group: WatchlistGroup = { id: newListId(), name: cleanName, rows: [] };
    await persist({ activeId: group.id, lists: [...store.lists, group] });
    return group;
  });
}

export async function renameWatchlist(listId: string, name: string): Promise<void> {
  return enqueue(async () => {
    const clean = name.trim().slice(0, 40);
    if (!clean) return;
    const store = await loadWatchlistStore();
    await persist({
      ...store,
      lists: store.lists.map((l) => (l.id === listId ? { ...l, name: clean } : l)),
    });
  });
}

/**
 * Delete a list. The last remaining list cannot be deleted, so the store
 * always has an active list.
 */
export async function deleteWatchlist(listId: string): Promise<boolean> {
  return enqueue(async () => {
    const store = await loadWatchlistStore();
    if (store.lists.length <= 1) return false;
    const lists = store.lists.filter((l) => l.id !== listId);
    if (lists.length === store.lists.length) return false;
    const activeId = store.activeId === listId ? lists[0].id : store.activeId;
    await persist({ activeId, lists });
    return true;
  });
}

export async function setActiveWatchlist(listId: string): Promise<void> {
  return enqueue(async () => {
    const store = await loadWatchlistStore();
    if (!store.lists.some((l) => l.id === listId) || store.activeId === listId) return;
    await persist({ ...store, activeId: listId });
  });
}

/** Move a list from one index to another (sidebar reorder). */
export async function moveWatchlist(fromIndex: number, toIndex: number): Promise<void> {
  return enqueue(async () => {
    const store = await loadWatchlistStore();
    const n = store.lists.length;
    if (fromIndex === toIndex || fromIndex < 0 || fromIndex >= n) return;
    const target = Math.max(0, Math.min(n - 1, toIndex));
    const lists = [...store.lists];
    const [moved] = lists.splice(fromIndex, 1);
    lists.splice(target, 0, moved);
    await persist({ ...store, lists });
  });
}

/** Test-only helper that exposes the in-memory cache's active rows. */
export function __activeRowsForTests(): WatchlistRow[] {
  return cache ? activeRowsOf(cache) : [];
}
