/**
 * Shapes shared by the Awareness-backed panes (news, calendars, sentiment).
 *
 * Every Awareness function returns `metadata.providers` (provider health rows from
 * the awareness-markets service) and, when the service is down,
 * `data.status === "provider_unavailable"` with a human-readable `data.reason`.
 */

export type ProviderStatus = "ok" | "degraded" | "down" | "never";

export interface AwarenessProvider {
  provider: string;
  status: ProviderStatus;
  last_ok_at?: string | null;
  last_error?: string | null;
  items_last_ok?: number;
}

export interface FeedHealth {
  ok?: number;
  degraded?: number;
  down?: number;
  never?: number;
}

/**
 * One row of `data.dataset_freshness` (from Awareness `/status`): how current a whole
 * dataset (news, econ, corp, sentiment.market, ...) is, independent of single providers.
 */
export type DatasetStatus = "fresh" | "stale" | "down" | "empty" | "unknown";

export interface DatasetFreshness {
  dataset: string;
  status: DatasetStatus | string;
  status_reported?: string | null;
  reason?: string | null;
  description?: string | null;
  newest_at?: string | null;
  age_minutes?: number | null;
  fresh_within_minutes?: number | null;
  providers?: string[];
  as_of?: string | null;
  source?: string | null;
  live?: boolean;
}

export interface AwarenessMeta {
  providers?: AwarenessProvider[];
  feed_health?: FeedHealth;
  generated_at?: string | null;
  notes?: string[];
}
