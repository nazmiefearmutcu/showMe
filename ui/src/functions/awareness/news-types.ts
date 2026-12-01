/**
 * News payload shapes for the Awareness-backed news panes (TOP, NI/CN, NSE, NALRT).
 *
 * Mirrors `showme-payload-contract.md` "News" section: rows are `mapping.news_row`
 * output, flat sentiment fields, story detail via `story_id`.
 */
import type { FeedRowsBlock } from "./news-sources";
import type { AwarenessMeta, DatasetFreshness } from "./types";

export type NewsQuality = "premium" | "standard" | "low" | "rejected";
export type NewsContentType =
  "news" | "analysis" | "opinion" | "press_release" | "official" | "filing" | "social";
export type SentimentLabel = "positive" | "negative" | "neutral";

export interface NewsEntity {
  type: string;
  id: string;
  name?: string | null;
  confidence?: number | null;
}

export interface EntitySentiment {
  label: SentimentLabel;
  score: number;
  confidence?: number | null;
  model?: string | null;
}

/** How much of the article the backend holds: full text, a summary, or the headline only. */
export type NewsSubstance = "full" | "summary" | "headline";
/** Where a row's summary text came from. `lead`/`corroborating` belong to another outlet. */
export type NewsSummarySource = "feed" | "meta" | "lead" | "corroborating";

export interface NewsRelevance {
  class?: string | null;
  market?: number | null;
  promo?: number | null;
  offtopic?: number | null;
  probs?: Record<string, number>;
  model?: string | null;
}

/** Per-story wire velocity (story_velocity): items in the last hour and in the hour before. */
export interface NewsVelocity {
  trend: "rising" | "stable" | "falling";
  recent: number;
  prior: number;
  window_min: number;
}

export interface NewsSignal {
  kind: "velocity_spike" | "triangulation" | "keyword_spike";
  severity: number;
  label: string;
  title: string | null;
  /** Row ids (lead items) that support the signal. */
  evidence: string[];
  /** The http(s) links of the evidence stories that carry one (a subset, not index-aligned). */
  evidence_links?: string[];
  story_id: string | null;
  published_at: string | null;
}

export interface SignalsMeta {
  velocity_available: boolean;
  velocity_reason: string | null;
  as_of: string;
  methodology: string;
  wire_items: number;
}

export interface NewsRow {
  id: string;
  title: string;
  url?: string | null;
  link?: string | null;
  source?: string | null;
  publisher: string;
  publisher_id?: string | null;
  publisher_domain?: string | null;
  publisher_tier: number;
  author?: string | null;
  published_at: string;
  first_seen_at?: string | null;
  summary?: string | null;
  excerpt?: string | null;
  language?: string | null;
  content_type?: NewsContentType | null;
  symbols: string[];
  countries: string[];
  topics: string[];
  asset_classes: string[];
  entities: NewsEntity[];
  sentiment: SentimentLabel;
  sentiment_score: number;
  sentiment_confidence?: number | null;
  sentiment_model?: string | null;
  entity_sentiment?: Record<string, EntitySentiment>;
  importance_score?: number | null;
  importance: number;
  quality_label: NewsQuality;
  quality_score: number;
  quality_reasons: string[];
  /** Optional geocode of the story location (WGS84). Absent when the feed carries none. */
  lat?: number | null;
  lon?: number | null;
  story_id?: string | null;
  story_size: number;
  /** Independent-source count (Awareness is adding it). Absent or null on older payloads. */
  story_corroboration?: number | null;
  is_paywalled: boolean;
  /** Wire velocity for the row's story; null when the wire history is unknown. */
  velocity?: NewsVelocity | null;
  /** NALRT only: `critical` when importance >= 85, otherwise `high`. */
  severity?: "critical" | "high";
  /** Awareness v2 fields. Absent on older payloads. */
  substance?: NewsSubstance | null;
  summary_source?: NewsSummarySource | null;
  /** Set together or all null. Never shown without `display_summary_publisher`. */
  display_summary?: string | null;
  display_summary_publisher?: string | null;
  display_summary_url?: string | null;
  relevance?: NewsRelevance | null;
  origin_publisher?: string | null;
  resolved_from?: string | null;
}

export interface StoryItem {
  id: string;
  title: string;
  publisher_name: string;
  publisher_tier: number;
  url?: string | null;
  published_at: string;
  quality_label?: NewsQuality | null;
}

/** One entry of `story.sources[]` (Awareness v2 story drawer). */
export interface StorySource {
  item_id: string;
  publisher_id?: string | null;
  publisher_name: string;
  tier?: number | null;
  url?: string | null;
  published_at?: string | null;
  substance?: NewsSubstance | null;
  quality_label?: NewsQuality | null;
}

export interface StoryDetail {
  id: string;
  title?: string | null;
  corroboration?: number | null;
  publishers?: Array<{ id: string; name: string; tier: number }>;
  items: StoryItem[];
  sources?: StorySource[];
  first_seen_at?: string | null;
  last_updated_at?: string | null;
  latest_published_at?: string | null;
}

export interface NewsPayload {
  status: string;
  reason?: string;
  /** NI and TOP only: the enabled RSS feeds' items beside the ranked stories (never ranked). */
  source_rows?: FeedRowsBlock | null;
  rows?: NewsRow[];
  count?: number;
  next_cursor?: string | null;
  /**
   * Total stories matching the query, only when the provider reports one. The awareness feed
   * reports next_cursor alone today, so the footer shows the loaded count without a total.
   */
  total?: number | null;
  filters?: Record<string, unknown>;
  hidden_note?: string | null;
  relax?: { min_quality?: string } | null;
  story?: StoryDetail | null;
  meta?: AwarenessMeta;
  /** `data.dataset_freshness` (Awareness /status) for the news datasets. */
  dataset_freshness?: DatasetFreshness[] | null;
  /** NI and TOP: the requested view (stories or wire). */
  view?: "stories" | "wire";
  signals?: NewsSignal[];
  signals_meta?: SignalsMeta;
}

/** Narrow the untyped `data.meta` (or envelope metadata) to the awareness meta shape. */
export function newsMeta(
  payload: NewsPayload | undefined,
  metadata?: Record<string, unknown>,
): AwarenessMeta {
  const fromPayload = payload?.meta ?? {};
  const providers =
    fromPayload.providers ?? (metadata?.providers as AwarenessMeta["providers"]) ?? [];
  const feedHealth =
    fromPayload.feed_health ?? (metadata?.feed_health as AwarenessMeta["feed_health"]);
  const generatedAt =
    fromPayload.generated_at ??
    (typeof metadata?.generated_at === "string" ? metadata.generated_at : null);
  const notes = fromPayload.notes ?? (metadata?.notes as string[] | undefined) ?? [];
  return { providers, feed_health: feedHealth, generated_at: generatedAt, notes };
}
