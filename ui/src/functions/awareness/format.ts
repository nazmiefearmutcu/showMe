/** Shared formatting helpers for Awareness news surfaces. Pure functions only. */

const MINUS = "\u2212";

export function hhmmUtc(iso: string | null | undefined): string {
  if (!iso) return "--:--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--:--";
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

/** Signed sentiment-style value with a real minus sign and fixed decimals. */
export function signedValue(value: number, digits = 2): string {
  const abs = Math.abs(value).toFixed(digits);
  if (value > 0) return `+${abs}`;
  if (value < 0) return `${MINUS}${abs}`;
  return abs;
}

export const TIER_TITLES: Record<number, string> = {
  1: "Tier 1: wire or official source",
  2: "Tier 2: established outlet",
  3: "Tier 3: specialist or trade press",
  4: "Tier 4: aggregator or blog",
  5: "Tier 5: community or social",
};

/**
 * Human labels for `quality_reasons` tokens (`name:+pts` / `name:-pts`, or a bare cap/reject
 * name). Keys are the live tokens from awareness `markets/news/quality.py`. Unknown names
 * fall back to the raw name.
 */
export const QUALITY_REASON_LABELS: Record<string, string> = {
  tier1: "Tier 1 publisher",
  tier2: "Tier 2 publisher",
  tier3: "Tier 3 publisher",
  tier4: "Tier 4 publisher",
  tier5: "Tier 5 publisher",
  relevance: "Finance relevance",
  depth_body300: "Depth: 300+ word body",
  depth_body120: "Depth: 120+ word body",
  depth_summary140: "Depth: summary 140+ chars",
  depth_summary60: "Depth: summary 60+ chars",
  author: "Author named",
  time_precise: "Precise publish time",
  entity_high_conf: "High-confidence entity",
  topic: "Topic identified",
  corroboration: "Corroboration",
  clickbait: "Clickbait pattern",
  all_caps_title: "All-caps headline",
  opinion: "Opinion",
  press_release: "Press release",
  paywalled_no_summary: "Paywalled, no summary",
  question_no_entity: "Question headline, no entity",
  boilerplate_summary: "Boilerplate summary",
  premium_cap: "Capped below premium",
  low_relevance_cap: "Capped: low finance relevance",
  tier4_cap: "Capped: tier 4 publisher",
  tier4_release_cap: "Capped: tier 4 press release",
  tier5_cap: "Capped: tier 5 publisher",
  official_floor: "Official source floor",
  unknown_publisher: "Unknown publisher",
  missing_url: "Missing article URL",
  missing_title: "Missing headline",
  missing_timestamp: "Missing timestamp",
  stale: "Too old to count",
  future_timestamp: "Timestamp in the future",
  title_too_short: "Headline too short",
  non_finance: "Not finance news",
  community_low_signal: "Community post, low signal",
};

export interface ParsedReason {
  raw: string;
  name: string;
  points: number | null;
  label: string;
}

export function parseQualityReason(raw: string): ParsedReason {
  const idx = raw.lastIndexOf(":");
  let name = raw;
  let points: number | null = null;
  if (idx > 0) {
    const n = Number(raw.slice(idx + 1));
    if (!Number.isNaN(n) && /^[+-]?\d+(\.\d+)?$/.test(raw.slice(idx + 1))) {
      name = raw.slice(0, idx);
      points = n;
    }
  }
  return { raw, name, points, label: QUALITY_REASON_LABELS[name] ?? name };
}

/** Topic / asset-class tokens use underscores; show them as words. */
export function prettyToken(token: string): string {
  return token.replace(/_/g, " ");
}

export function uniqueCount<T>(values: T[]): number {
  return new Set(values).size;
}

/** Window label: 24 -> "24h", 72 -> "3d". */
export function hourLabel(hours: number): string {
  return hours <= 24 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

const FLOOR_NAMES: Record<string, string> = {
  premium: "Premium",
  standard: "Standard+",
  low: "Include low",
};

/** Quality-floor segment option with a display label. */
export function floorOption(floor: string): { value: string; label: string } {
  return { value: floor, label: FLOOR_NAMES[floor] ?? floor };
}

export function hourOption(hours: number): { value: number; label: string } {
  return { value: hours, label: hourLabel(hours) };
}

/** Labels for the substance badge (`substance` from the Awareness payload). */
export const SUBSTANCE_LABELS: Record<"full" | "summary" | "headline", string> = {
  full: "Full text",
  summary: "Summary",
  headline: "Headline only",
};

/** One-letter codes for the story drawer chips: F / S / H. */
export const SUBSTANCE_LETTERS: Record<"full" | "summary" | "headline", string> = {
  full: "F",
  summary: "S",
  headline: "H",
};

export function isSubstance(value: unknown): value is "full" | "summary" | "headline" {
  return value === "full" || value === "summary" || value === "headline";
}

/** Friendly names for the signed score components shown in the "why shown" line. */
export function whyShownName(name: string): string {
  if (/^tier\d+$/.test(name)) return name;
  if (name === "relevance") return "relevance";
  if (name.startsWith("depth_body")) return "full text";
  if (name.startsWith("depth_summary")) return "summary";
  if (name === "author") return "author";
  if (name === "time_precise") return "precise time";
  if (name === "corroboration") return "corroboration";
  if (name === "topic") return "topic";
  return name;
}

export interface WhyShownPart {
  label: string;
  points: number;
  text: string;
}

/**
 * The signed score components of `quality_reasons` (entries like `tier3:+28`), with
 * friendly names. Caps and rejections carry no signed number and are not listed.
 * The first `max` entries are kept, in the order the backend sent them.
 */
export function whyShownParts(reasons: readonly string[] | null | undefined, max = 4): WhyShownPart[] {
  const out: WhyShownPart[] = [];
  for (const raw of reasons ?? []) {
    if (out.length >= max) break;
    if (!/:[+-]\d/.test(raw)) continue;
    const parsed = parseQualityReason(raw);
    // A zero component adds nothing to explain, so it is skipped rather than shown as "+0".
    if (parsed.points === null || parsed.points === 0) continue;
    const label = whyShownName(parsed.name);
    const sign = parsed.points > 0 ? "+" : parsed.points < 0 ? MINUS : "";
    out.push({
      label,
      points: parsed.points,
      text: `${label} ${sign}${Math.abs(parsed.points)}`,
    });
  }
  return out;
}

/**
 * Muted relevance tag for a row. Only the off-topic, opinion/promo and auto-generated classes
 * are tagged; market_moving, company and markets_analysis (and anything unknown) show nothing.
 */
const RELEVANCE_TAGS: Record<string, string> = {
  offtopic: "off-topic",
  opinion_promo: "opinion/promo",
  auto_generated: "auto-generated",
};

export function relevanceTag(
  relevance: { class?: string | null } | null | undefined,
): string | null {
  const cls = (relevance?.class ?? "").trim();
  return Object.prototype.hasOwnProperty.call(RELEVANCE_TAGS, cls) ? RELEVANCE_TAGS[cls] : null;
}

export interface NewsBodySource {
  substance?: string | null;
  excerpt?: string | null;
  summary?: string | null;
  summary_source?: string | null;
  display_summary?: string | null;
  display_summary_publisher?: string | null;
  display_summary_url?: string | null;
}

export type NewsBody =
  | { kind: "own"; text: string }
  | {
      kind: "attributed";
      text: string;
      publisher: string;
      publisherUrl: string | null;
      /** Text after the publisher name, e.g. " · publisher summary". */
      suffix: string;
    };

/**
 * The body text a news row may show. Rules (Awareness v2 contract):
 * - a `headline` row shows no body at all;
 * - the row's own excerpt/summary (the backend blanks it for borrowed text) comes first;
 * - otherwise `display_summary`, only together with its publisher. Never without one.
 */
export function resolveNewsBody(row: NewsBodySource): NewsBody | null {
  if (row.substance === "headline") return null;
  // A blank excerpt is absent: it must not shadow a non-empty summary.
  const own = (row.excerpt ?? "").trim() || (row.summary ?? "").trim();
  if (own) return { kind: "own", text: own };
  const text = (row.display_summary ?? "").trim();
  const publisher = (row.display_summary_publisher ?? "").trim();
  if (!text || !publisher) return null;
  const source = row.summary_source ?? null;
  const suffix =
    source === "feed" || source === "meta"
      ? " · publisher summary"
      : source === "lead" || source === "corroborating"
        ? ", another outlet on this story"
        : "";
  return {
    kind: "attributed",
    text,
    publisher,
    publisherUrl: (row.display_summary_url ?? "").trim() || null,
    suffix,
  };
}

/**
 * Collapsed-report count label: "1 report", "3 reports". `story_size` counts reports folded
 * into the story, not independent sources, so it must never be labelled as sources.
 * Null when the count is absent.
 */
export function reportsLabel(count: number | null | undefined): string | null {
  if (typeof count !== "number" || !Number.isFinite(count) || count < 1) return null;
  const n = Math.round(count);
  return `${n} ${n === 1 ? "report" : "reports"}`;
}

/** "1 independent source", "3 independent sources". Null for a count below 1. */
export function independentLabel(count: number | null | undefined): string | null {
  if (typeof count !== "number" || !Number.isFinite(count) || count < 1) return null;
  const n = Math.round(count);
  return `${n} independent ${n === 1 ? "source" : "sources"}`;
}

/**
 * Corroboration label for a news row. `story_corroboration` (an integer from Awareness) reads
 * "N independent sources". Without it the row reads "N reports" from `story_size`, and only
 * when the story has more than one report (a single report shows nothing).
 */
export function rowCorroborationLabel(row: {
  story_size?: number | null;
  story_corroboration?: number | null;
}): string | null {
  const independent = independentLabel(row.story_corroboration);
  if (independent) return independent;
  if (typeof row.story_size === "number" && row.story_size > 1) return reportsLabel(row.story_size);
  return null;
}

