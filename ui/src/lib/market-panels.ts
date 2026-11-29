/**
 * User-built market board: the persisted panel model.
 *
 * A board is an ordered list of named symbol panels placed in three columns,
 * plus the splitter sizes that divide the columns and the panels inside each
 * column. Everything here is pure except the storage helpers, which wrap every
 * read and write in try/catch: a blocked or full storage yields the defaults
 * (reads) or `false` (writes), never a thrown error and never invented data.
 */

export const MARKET_BOARD_VERSION = 1 as const;
export const MARKET_BOARD_STORAGE_KEY = "showme.market-board.v1";
export const BOARD_COLUMN_COUNT = 3;
export const MAX_BOARD_PANELS = 24;
export const MAX_PANEL_SYMBOLS = 60;
/** Distinct symbols across the whole board: every one is polled, so the total is bounded. */
export const MAX_BOARD_SYMBOLS = 150;
export const MAX_PANEL_TITLE = 60;

const SYMBOL_PATTERN = /^[A-Z0-9^][A-Z0-9.\-=^:/_]{0,19}$/;

export interface MarketPanel {
  id: string;
  title: string;
  symbols: string[];
  /** Column index, 0 to BOARD_COLUMN_COUNT - 1. */
  column: number;
  /** Share of its column's height; the weights of one column sum to 1. */
  weight: number;
}

export interface MarketBoard {
  version: typeof MARKET_BOARD_VERSION;
  panels: MarketPanel[];
  /** Share of the board width per column; sums to 1. */
  columnSizes: number[];
}

export interface DefaultPanelSpec {
  id: string;
  title: string;
  symbols: string[];
  column: number;
}

/** Trim, upper-case and validate one ticker. Returns null for anything the quote feed cannot name. */
export function normalizeBoardSymbol(raw: string): string | null {
  const symbol = String(raw ?? "")
    .trim()
    .toUpperCase();
  return SYMBOL_PATTERN.test(symbol) ? symbol : null;
}

function cleanTitle(raw: string): string {
  return String(raw ?? "")
    .trim()
    .slice(0, MAX_PANEL_TITLE);
}

function cleanColumn(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0;
  return Math.min(BOARD_COLUMN_COUNT - 1, Math.max(0, n));
}

function uniqueSymbols(raw: readonly string[]): string[] {
  const out: string[] = [];
  for (const item of raw) {
    const symbol = normalizeBoardSymbol(item);
    if (symbol && !out.includes(symbol)) out.push(symbol);
    if (out.length >= MAX_PANEL_SYMBOLS) break;
  }
  return out;
}

/** Equal split of one unit into `count` shares. */
export function equalShares(count: number): number[] {
  return count > 0 ? Array.from({ length: count }, () => 1 / count) : [];
}

/** Scale positive numbers so they sum to 1; invalid input falls back to equal shares. */
export function normalizeShares(values: readonly number[], count: number): number[] {
  const finite =
    values.length === count && values.every((v) => Number.isFinite(v) && v > 0);
  if (!finite) return equalShares(count);
  const total = values.reduce((sum, v) => sum + v, 0);
  return values.map((v) => v / total);
}

function distinctSymbolCount(panels: readonly MarketPanel[]): number {
  return new Set(panels.flatMap((p) => p.symbols)).size;
}

/** Keep at most MAX_BOARD_SYMBOLS distinct symbols across the board, in panel order; the rest are dropped. */
export function fitSymbolBudget(panels: readonly MarketPanel[]): MarketPanel[] {
  const seen = new Set<string>();
  return panels.map((p) => ({
    ...p,
    symbols: p.symbols.filter((s) => {
      if (seen.has(s)) return true;
      if (seen.size >= MAX_BOARD_SYMBOLS) return false;
      seen.add(s);
      return true;
    }),
  }));
}

/** Give every column's panels normalized weights, keeping the order they already have. */
export function rebalanceWeights(panels: MarketPanel[]): MarketPanel[] {
  const out = panels.map((p) => ({ ...p }));
  for (let column = 0; column < BOARD_COLUMN_COUNT; column += 1) {
    const indices = out.map((p, i) => (p.column === column ? i : -1)).filter((i) => i >= 0);
    const shares = normalizeShares(
      indices.map((i) => out[i].weight),
      indices.length,
    );
    indices.forEach((panelIndex, position) => {
      out[panelIndex] = { ...out[panelIndex], weight: shares[position] };
    });
  }
  return out;
}

/** The board built from the server's default panel catalogue, with equal splits. */
export function defaultBoard(defaults: readonly DefaultPanelSpec[]): MarketBoard {
  const panels: MarketPanel[] = defaults.slice(0, MAX_BOARD_PANELS).map((d) => ({
    id: d.id,
    title: cleanTitle(d.title) || d.id,
    symbols: uniqueSymbols(d.symbols),
    column: cleanColumn(d.column),
    weight: 1,
  }));
  return {
    version: MARKET_BOARD_VERSION,
    panels: rebalanceWeights(fitSymbolBudget(panels)),
    columnSizes: equalShares(BOARD_COLUMN_COUNT),
  };
}

/** Reset is the default board: the same panels, columns and splits as a first visit. */
export function resetBoard(defaults: readonly DefaultPanelSpec[]): MarketBoard {
  return defaultBoard(defaults);
}

/**
 * Validate a value read from storage. Anything malformed returns null, so the
 * caller falls back to the defaults instead of rendering a broken board.
 */
export function parseBoard(raw: unknown): MarketBoard | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== MARKET_BOARD_VERSION || !Array.isArray(record.panels)) return null;
  const seen = new Set<string>();
  const panels: MarketPanel[] = [];
  for (const item of record.panels.slice(0, MAX_BOARD_PANELS)) {
    if (!item || typeof item !== "object") return null;
    const p = item as Record<string, unknown>;
    if (typeof p.id !== "string" || !p.id || seen.has(p.id) || typeof p.title !== "string")
      return null;
    if (!Array.isArray(p.symbols)) return null;
    seen.add(p.id);
    panels.push({
      id: p.id,
      title: cleanTitle(p.title) || p.id,
      symbols: uniqueSymbols(p.symbols.filter((s): s is string => typeof s === "string")),
      column: cleanColumn(p.column),
      weight:
        typeof p.weight === "number" && Number.isFinite(p.weight) && p.weight > 0
          ? p.weight
          : 1,
    });
  }
  const sizes = Array.isArray(record.columnSizes)
    ? record.columnSizes.filter((v): v is number => typeof v === "number")
    : [];
  return {
    version: MARKET_BOARD_VERSION,
    panels: rebalanceWeights(fitSymbolBudget(panels)),
    columnSizes: normalizeShares(sizes, BOARD_COLUMN_COUNT),
  };
}

/** Panels of one column in their on-screen order. */
export function panelsInColumn(board: MarketBoard, column: number): MarketPanel[] {
  return board.panels.filter((p) => p.column === column);
}

/** Every distinct symbol on the board, in panel order. */
export function boardSymbols(board: MarketBoard): string[] {
  const out: string[] = [];
  for (const p of board.panels)
    for (const s of p.symbols) if (!out.includes(s)) out.push(s);
  return out;
}

export type BoardEditError =
  | "limit"
  | "board_limit"
  | "invalid"
  | "duplicate"
  | "missing"
  | "empty_title";

export interface BoardEdit {
  board: MarketBoard;
  error?: BoardEditError;
}

export function addPanel(
  board: MarketBoard,
  input: { title: string; column?: number; symbols?: string[] },
  makeId: () => string = defaultPanelId,
): BoardEdit {
  if (board.panels.length >= MAX_BOARD_PANELS) return { board, error: "limit" };
  const title = cleanTitle(input.title);
  if (!title) return { board, error: "empty_title" };
  const column = cleanColumn(input.column ?? 0);
  const panel: MarketPanel = {
    id: makeId(),
    title,
    symbols: uniqueSymbols(input.symbols ?? []),
    column,
    weight: 1,
  };
  const panels = [...board.panels, panel];
  if (distinctSymbolCount(panels) > MAX_BOARD_SYMBOLS) return { board, error: "board_limit" };
  return { board: { ...board, panels: rebalanceWeights(panels) } };
}

export function editPanel(
  board: MarketBoard,
  id: string,
  patch: { title?: string; symbols?: string[] },
): BoardEdit {
  const index = board.panels.findIndex((p) => p.id === id);
  if (index < 0) return { board, error: "missing" };
  const current = board.panels[index];
  const title = patch.title === undefined ? current.title : cleanTitle(patch.title);
  if (!title) return { board, error: "empty_title" };
  const symbols =
    patch.symbols === undefined ? current.symbols : uniqueSymbols(patch.symbols);
  const panels = board.panels.map((p, i) => (i === index ? { ...p, title, symbols } : p));
  if (distinctSymbolCount(panels) > MAX_BOARD_SYMBOLS) return { board, error: "board_limit" };
  return { board: { ...board, panels } };
}

export function removePanel(board: MarketBoard, id: string): BoardEdit {
  if (!board.panels.some((p) => p.id === id)) return { board, error: "missing" };
  return {
    board: { ...board, panels: rebalanceWeights(board.panels.filter((p) => p.id !== id)) },
  };
}

/** Add one symbol to a panel. Invalid tickers, duplicates and the per-panel limit are named errors. */
export function addSymbolToPanel(board: MarketBoard, id: string, raw: string): BoardEdit {
  const index = board.panels.findIndex((p) => p.id === id);
  if (index < 0) return { board, error: "missing" };
  const symbol = normalizeBoardSymbol(raw);
  if (!symbol) return { board, error: "invalid" };
  const panel = board.panels[index];
  if (panel.symbols.includes(symbol)) return { board, error: "duplicate" };
  if (panel.symbols.length >= MAX_PANEL_SYMBOLS) return { board, error: "limit" };
  const isNewToBoard = !board.panels.some((p) => p.symbols.includes(symbol));
  if (isNewToBoard && distinctSymbolCount(board.panels) >= MAX_BOARD_SYMBOLS)
    return { board, error: "board_limit" };
  const panels = board.panels.map((p, i) =>
    i === index ? { ...p, symbols: [...p.symbols, symbol] } : p,
  );
  return { board: { ...board, panels } };
}

export function removeSymbolFromPanel(
  board: MarketBoard,
  id: string,
  symbol: string,
): BoardEdit {
  const index = board.panels.findIndex((p) => p.id === id);
  if (index < 0) return { board, error: "missing" };
  const panels = board.panels.map((p, i) =>
    i === index ? { ...p, symbols: p.symbols.filter((s) => s !== symbol) } : p,
  );
  return { board: { ...board, panels } };
}

/** Replace the splitter sizes of the columns (already normalized by the caller or here). */
export function setColumnSizes(board: MarketBoard, sizes: number[]): MarketBoard {
  return { ...board, columnSizes: normalizeShares(sizes, BOARD_COLUMN_COUNT) };
}

/** Replace the weights of the panels in one column, in their on-screen order. */
export function setColumnWeights(
  board: MarketBoard,
  column: number,
  weights: number[],
): MarketBoard {
  const ids = panelsInColumn(board, column).map((p) => p.id);
  const shares = normalizeShares(weights, ids.length);
  const weightById = new Map(ids.map((id, i) => [id, shares[i]]));
  return {
    ...board,
    panels: board.panels.map((p) =>
      weightById.has(p.id) ? { ...p, weight: weightById.get(p.id) as number } : p,
    ),
  };
}

function defaultPanelId(): string {
  return `panel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/* ------------------------------------------------------------------ */
/* Storage. Every access is guarded: private windows and blocked site  */
/* data make these throw or return null, and the board still renders.  */
/* ------------------------------------------------------------------ */

export interface BoardStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function boardStorage(): BoardStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The stored board, or null when nothing valid is stored or storage cannot be read. */
export function readStoredBoard(
  storage: BoardStorage | null = boardStorage(),
): MarketBoard | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(MARKET_BOARD_STORAGE_KEY);
    if (!raw) return null;
    return parseBoard(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Persist the board. Returns false when storage refused the write (the board stays usable in memory). */
export function writeStoredBoard(
  board: MarketBoard,
  storage: BoardStorage | null = boardStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(MARKET_BOARD_STORAGE_KEY, JSON.stringify(board));
    return true;
  } catch {
    return false;
  }
}
