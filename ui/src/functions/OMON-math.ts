/**
 * OMON pure helpers (no React, no DOM): chain moneyness, the strike screener,
 * its URL-query round trip, and intraday snapshot gaps.
 *
 * Honesty rules encoded here: a missing number is `null` and never a zero; a
 * screener criterion that cannot be evaluated (null input) excludes the strike
 * and is counted as `missing`, so the match count is never inflated.
 */

export type OmonSide = "call" | "put";

/** One chain strike as the OMON payload carries it (fields may be null). */
export interface ChainRow {
  strike?: number;
  call_bid?: number | null;
  call_ask?: number | null;
  call_oi?: number | null;
  call_volume?: number | null;
  call_iv?: number | null;
  call_last?: number | null;
  put_bid?: number | null;
  put_ask?: number | null;
  put_oi?: number | null;
  put_volume?: number | null;
  put_iv?: number | null;
  put_last?: number | null;
}

function finite(v: unknown): number | null {
  if (v == null || v === "" || typeof v === "boolean") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Side-aware OI, volume, IV or last price of a chain row (null when unknown). */
export function sideField(
  row: ChainRow,
  side: OmonSide,
  field: "oi" | "volume" | "iv" | "last",
): number | null {
  const key = `${side}_${field}` as keyof ChainRow;
  return finite(row[key]);
}

/**
 * In-the-money test for a strike. Calls are ITM below spot, puts above spot.
 * Unknown spot or strike means "cannot tell", so the answer is false (no tint).
 */
export function isItm(
  strike: number | undefined,
  spot: number | null,
  side: OmonSide,
): boolean {
  const k = finite(strike);
  const s = finite(spot);
  if (k == null || s == null) return false;
  return side === "call" ? k < s : k > s;
}

/** Proportional bar fraction in [0, 1] of a value against the window maximum, or null. */
export function barFraction(value: number | null, max: number | null): number | null {
  const v = finite(value);
  const m = finite(max);
  if (v == null || m == null || m <= 0) return null;
  return Math.min(1, Math.max(0, v / m));
}

/** Index of the row whose strike is nearest to spot (lower strike on a tie), or -1. */
export function atmIndex(rows: readonly ChainRow[], spot: number | null): number {
  const s = finite(spot);
  if (s == null) return -1;
  let best = -1;
  let bestDist = Infinity;
  rows.forEach((r, i) => {
    const k = finite(r.strike);
    if (k == null) return;
    const d = Math.abs(k - s);
    if (
      d < bestDist ||
      (d === bestDist && best >= 0 && k < (finite(rows[best].strike) ?? Infinity))
    ) {
      bestDist = d;
      best = i;
    }
  });
  return best;
}

/* ── screener ─────────────────────────────────────────────────────────── */

export interface ScreenerFilters {
  /** Decimal IV bounds (0.25 = 25%). Null = no bound. */
  ivMin: number | null;
  ivMax: number | null;
  /** Keep strikes within +/- N listed strikes of ATM. Null = no window. */
  atmWindow: number | null;
  /** Minimum open interest on the selected side. */
  minOi: number | null;
  /** Minimum traded volume on the selected side. */
  minVolume: number | null;
}

export const EMPTY_FILTERS: ScreenerFilters = {
  ivMin: null,
  ivMax: null,
  atmWindow: null,
  minOi: null,
  minVolume: null,
};

export interface ScreenerResult {
  /** Rows that pass every active criterion, in chain order. */
  matches: ChainRow[];
  /** Rows considered. */
  total: number;
  /** Rows excluded only because an input needed by an active criterion is null. */
  missing: number;
  /** Set when a criterion cannot be evaluated at all (e.g. ATM window without spot). */
  blocked: string | null;
}

/** Apply the screener to the chain for one side. Pure and order-preserving. */
export function applyScreener(
  rows: readonly ChainRow[],
  spot: number | null,
  side: OmonSide,
  f: ScreenerFilters,
): ScreenerResult {
  const hasIv = f.ivMin != null || f.ivMax != null;
  const hasWindow = f.atmWindow != null;
  const atm = atmIndex(rows, spot);
  if (hasWindow && atm < 0) {
    return {
      matches: [],
      total: rows.length,
      missing: 0,
      blocked: "ATM window needs a spot price",
    };
  }
  const matches: ChainRow[] = [];
  let missing = 0;
  rows.forEach((row, i) => {
    if (hasWindow && Math.abs(i - atm) > (f.atmWindow as number)) return;
    const oi = sideField(row, side, "oi");
    const iv = sideField(row, side, "iv");
    const volume = sideField(row, side, "volume");
    const unknown =
      (f.minOi != null && oi == null) ||
      (f.minVolume != null && volume == null) ||
      (hasIv && iv == null);
    if (unknown) {
      missing += 1;
      return;
    }
    if (f.minOi != null && (oi as number) < f.minOi) return;
    if (f.minVolume != null && (volume as number) < f.minVolume) return;
    if (f.ivMin != null && (iv as number) < f.ivMin) return;
    if (f.ivMax != null && (iv as number) > f.ivMax) return;
    matches.push(row);
  });
  return { matches, total: rows.length, missing, blocked: null };
}

export function isActiveFilter(f: ScreenerFilters): boolean {
  return Object.values(f).some((v) => v != null);
}

/* ── URL query round trip (filters live in the query string, not storage) ─ */

const QUERY_KEYS: Record<keyof ScreenerFilters, string> = {
  ivMin: "ivMin",
  ivMax: "ivMax",
  atmWindow: "atm",
  minOi: "minOi",
  minVolume: "minVol",
};

function numParam(raw: string | null): number | null {
  if (raw == null || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Parse screener filters from a `?a=b` string. Invalid values become null. */
export function filtersFromSearch(search: string): ScreenerFilters {
  const params = new URLSearchParams(search);
  const out = { ...EMPTY_FILTERS } as ScreenerFilters;
  (Object.keys(QUERY_KEYS) as (keyof ScreenerFilters)[]).forEach((k) => {
    out[k] = numParam(params.get(QUERY_KEYS[k]));
  });
  return out;
}

/** Serialize only the active filters; returns "" when nothing is set. */
export function filtersToSearch(f: ScreenerFilters): string {
  const params = new URLSearchParams();
  (Object.keys(QUERY_KEYS) as (keyof ScreenerFilters)[]).forEach((k) => {
    const v = f[k];
    if (v != null && Number.isFinite(v)) params.set(QUERY_KEYS[k], String(v));
  });
  const s = params.toString();
  return s ? `?${s}` : "";
}

/* ── intraday snapshots ───────────────────────────────────────────────── */

export interface IntradayPoint {
  ts: string;
  call_oi: number | null;
  put_oi: number | null;
  call_last: number | null;
  put_last: number | null;
  spot: number | null;
}

/**
 * Number of gaps between consecutive snapshots that are longer than twice the
 * expected interval (a missed poll window). Unparseable timestamps are skipped.
 */
export function countIntradayGaps(
  points: readonly { ts: string }[],
  intervalS: number,
): number {
  if (!(intervalS > 0)) return 0;
  let gaps = 0;
  for (let i = 1; i < points.length; i++) {
    const a = Date.parse(points[i - 1].ts);
    const b = Date.parse(points[i].ts);
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    if (b - a > intervalS * 2000) gaps += 1;
  }
  return gaps;
}

/** Local HH:MM for an ISO timestamp, or an em dash when unparseable. */
export function clockLabel(ts: string | null | undefined): string {
  if (!ts) return "—";
  const t = Date.parse(ts);
  if (!Number.isFinite(t)) return "—";
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/* ── build-up ─────────────────────────────────────────────────────────── */

export const BUILDUP_LABELS: Record<string, string> = {
  long_buildup: "Long build-up",
  short_buildup: "Short build-up",
  short_covering: "Short covering",
  long_unwinding: "Long unwinding",
  flat: "Flat",
};

export interface BuildupRow {
  strike: number;
  side: OmonSide;
  ltp: number | null;
  ltp_prev: number | null;
  ltp_change_pct: number | null;
  oi: number | null;
  oi_prev: number | null;
  oi_change: number | null;
  oi_change_pct: number | null;
  state: string | null;
}

/** State counts over the rows of ONE side (the table shows one side at a time). */
export function buildupCountsForSide(
  rows: readonly BuildupRow[],
  side: OmonSide,
): Record<string, number> {
  const counts: Record<string, number> = Object.fromEntries(
    Object.keys(BUILDUP_LABELS).map((k) => [k, 0]),
  );
  for (const r of rows) {
    if (r.side !== side || r.state == null) continue;
    if (r.state in counts) counts[r.state] += 1;
  }
  return counts;
}

/** Latest snapshot timestamp (the as-of of an intraday series), or null when empty. */
export function lastSnapshotTs(points: readonly { ts: string }[]): string | null {
  let best: string | null = null;
  let bestMs = -Infinity;
  for (const p of points) {
    const t = Date.parse(p.ts);
    if (Number.isFinite(t) && t > bestMs) {
      bestMs = t;
      best = p.ts;
    }
  }
  return best;
}

/** Percent text for a decimal ratio in an input box, without float noise (0.07 -> "7"). */
export function decimalToPctInput(v: number | null): string {
  if (v == null || !Number.isFinite(v)) return "";
  return String(Math.round(v * 1e8) / 1e6);
}

/** Build-up rows for one side, strongest open-interest change first (null last). */
export function rankBuildup(rows: readonly BuildupRow[], side: OmonSide): BuildupRow[] {
  return rows
    .filter((r) => r.side === side)
    .slice()
    .sort((a, b) => {
      const av = a.oi_change == null ? -Infinity : Math.abs(a.oi_change);
      const bv = b.oi_change == null ? -Infinity : Math.abs(b.oi_change);
      if (av !== bv) return bv - av;
      return a.strike - b.strike;
    });
}
