/**
 * Data-hub inspector registry: one row per client-side quote topic.
 *
 * The quote multiplexer (lib/market-data.ts) reports into this module. Nothing
 * here opens sockets or polls: it only mirrors what the multiplexer already
 * knows, so the inspector is a read of real state, never a guess.
 *
 * Per topic (`quote:<SYMBOL>`):
 *   - subscribers     listeners currently attached to the shared upstream
 *   - publishes       ticks fanned out to listeners since the app started
 *   - lastPublishAt   wall-clock ms of the most recent fan-out (null = none)
 *   - lastRefreshAt   wall-clock ms of the most recent transport transition
 *   - transport       last transport state reported by the upstream
 *   - errors/lastError  count of transport errors and the most recent message
 *
 * `state` is derived, not stored: error (transport error), idle (no subscribers
 * or socket down), in-flight (connecting or reconnecting), push (live socket).
 * Counters reset on app restart. Backend stream channels are shown separately
 * by the Streams section (GET /api/stream/stats).
 */

export type InspectorState = "push" | "in-flight" | "error" | "idle";

export interface TopicRow {
  topic: string;
  subscribers: number;
  publishes: number;
  lastPublishAt: number | null;
  lastRefreshAt: number | null;
  transport: string | null;
  errors: number;
  lastError: { message: string; at: number } | null;
  state: InspectorState;
}

interface TopicRecord {
  subscribers: number;
  publishes: number;
  lastPublishAt: number | null;
  lastRefreshAt: number | null;
  transport: string | null;
  errors: number;
  lastError: { message: string; at: number } | null;
}

const topics = new Map<string, TopicRecord>();

/** Topic key for a quote symbol. The symbol is upper-cased so every caller agrees. */
export function quoteTopic(symbol: string): string {
  return `quote:${symbol.trim().toUpperCase()}`;
}

function record(topic: string): TopicRecord {
  let rec = topics.get(topic);
  if (!rec) {
    rec = {
      subscribers: 0,
      publishes: 0,
      lastPublishAt: null,
      lastRefreshAt: null,
      transport: null,
      errors: 0,
      lastError: null,
    };
    topics.set(topic, rec);
  }
  return rec;
}

/** Sets the attached-listener count for a topic (absolute, not a delta). */
export function setTopicSubscribers(topic: string, count: number): void {
  record(topic).subscribers = Math.max(0, Math.floor(count));
}

/** Counts one tick fanned out to listeners. */
export function recordTopicPublish(topic: string, at: number = Date.now()): void {
  const rec = record(topic);
  rec.publishes += 1;
  rec.lastPublishAt = at;
}

/** Records a transport transition; an `error` also counts and keeps its message. */
export function recordTopicTransport(
  topic: string,
  transport: string,
  info?: string,
  at: number = Date.now(),
): void {
  const rec = record(topic);
  rec.transport = transport;
  rec.lastRefreshAt = at;
  if (transport === "error") {
    rec.errors += 1;
    rec.lastError = { message: info && info.length > 0 ? info : "error", at };
  }
}

/** Derives the display state from the stored fields. */
export function deriveInspectorState(
  rec: Pick<TopicRecord, "subscribers" | "transport">,
): InspectorState {
  if (rec.transport === "error") return "error";
  if (rec.subscribers === 0) return "idle";
  if (rec.transport === "live") return "push";
  if (rec.transport === "connecting" || rec.transport === "reconnecting")
    return "in-flight";
  return "idle";
}

/** Every known topic, sorted by name. Topics with no subscribers stay listed for their history. */
export function snapshotDataHub(): TopicRow[] {
  return [...topics.entries()]
    .map(([topic, rec]) => ({
      topic,
      subscribers: rec.subscribers,
      publishes: rec.publishes,
      lastPublishAt: rec.lastPublishAt,
      lastRefreshAt: rec.lastRefreshAt,
      transport: rec.transport,
      errors: rec.errors,
      lastError: rec.lastError,
      state: deriveInspectorState(rec),
    }))
    .sort((a, b) => a.topic.localeCompare(b.topic));
}

/** Case-insensitive substring filter over the topic name. An empty query keeps every row. */
export function filterTopicRows(rows: readonly TopicRow[], query: string): TopicRow[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...rows];
  return rows.filter((r) => r.topic.toLowerCase().includes(q));
}

export type TopicSortKey =
  "subscribers" | "publishes" | "lastPublishAt" | "lastRefreshAt" | "errors";

/**
 * Numeric sort. Rows whose value is null sort last for both directions, so a
 * topic that never published is never ranked as "lowest".
 */
export function sortTopicRows(
  rows: readonly TopicRow[],
  key: TopicSortKey,
  direction: "asc" | "desc",
): TopicRow[] {
  const value = (r: TopicRow): number | null => {
    switch (key) {
      case "subscribers":
        return r.subscribers;
      case "publishes":
        return r.publishes;
      case "lastPublishAt":
        return r.lastPublishAt;
      case "lastRefreshAt":
        return r.lastRefreshAt;
      case "errors":
        return r.errors;
    }
  };
  const sign = direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = value(a);
    const vb = value(b);
    if (va === null && vb === null) return a.topic.localeCompare(b.topic);
    if (va === null) return 1;
    if (vb === null) return -1;
    if (va === vb) return a.topic.localeCompare(b.topic);
    return (va - vb) * sign;
  });
}

/** Test seam and app-level reset. */
export function resetDataHubInspector(): void {
  topics.clear();
}
