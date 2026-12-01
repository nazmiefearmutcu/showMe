/**
 * Pure feed model for the news panes (NI, TOP): sorting, priority labels, the feed-level
 * sentiment share, entity counts, held-symbol matching and the new-story counter.
 *
 * Every figure here is derived from the rows the pane already loaded; nothing is invented.
 * A window (`hours`) is always stated by the caller. Missing values stay missing: an
 * unscored row is not counted as neutral, and a row without a parseable timestamp never
 * counts as new or sorts as the newest.
 */
import type { FunctionCallResult } from "@/lib/functions";
import { rowMatchesGeo } from "./feed-geo";
import type { NewsPayload, NewsRow } from "./news-types";

export type FeedSort = "newest" | "importance" | "tier";
export const FEED_SORTS: readonly FeedSort[] = ["newest", "importance", "tier"];
export const FEED_SORT_LABEL: Record<FeedSort, string> = {
  newest: "Newest",
  importance: "Importance",
  tier: "Source tier",
};

/** Importance at or above this is critical (matches news_intelligence.severity_for_score). */
export const CRITICAL_IMPORTANCE = 85;
/** Importance at or above this is high; anything lower is routine. */
export const HIGH_IMPORTANCE = 70;

export type Priority = "critical" | "high" | "routine" | "unscored";
export const PRIORITY_LABEL: Record<Priority, string> = {
  critical: "Critical",
  high: "High",
  routine: "Routine",
  unscored: "Unscored",
};

/**
 * Priority chip from the awareness importance score. A missing score is a gap, so it is
 * "unscored", never routine: nothing is claimed about a story that has no score.
 */
export function priorityOf(importance: number | null | undefined): Priority {
  if (typeof importance !== "number" || !Number.isFinite(importance)) return "unscored";
  if (importance >= CRITICAL_IMPORTANCE) return "critical";
  if (importance >= HIGH_IMPORTANCE) return "high";
  return "routine";
}

function timeOf(iso: string | null | undefined): number {
  if (!iso) return Number.NEGATIVE_INFINITY;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : Number.NEGATIVE_INFINITY;
}

function finiteOr(value: number | null | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Publisher tier 1..5 (1 is the strongest); anything else ranks last. */
function tierRank(tier: number | null | undefined): number {
  return typeof tier === "number" && Number.isFinite(tier) && tier >= 1 && tier <= 5
    ? Math.round(tier)
    : Number.POSITIVE_INFINITY;
}

/**
 * Net wire velocity of a row's story: items in the last hour minus items in the hour before.
 * Null when the wire history is unknown (no velocity object), never a zero.
 */
export function velocityDelta(row: NewsRow): number | null {
  const v = row.velocity;
  if (!v || !Number.isFinite(v.recent) || !Number.isFinite(v.prior)) return null;
  return v.recent - v.prior;
}

/**
 * Velocity tie-break: a larger net gain sorts first; a row with no known velocity sorts last.
 * Negative means `a` comes first, zero means a tie.
 */
export function compareVelocity(a: NewsRow, b: NewsRow): number {
  const va = velocityDelta(a);
  const vb = velocityDelta(b);
  if (va === vb) return 0;
  if (va === null) return 1;
  if (vb === null) return -1;
  return vb - va;
}

/** Stable sort: ties keep the order the backend returned. Never mutates the input. */
export function sortRows(rows: readonly NewsRow[], sort: FeedSort): NewsRow[] {
  const indexed = rows.map((row, index) => ({ row, index }));
  indexed.sort((a, b) => {
    let diff: number;
    if (sort === "newest") {
      diff = timeOf(b.row.published_at) - timeOf(a.row.published_at);
    } else if (sort === "importance") {
      // Importance first, then wire velocity (rising stories ahead, unknown last), then recency.
      const ia = finiteOr(a.row.importance, Number.NEGATIVE_INFINITY);
      const ib = finiteOr(b.row.importance, Number.NEGATIVE_INFINITY);
      diff =
        ib - ia ||
        compareVelocity(a.row, b.row) ||
        timeOf(b.row.published_at) - timeOf(a.row.published_at);
    } else {
      const ta = tierRank(a.row.publisher_tier);
      const tb = tierRank(b.row.publisher_tier);
      const tierDiff = ta === tb ? 0 : ta < tb ? -1 : 1;
      diff = tierDiff || timeOf(b.row.published_at) - timeOf(a.row.published_at);
    }
    return diff || a.index - b.index;
  });
  return indexed.map((entry) => entry.row);
}

/** Rows at critical priority, most important first. */
export function criticalRows(rows: readonly NewsRow[]): NewsRow[] {
  return sortRows(
    rows.filter((r) => priorityOf(r.importance) === "critical"),
    "importance",
  );
}

export const MIN_SCORED_FOR_SHARE = 5;

export interface SentimentShare {
  /** Rows with a sentiment label and a finite score. */
  scored: number;
  positive: number;
  neutral: number;
  negative: number;
  /** Mean of the finite sentiment scores, or null when nothing is scored. */
  mean: number | null;
}

export function sentimentShare(rows: readonly NewsRow[]): SentimentShare {
  const out: SentimentShare = {
    scored: 0,
    positive: 0,
    neutral: 0,
    negative: 0,
    mean: null,
  };
  let total = 0;
  for (const r of rows) {
    const tone = signedTone(r);
    if (tone === null) continue;
    if (
      r.sentiment !== "positive" &&
      r.sentiment !== "negative" &&
      r.sentiment !== "neutral"
    ) {
      continue;
    }
    out.scored += 1;
    out[r.sentiment] += 1;
    total += tone;
  }
  if (out.scored > 0) out.mean = total / out.scored;
  return out;
}

export interface EntityCount {
  key: string;
  name: string;
  /** Rows that carry the tag. */
  count: number;
  /** Mean sentiment score over the tagged rows that are scored, or null when none are. */
  meanTone: number | null;
}

export interface EntitySummary {
  organisations: EntityCount[];
  people: EntityCount[];
  countries: EntityCount[];
  tickers: EntityCount[];
}

/**
 * Signed tone on -1..+1: the single rule every news tone figure uses, and the same rule as
 * backend nsig._signed_tone (the NSIG trending board). A positive label keeps the magnitude, a
 * negative label flips it, a neutral label is zero. A missing score or an unknown label gives
 * null, which is a gap: the row is counted but not toned.
 */
export function signedTone(row: ToneRow): number | null {
  const v = row.sentiment_score;
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  if (row.sentiment === "positive") return Math.abs(v);
  if (row.sentiment === "negative") return -Math.abs(v);
  if (row.sentiment === "neutral") return 0;
  return null;
}

/** The two fields the tone rule reads. Feed rows and compact NSIG stories both satisfy it. */
export interface ToneRow {
  sentiment?: string | null;
  sentiment_score?: number | null;
}

/**
 * Shared tag aggregator: counts rows per tag key and keeps the mean tone of the scored rows.
 * Each row counts once per key. The feed summary ranks organisations, people, countries and
 * tickers with it, and the NSIG trending board ranks tickers with it too.
 */
export function aggregateTags<T extends ToneRow>(
  rows: readonly T[],
  tagsOf: (row: T) => { key: string; name: string }[],
  limit = 8,
): EntityCount[] {
  const map = new Map<
    string,
    { key: string; name: string; count: number; tone: number; scored: number }
  >();
  for (const row of rows) {
    const seen = new Set<string>();
    const tone = signedTone(row);
    for (const tag of tagsOf(row)) {
      if (!tag.key || seen.has(tag.key)) continue;
      seen.add(tag.key);
      let hit = map.get(tag.key);
      if (!hit) {
        hit = { key: tag.key, name: tag.name || tag.key, count: 0, tone: 0, scored: 0 };
        map.set(tag.key, hit);
      }
      hit.count += 1;
      if (tone !== null) {
        hit.tone += tone;
        hit.scored += 1;
      }
    }
  }
  return Array.from(map.values())
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((h) => ({
      key: h.key,
      name: h.name,
      count: h.count,
      meanTone: h.scored > 0 ? h.tone / h.scored : null,
    }));
}

const ORG_TYPES = new Set([
  "org",
  "organisation",
  "organization",
  "company",
  "central_bank",
  "institution",
  "agency",
]);
const PERSON_TYPES = new Set(["person", "people"]);

/**
 * Counts rows (not mentions) per organisation, person and country across the rows.
 * Entity types outside the three groups are left out rather than guessed at.
 */
export function entitySummary(rows: readonly NewsRow[], limit = 8): EntitySummary {
  const typed = (group: "org" | "person") => (row: NewsRow) =>
    (row.entities ?? [])
      .filter((e) => {
        const type = (e.type ?? "").toLowerCase();
        if (!e.id) return false;
        return group === "org" ? ORG_TYPES.has(type) : PERSON_TYPES.has(type);
      })
      .map((e) => ({ key: e.id, name: e.name || e.id }));
  return {
    organisations: aggregateTags(rows, typed("org"), limit),
    people: aggregateTags(rows, typed("person"), limit),
    countries: aggregateTags(
      rows,
      (row) => (row.countries ?? []).map((c) => ({ key: c, name: c })),
      limit,
    ),
    tickers: aggregateTags(
      rows,
      (row) => (row.symbols ?? []).map((s) => ({ key: s, name: s })),
      limit,
    ),
  };
}

/**
 * A row matches an entity filter when a country code or an entity id equals the key, or when
 * the key is a geo key (a country the row is placed in, or a coordinate cell "pt:<lat>,<lon>").
 * Geo keys come from the feed's map, so a story the map counts is also one the filter shows.
 */
export function rowMatchesEntity(row: NewsRow, key: string): boolean {
  if ((row.countries ?? []).includes(key)) return true;
  if ((row.symbols ?? []).includes(key)) return true;
  if ((row.entities ?? []).some((e) => e.id === key)) return true;
  return rowMatchesGeo(row, key);
}

export interface HeldResult {
  rows: NewsRow[];
  /** Stories per held symbol, only for symbols that appear in the rows. */
  counts: Record<string, number>;
}

/** Rows whose `symbols` include a held symbol, plus the count per held symbol. */
export function heldMatches(rows: readonly NewsRow[], held: readonly string[]): HeldResult {
  const set = new Set(held.map((s) => s.trim().toUpperCase()).filter(Boolean));
  const counts: Record<string, number> = {};
  const matched: NewsRow[] = [];
  for (const row of rows) {
    const hits = new Set(
      (row.symbols ?? []).map((s) => s.toUpperCase()).filter((s) => set.has(s)),
    );
    if (hits.size === 0) continue;
    matched.push(row);
    for (const s of hits) counts[s] = (counts[s] ?? 0) + 1;
  }
  return { rows: matched, counts };
}

/** Newest parseable published_at among the rows, or null. */
export function newestPublished(rows: readonly NewsRow[]): string | null {
  let best: string | null = null;
  let bestT = Number.NEGATIVE_INFINITY;
  for (const r of rows) {
    const t = timeOf(r.published_at);
    if (t > bestT) {
      bestT = t;
      best = r.published_at;
    }
  }
  return best;
}

/** Stories published after the last-seen timestamp. An unknown last-seen counts nothing. */
export function countNew(rows: readonly NewsRow[], seenIso: string | null): number {
  if (!seenIso) return 0;
  const seen = timeOf(seenIso);
  if (!Number.isFinite(seen)) return 0;
  return rows.filter((r) => timeOf(r.published_at) > seen).length;
}

/** Refresh choices in seconds; "0" means auto-refresh is off. */
export const REFRESH_OPTIONS: readonly string[] = ["0", "60", "300", "600", "1800"];
export const REFRESH_LABEL: Record<string, string> = {
  "0": "Off",
  "60": "1 min",
  "300": "5 min",
  "600": "10 min",
  "1800": "30 min",
};
export function refreshMs(option: string): number {
  const seconds = Number(option);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

/** Feed row limit: starts at 50, each "load more" adds 50, capped at the backend maximum. */
export const FEED_LIMIT_START = 50;
export const FEED_LIMIT_STEP = 50;
export const FEED_LIMIT_MAX = 200;
export function nextLimit(current: number): number {
  return Math.min(FEED_LIMIT_MAX, current + FEED_LIMIT_STEP);
}

/** The same function result with its rows replaced; status, meta and the rest pass through. */
export function withRows(
  data: FunctionCallResult<NewsPayload> | undefined,
  rows: NewsRow[],
): FunctionCallResult<NewsPayload> | undefined {
  if (!data || !data.data) return data;
  return { ...data, data: { ...data.data, rows } };
}

export interface FeedViewOptions {
  sort: FeedSort;
  /** Symbols from positions and the watchlist. */
  heldSymbols: readonly string[];
  /** When true, only rows that mention a held symbol are kept. */
  heldOn: boolean;
  /** An entity or country key; when set, only rows that carry it are kept. */
  entityKey: string | null;
}

export interface FeedView {
  /** Rows to show: filtered, then sorted. */
  rows: NewsRow[];
  /** Stories per held symbol across all loaded rows (not affected by the other filters). */
  holdingCounts: Record<string, number>;
}

/** The pane's visible rows: held and entity filters, then the chosen sort. */
export function buildFeedView(rows: readonly NewsRow[], opts: FeedViewOptions): FeedView {
  const holdingCounts = heldMatches(rows, opts.heldSymbols).counts;
  let out: NewsRow[] = [...rows];
  if (opts.heldOn) out = heldMatches(out, opts.heldSymbols).rows;
  if (opts.entityKey) {
    const key = opts.entityKey;
    out = out.filter((r) => rowMatchesEntity(r, key));
  }
  return { rows: sortRows(out, opts.sort), holdingCounts };
}
