/**
 * OSA model helpers — pure, no React, no network.
 *
 * Holds the strategy template generator (strikes from the user's entered spot,
 * width, shift and lots), the local strategy library (save / load / delete in
 * this browser only) and the typed view of the backend `analytics` block.
 *
 * Honesty: a template never invents a spot. With no spot the strikes stay
 * null. The library is per-browser localStorage and is labelled that way.
 */

/* ── backend analytics block (mirrors osa.py / _osa_analytics) ─────── */

export interface OsaAnalyticsValue {
  value: number | null;
  state?: "bounded" | "grid_edge" | "unbounded";
}

export interface OsaAnalytics {
  as_of?: string;
  source?: string;
  pricing?: string;
  breakevens?: number[];
  max_gain?: OsaAnalyticsValue;
  max_loss?: OsaAnalyticsValue;
  net_premium?: number | null;
  greeks?: {
    delta?: number | null;
    gamma?: number | null;
    theta?: number | null;
    vega?: number | null;
  };
  greeks_units?: string;
  pop?: {
    value?: number | null;
    sigma?: number | null;
    reason?: string | null;
    method?: string;
  };
  margin?: { value?: number | null; method?: string | null; reason?: string | null };
  target_day?: {
    days?: number | null;
    reason?: string | null;
    curve?: Array<{ spot: number; pnl: number }> | null;
    method?: string;
  };
  contract_multiplier?: number;
}

/* ── templates ─────────────────────────────────────────────────────── */

export type TemplateSide = "CALL" | "PUT";

export interface TemplateLeg {
  /** +1 buy, -1 sell. */
  side: 1 | -1;
  type: TemplateSide;
  /** Strike offset in widths from the anchor (spot + shift). */
  offset: number;
}

export interface TemplateDef {
  id: string;
  label: string;
  legs: TemplateLeg[];
}

export const TEMPLATES: readonly TemplateDef[] = [
  {
    id: "bullCall",
    label: "BULL CALL",
    legs: [
      { side: 1, type: "CALL", offset: 0 },
      { side: -1, type: "CALL", offset: 1 },
    ],
  },
  {
    id: "bearPut",
    label: "BEAR PUT",
    legs: [
      { side: 1, type: "PUT", offset: 0 },
      { side: -1, type: "PUT", offset: -1 },
    ],
  },
  {
    id: "straddle",
    label: "STRADDLE",
    legs: [
      { side: 1, type: "CALL", offset: 0 },
      { side: 1, type: "PUT", offset: 0 },
    ],
  },
  {
    id: "strangle",
    label: "STRANGLE",
    legs: [
      { side: 1, type: "PUT", offset: -1 },
      { side: 1, type: "CALL", offset: 1 },
    ],
  },
  {
    id: "condor",
    label: "IRON CONDOR",
    legs: [
      { side: 1, type: "PUT", offset: -2 },
      { side: -1, type: "PUT", offset: -1 },
      { side: -1, type: "CALL", offset: 1 },
      { side: 1, type: "CALL", offset: 2 },
    ],
  },
];

export interface TemplateInput {
  /** The user-entered spot. null means no strikes can be filled. */
  spot: number | null;
  /** Strike width in price units (user entered). null means not entered. */
  width: number | null;
  /** Shift of the anchor from spot, price units (user entered; default 0). */
  shift: number;
  /** Lots per leg, a positive integer (user entered). */
  lots: number;
}

export interface TemplateLegOut {
  qty: number;
  strike: number | null;
  type: TemplateSide;
  expiry: null;
  vol: null;
}

/**
 * Builds the legs of a template from the entered spot, width, shift and lots.
 * Expiry and vol are always null: a template never guesses them. When spot or
 * width is missing every strike is null, so the backend reports the gap.
 */
export function buildTemplateLegs(
  templateId: string,
  input: TemplateInput,
): TemplateLegOut[] | null {
  const tpl = TEMPLATES.find((t) => t.id === templateId);
  if (!tpl) return null;
  const lots = Number.isFinite(input.lots) && input.lots >= 1 ? Math.round(input.lots) : 1;
  const haveAnchor = input.spot != null && Number.isFinite(input.spot) && input.spot > 0;
  const haveWidth = input.width != null && Number.isFinite(input.width) && input.width > 0;
  const anchor = haveAnchor
    ? (input.spot as number) + (Number.isFinite(input.shift) ? input.shift : 0)
    : null;
  return tpl.legs.map((leg) => {
    const strike =
      anchor != null && haveWidth
        ? roundStrike(anchor + leg.offset * (input.width as number))
        : null;
    return { qty: leg.side * lots, strike, type: leg.type, expiry: null, vol: null };
  });
}

/** Rounds to 2 decimals and drops a non-positive strike (never a zero strike). */
function roundStrike(v: number): number | null {
  const r = Math.round(v * 100) / 100;
  return r > 0 ? r : null;
}

/* ── local strategy library ────────────────────────────────────────── */

export const LIBRARY_KEY = "showme.osa.library";
export const LIBRARY_MAX = 50;

export interface SavedStrategy {
  name: string;
  savedAt: string;
  preset: string;
  legs: Array<{
    qty: number;
    strike: number | null;
    type: TemplateSide;
    expiry: number | null;
    vol: number | null;
    /** Listed expiry as YYYY-MM-DD, needed to resolve an option contract. Optional. */
    expiryDate?: string | null;
  }>;
}

function isSide(v: unknown): v is TemplateSide {
  return v === "CALL" || v === "PUT";
}

function positiveOrNull(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
  return v;
}

/** Keeps only well-formed entries. A bad entry is dropped, never repaired with a default. */
function sanitizeSaved(raw: unknown): SavedStrategy | null {
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.name !== "string" || rec.name.trim() === "") return null;
  if (!Array.isArray(rec.legs)) return null;
  const legs: SavedStrategy["legs"] = [];
  for (const l of rec.legs) {
    if (typeof l !== "object" || l === null) return null;
    const leg = l as Record<string, unknown>;
    if (typeof leg.qty !== "number" || !Number.isFinite(leg.qty) || leg.qty === 0)
      return null;
    if (!isSide(leg.type)) return null;
    const kept: SavedStrategy["legs"][number] = {
      qty: leg.qty,
      strike: positiveOrNull(leg.strike),
      type: leg.type,
      expiry: positiveOrNull(leg.expiry),
      vol: positiveOrNull(leg.vol),
    };
    if (typeof leg.expiryDate === "string" && leg.expiryDate !== "") kept.expiryDate = leg.expiryDate;
    legs.push(kept);
  }
  return {
    name: rec.name.trim(),
    savedAt: typeof rec.savedAt === "string" ? rec.savedAt : "",
    preset: typeof rec.preset === "string" ? rec.preset : "custom",
    legs,
  };
}

/**
 * Converts the server library (snake_case rows from GET /api/osa/strategies)
 * into the local shape. Rows that fail the same checks as local storage are dropped.
 */
export function libraryFromServer(rows: unknown): SavedStrategy[] {
  if (!Array.isArray(rows)) return [];
  const out: SavedStrategy[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const rec = row as Record<string, unknown>;
    const rawLegs = Array.isArray(rec.legs) ? rec.legs : [];
    const legs = rawLegs.map((l) => {
      const leg = typeof l === "object" && l !== null ? (l as Record<string, unknown>) : {};
      const mapped: Record<string, unknown> = {
        qty: leg.qty,
        strike: leg.strike,
        type: leg.type,
        expiry: leg.expiry,
        vol: leg.vol,
      };
      if (typeof leg.expiry_date === "string") mapped.expiryDate = leg.expiry_date;
      return mapped;
    });
    const parsed = sanitizeSaved({ name: rec.name, savedAt: rec.saved_at, preset: rec.preset, legs });
    if (parsed) out.push(parsed);
  }
  return out.slice(0, LIBRARY_MAX);
}

/** Mirrors the library into browser storage so it survives when the app library is unreachable. */
export function mirrorLibrary(items: SavedStrategy[]): boolean {
  return writeLibrary(items.slice(0, LIBRARY_MAX), safeStorage());
}

/** Reads the library. Storage that is blocked or corrupt yields an empty list. */
export function readLibrary(
  storage: Pick<Storage, "getItem"> | undefined = safeStorage(),
): SavedStrategy[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(LIBRARY_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(sanitizeSaved)
      .filter((s): s is SavedStrategy => s !== null)
      .slice(0, LIBRARY_MAX);
  } catch {
    return [];
  }
}

function writeLibrary(
  items: SavedStrategy[],
  storage: Pick<Storage, "setItem"> | undefined,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(LIBRARY_KEY, JSON.stringify(items));
    return true;
  } catch {
    return false;
  }
}

/**
 * Saves a strategy under a name (replacing one with the same name). Returns the
 * new list and whether it was persisted. A name is required; an empty name is
 * refused rather than given a default.
 */
export function saveStrategy(
  items: SavedStrategy[],
  name: string,
  legs: SavedStrategy["legs"],
  preset: string,
  now: Date = new Date(),
  storage: Pick<Storage, "setItem"> | undefined = safeStorage(),
): { items: SavedStrategy[]; persisted: boolean; error: string | null } {
  const clean = name.trim();
  if (clean === "")
    return { items, persisted: false, error: "Enter a name to save this strategy." };
  if (legs.length === 0)
    return { items, persisted: false, error: "Add at least one leg before saving." };
  const entry: SavedStrategy = {
    name: clean,
    savedAt: now.toISOString(),
    preset,
    legs: legs.map((l) => ({ ...l })),
  };
  const next = [entry, ...items.filter((s) => s.name !== clean)].slice(0, LIBRARY_MAX);
  const persisted = writeLibrary(next, storage);
  return {
    items: next,
    persisted,
    error: persisted
      ? null
      : "Browser storage is unavailable; the strategy is kept for this session only.",
  };
}

export function deleteStrategy(
  items: SavedStrategy[],
  name: string,
  storage: Pick<Storage, "setItem"> | undefined = safeStorage(),
): { items: SavedStrategy[]; persisted: boolean } {
  const next = items.filter((s) => s.name !== name);
  return { items: next, persisted: writeLibrary(next, storage) };
}

function safeStorage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/* ── target-day slider bounds ──────────────────────────────────────── */

/** Whole days from now to the first expiry (years * 365), floored, never negative. */
export function maxTargetDays(firstExpiryYears: number | null): number | null {
  if (
    firstExpiryYears == null ||
    !Number.isFinite(firstExpiryYears) ||
    firstExpiryYears <= 0
  )
    return null;
  return Math.floor(firstExpiryYears * 365);
}
