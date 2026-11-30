/**
 * Pure helpers for the home-grid widgets (no React, no DOM).
 *
 * Honesty rules encoded here: a missing number is `null`, never zero; a
 * ranking only includes symbols with a real change; a YTD return needs a bar
 * from before the year started or it is reported as unavailable.
 */
import type { TsPoint } from "@/viz";
import type { ChainRow } from "@/functions/OMON-math";

export const MAX_SYMBOLS = 20;
/** Cap for the market breadth basket (a 50-name universe plus room to edit). */
export const MAX_BREADTH_SYMBOLS = 60;
const SYMBOL_RE = /^[A-Z0-9^][A-Z0-9.\-=^/]{0,15}$/;

/** Upper-cases, trims, drops invalid and duplicate entries, caps the list. */
export function normalizeSymbolList(input: unknown, max = MAX_SYMBOLS): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") continue;
    const s = raw.trim().toUpperCase();
    if (!SYMBOL_RE.test(s) || out.includes(s)) continue;
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

/** Parses one user-typed symbol; null when it is not a plausible ticker. */
export function parseSymbolInput(raw: string): string | null {
  const s = raw.trim().toUpperCase();
  return SYMBOL_RE.test(s) ? s : null;
}

export function finiteOrNull(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** One quote-like member of a labelled universe. changePct is in percent. */
export interface MemberChange {
  symbol: string;
  changePct: number | null;
}

export interface MoverRow {
  symbol: string;
  changePct: number;
}

export interface MoversResult {
  universe: number;
  priced: number;
  unpriced: string[];
  gainers: MoverRow[];
  losers: MoverRow[];
}

/**
 * Ranks the members of a labelled universe by daily change. Members without a
 * finite change are listed as unpriced and never ranked; zero moves are in
 * neither list.
 */
export function rankMovers(members: readonly MemberChange[], topN = 5): MoversResult {
  const priced: MoverRow[] = [];
  const unpriced: string[] = [];
  for (const m of members) {
    const c = finiteOrNull(m.changePct);
    if (c == null) unpriced.push(m.symbol);
    else priced.push({ symbol: m.symbol, changePct: c });
  }
  const gainers = priced
    .filter((r) => r.changePct > 0)
    .sort((a, b) => b.changePct - a.changePct)
    .slice(0, topN);
  const losers = priced
    .filter((r) => r.changePct < 0)
    .sort((a, b) => a.changePct - b.changePct)
    .slice(0, topN);
  return { universe: members.length, priced: priced.length, unpriced, gainers, losers };
}

/** A move beyond this many percent either way counts as a strong move. */
export const BREADTH_STRONG_MOVE_PCT = 0.3;

export interface Breadth {
  basket: number;
  priced: number;
  advancers: number;
  decliners: number;
  unchanged: number;
  /** Advancers whose move is above +BREADTH_STRONG_MOVE_PCT. */
  strongAdvancers: number;
  /** Decliners whose move is below -BREADTH_STRONG_MOVE_PCT. */
  strongDecliners: number;
  /** advancers / priced, or null when nothing is priced. */
  advanceShare: number | null;
  /** Mean daily change over the priced members (percent), or null. */
  meanChangePct: number | null;
}

export function breadth(members: readonly MemberChange[]): Breadth {
  let priced = 0;
  let advancers = 0;
  let decliners = 0;
  let unchanged = 0;
  let strongAdvancers = 0;
  let strongDecliners = 0;
  let sum = 0;
  for (const m of members) {
    const c = finiteOrNull(m.changePct);
    if (c == null) continue;
    priced += 1;
    sum += c;
    if (c > 0) {
      advancers += 1;
      if (c > BREADTH_STRONG_MOVE_PCT) strongAdvancers += 1;
    } else if (c < 0) {
      decliners += 1;
      if (c < -BREADTH_STRONG_MOVE_PCT) strongDecliners += 1;
    } else {
      unchanged += 1;
    }
  }
  return {
    basket: members.length,
    priced,
    advancers,
    decliners,
    unchanged,
    strongAdvancers,
    strongDecliners,
    advanceShare: priced > 0 ? advancers / priced : null,
    meanChangePct: priced > 0 ? sum / priced : null,
  };
}

/**
 * True when a quote's source names an offline placeholder template. Templates
 * carry invented prices and changes, so breadth never counts them. A missing
 * source is not treated as a placeholder (the price itself is still checked).
 */
export function isPlaceholderQuoteSource(source: string | null | undefined): boolean {
  if (!source) return false;
  const s = source.toLowerCase();
  return s.includes("template") || s.includes("placeholder");
}

/** Session state of one exchange on the Hours board. */
export type SessionState =
  | "open"
  | "pre-open"
  | "closed"
  | "not-calendared"
  | "loading"
  | "unavailable"
  | "unknown";

export interface SessionRow {
  mic: string;
  label: string;
  state: SessionState;
  /** The next boundary in UTC (close while open, open while closed), or null. */
  nextChangeUtc: string | null;
  nextChangeKind: "closes" | "opens" | null;
}

interface CalendarExchange {
  mic: string;
  is_open_now?: boolean;
  next_open_utc?: string | null;
  next_close_utc?: string | null;
}

/**
 * Maps the Awareness-backed TRDH exchange rows onto the requested venues.
 * A venue TRDH did not return (its calendar is not supported) is
 * "not-calendared", never guessed open or closed. While the payload is absent
 * the rows are "loading" or "unavailable".
 */
export function sessionRows(
  requested: readonly { mic: string; label: string }[],
  exchanges: readonly CalendarExchange[] | null,
  status: "loading" | "ok" | "unavailable",
): SessionRow[] {
  return requested.map(({ mic, label }) => {
    const blank = { mic, label, nextChangeUtc: null, nextChangeKind: null } as const;
    if (status === "unavailable") return { ...blank, state: "unavailable" };
    if (status === "loading" || exchanges == null) return { ...blank, state: "loading" };
    const row = exchanges.find((e) => e.mic === mic);
    if (!row) return { ...blank, state: "not-calendared" };
    if (row.is_open_now) {
      return {
        ...blank,
        state: "open",
        nextChangeUtc: row.next_close_utc ?? null,
        nextChangeKind: row.next_close_utc ? "closes" : null,
      };
    }
    return {
      ...blank,
      state: "closed",
      nextChangeUtc: row.next_open_utc ?? null,
      nextChangeKind: row.next_open_utc ? "opens" : null,
    };
  });
}

interface DailyBar {
  time: number;
  close: number;
}

/**
 * Year-to-date return in percent from daily bars (time in unix seconds). The
 * last close before 1 January (UTC) is the base; without a bar from the
 * previous year the return is null.
 */
export function ytdReturnPct(bars: readonly DailyBar[], year: number): number | null {
  const yearStart = Date.UTC(year, 0, 1) / 1000;
  let base: DailyBar | null = null;
  let last: DailyBar | null = null;
  for (const b of bars) {
    if (!Number.isFinite(b.time) || !Number.isFinite(b.close)) continue;
    if (b.time < yearStart) {
      if (!base || b.time > base.time) base = b;
    } else if (!last || b.time > last.time) {
      last = b;
    }
  }
  if (!base || !last || base.close <= 0) return null;
  return (last.close / base.close - 1) * 100;
}

/** Equal-weight mean of the members' values, with how many reported. */
export function equalWeightMean(values: readonly (number | null)[]): {
  mean: number | null;
  reported: number;
  total: number;
} {
  let sum = 0;
  let n = 0;
  for (const v of values) {
    const f = finiteOrNull(v);
    if (f == null) continue;
    sum += f;
    n += 1;
  }
  return { mean: n > 0 ? sum / n : null, reported: n, total: values.length };
}

/** Accepts `YYYY-MM-DD` or an ISO timestamp; null when unparseable. */
export function parseDateMs(value: unknown): number | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const s = value.trim();
  const plain = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : s;
  const ms = Date.parse(plain);
  return Number.isFinite(ms) ? ms : null;
}

/** ECST rows to chart points: gaps stay null, rows sorted by time. */
export function macroPoints(
  rows: readonly { date?: string; value?: number | string | null }[] | undefined,
): TsPoint[] {
  if (!rows) return [];
  const out: TsPoint[] = [];
  for (const r of rows) {
    const t = parseDateMs(r.date);
    if (t == null) continue;
    out.push({ t, v: finiteOrNull(r.value) });
  }
  return out.sort((a, b) => a.t - b.t);
}

export interface OptionsSnapshot {
  underlier: string | null;
  expiry: string | null;
  spot: number | null;
  pcrOi: number | null;
  maxPain: number | null;
  atmIv: number | null;
  atmStrike: number | null;
  callOi: number | null;
  putOi: number | null;
}

/** Reads the OMON payload defensively; every missing field is null. */
export function optionsSnapshot(payload: unknown): OptionsSnapshot {
  const p = isRecord(payload) ? payload : {};
  const pcr = isRecord(p.pcr) ? p.pcr : {};
  const summary = isRecord(p.summary) ? p.summary : {};
  const maxPain = isRecord(p.max_pain) ? p.max_pain : {};
  const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  return {
    underlier: str(p.underlier) ?? str(summary.underlier),
    expiry: str(p.expiry) ?? str(summary.expiry),
    spot: finiteOrNull(p.spot) ?? finiteOrNull(summary.spot),
    pcrOi: finiteOrNull(pcr.pcr_oi),
    maxPain: finiteOrNull(maxPain.max_pain_strike),
    atmIv: finiteOrNull(summary.atm_iv),
    atmStrike: finiteOrNull(p.atm_strike),
    callOi: finiteOrNull(summary.total_call_oi),
    putOi: finiteOrNull(summary.total_put_oi),
  };
}

/** Keeps `halfWidth` strikes either side of the ATM strike (wings excluded). */
export function strikeWindow(
  rows: readonly ChainRow[],
  atmStrike: number | null,
  halfWidth: number,
): ChainRow[] {
  const sorted = rows
    .filter((r) => finiteOrNull(r.strike) != null)
    .slice()
    .sort((a, b) => (a.strike ?? 0) - (b.strike ?? 0));
  if (atmStrike == null || sorted.length === 0) return sorted;
  let idx = 0;
  let best = Infinity;
  sorted.forEach((r, i) => {
    const d = Math.abs((r.strike ?? 0) - atmStrike);
    if (d < best) {
      best = d;
      idx = i;
    }
  });
  const lo = Math.max(0, idx - halfWidth);
  const hi = Math.min(sorted.length, idx + halfWidth + 1);
  return sorted.slice(lo, hi);
}

export function formatChangePct(v: number | null | undefined): string {
  const f = finiteOrNull(v);
  if (f == null) return "—";
  return `${f > 0 ? "+" : ""}${f.toFixed(2)}%`;
}

export function formatUtcClock(d: Date): string {
  return d.toISOString().slice(11, 19);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export interface CapRow {
  symbol: string;
  marketCap: number | null;
}

/** Ranks rows by market cap (largest first); rows without a cap go last. */
export function topByMarketCap<T extends CapRow>(rows: readonly T[], n: number): T[] {
  return rows
    .slice()
    .sort((a, b) => {
      const ca = finiteOrNull(a.marketCap);
      const cb = finiteOrNull(b.marketCap);
      if (ca == null && cb == null) return 0;
      if (ca == null) return 1;
      if (cb == null) return -1;
      return cb - ca;
    })
    .slice(0, Math.max(0, n));
}

/** Latest non-gap point and its change from the previous non-gap point. */
export function latestAndChange(points: readonly TsPoint[]): {
  latest: TsPoint | null;
  change: number | null;
} {
  const valued = points.filter((p) => p.v != null && Number.isFinite(p.v));
  const latest = valued.length > 0 ? valued[valued.length - 1] : null;
  const prev = valued.length > 1 ? valued[valued.length - 2] : null;
  const change =
    latest && prev && latest.v != null && prev.v != null ? latest.v - prev.v : null;
  return { latest, change };
}

/** Percent distance of `level` from `spot` (signed), or null when either is missing. */
export function distanceFromSpotPct(
  level: number | null,
  spot: number | null,
): number | null {
  if (level == null || spot == null || spot <= 0) return null;
  return ((level - spot) / spot) * 100;
}

/**
 * Net breadth of a basket: (advancers − decliners) as a share of the priced
 * members, from −100 (every priced name fell) to +100 (every priced name rose).
 * It is a breadth measure from live constituents, not a sentiment score; null
 * when nothing is priced.
 */
export function netBreadthPct(
  b: Pick<Breadth, "priced" | "advancers" | "decliners">,
): number | null {
  if (b.priced <= 0) return null;
  return ((b.advancers - b.decliners) / b.priced) * 100;
}

/** Signed whole-number net breadth ("+12", "−4", "0"), or a dash for a gap. */
export function formatNetBreadth(v: number | null | undefined): string {
  const f = finiteOrNull(v);
  if (f == null) return "—";
  const rounded = Math.round(f);
  if (rounded === 0) return "0";
  return `${rounded > 0 ? "+" : "−"}${Math.abs(rounded)}`;
}

/** The regular-session state of a US venue, computed from the local NYSE clock. */
export type UsLocalState = "open" | "pre-open" | "closed" | "unknown";

/**
 * Builds a US venue row (NYSE, Nasdaq): the state comes from the local NYSE
 * session clock (OPEN / PRE / CLOSED), and the next boundary comes from the
 * calendar row when TRDH returned one. A calendar outage leaves the state
 * correct and only the next-change time as a gap.
 */
export function usVenueRow(
  mic: string,
  label: string,
  local: UsLocalState,
  calendar: SessionRow | undefined,
): SessionRow {
  const state: SessionState =
    local === "open"
      ? "open"
      : local === "pre-open"
        ? "pre-open"
        : local === "closed"
          ? "closed"
          : "unknown";
  return {
    mic,
    label,
    state,
    nextChangeUtc: calendar?.nextChangeUtc ?? null,
    nextChangeKind: calendar?.nextChangeKind ?? null,
  };
}
