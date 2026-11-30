/**
 * Client for the news source registry (GET/POST/PATCH/DELETE /api/news/sources, the probe, the
 * per-feed test and the items of enabled feeds). Every call goes through the sidecar, loaded on
 * first use so importing this module does not pull the sidecar stack into a pane that never opens
 * the drawer. Errors are thrown with the backend's reason (for example "feed not added: not an RSS,
 * Atom or RDF feed"), so the drawer can show it verbatim.
 */

export type SourceProvenance = "DEF" | "USR";

export interface NewsSource {
  source_id: string;
  kind: "builtin" | "user";
  provenance: SourceProvenance;
  url: string;
  name: string;
  enabled: boolean;
  created_utc: string;
  updated_utc: string;
  /** Null until the feed has been tested: "not tested", never healthy. */
  last_test_utc: string | null;
  last_status: "ok" | "error" | null;
  last_error: string | null;
  last_items: number | null;
  last_newest_utc: string | null;
  last_latency_ms: number | null;
  last_feed_title: string | null;
}

export interface SourceProbe {
  url: string;
  ok: boolean;
  status_code: number | null;
  latency_ms: number;
  items: number;
  newest_utc: string | null;
  feed: string | null;
  error: string | null;
  cached?: boolean;
}

export interface SourceItem {
  title: string | null;
  link: string | null;
  summary: string | null;
  published_at: string | null;
  feed: string;
  provenance: {
    kind: "builtin" | "user";
    label: SourceProvenance;
    source_id: string;
    source_name: string;
    url: string;
  };
}

export interface SourceFetchStatus {
  source_id: string;
  name: string;
  provenance: SourceProvenance;
  ok: boolean;
  error: string | null;
  items: number | null;
  fetched_utc: string | null;
  cached: boolean;
}

export interface SourcesListing {
  items: NewsSource[];
  counts: { builtin: number; user: number; enabled: number };
  as_of: string;
}

export interface SourceItemsListing {
  items: SourceItem[];
  count: number;
  sources: SourceFetchStatus[];
  as_of: string;
  note: string;
}

/**
 * The enabled-feed block NI and TOP return beside their ranked stories. Rows are feed items, newest first,
 * never ranked and without Awareness quality, importance or sentiment. ``status`` names any gap:
 * none_enabled, empty, timed_out (still loading; the next refresh shows them), error, or disabled.
 */
export interface FeedRowsBlock {
  status: "ok" | "none_enabled" | "empty" | "no_match" | "timed_out" | "error" | "disabled";
  rows: SourceItem[];
  count: number;
  sources: SourceFetchStatus[];
  as_of: string;
  note: string;
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const mod = await import("@/lib/sidecar");
  return mod.sidecarFetch<T>(path, init);
}

function jsonInit(method: string, body?: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

export function listSources(): Promise<SourcesListing> {
  return call<SourcesListing>("/api/news/sources");
}

export async function probeSource(url: string): Promise<SourceProbe> {
  const res = await call<{ probe: SourceProbe }>(
    "/api/news/sources/probe",
    jsonInit("POST", { url }),
  );
  return res.probe;
}

export async function addSource(url: string, name: string): Promise<NewsSource> {
  const res = await call<{ item: NewsSource }>(
    "/api/news/sources",
    jsonInit("POST", { url, name: name.trim() || undefined }),
  );
  return res.item;
}

export async function updateSource(
  sourceId: string,
  patch: { name?: string; enabled?: boolean; url?: string },
): Promise<NewsSource> {
  const res = await call<{ item: NewsSource }>(
    `/api/news/sources/${encodeURIComponent(sourceId)}`,
    jsonInit("PATCH", patch),
  );
  return res.item;
}

export async function removeSource(sourceId: string): Promise<boolean> {
  const res = await call<{ deleted: boolean }>(
    `/api/news/sources/${encodeURIComponent(sourceId)}`,
    { method: "DELETE" },
  );
  return res.deleted;
}

export async function testSource(sourceId: string): Promise<NewsSource> {
  const res = await call<{ item: NewsSource }>(
    `/api/news/sources/${encodeURIComponent(sourceId)}/test`,
    { method: "POST" },
  );
  return res.item;
}

export function listSourceItems(limit = 60): Promise<SourceItemsListing> {
  return call<SourceItemsListing>(
    `/api/news/sources/items?limit=${Math.max(1, Math.min(200, Math.floor(limit)))}`,
  );
}

/** Human text for a thrown error: the backend's reason when there is one. */
export function sourceErrorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return "The request failed.";
}
