/**
 * One developer table for every data topic the app runs, in one vocabulary.
 *
 * Three sources feed the table, and each row names its origin:
 *   - client   quote topics from the multiplexer registry (lib/datahub-inspector.ts)
 *   - stream   backend stream channels from GET /api/stream/stats (one per symbol)
 *   - websocket backend websocket endpoints (/ws/quote and friends) from the same payload
 *
 * Every age is a millisecond age measured by the clock that owns the value: the
 * client rows use this window's clock, the backend rows use the backend clock. A
 * value the source did not report is null and renders as a gap, never as zero.
 * State labels follow the source's own vocabulary (PUSH/IN-FLIGHT for the client,
 * LIVE/DEGRADED/STALE/IDLE for the backend), so each row reads the same way the
 * rest of the app reads it.
 */
import type { TopicRow } from "@/lib/datahub-inspector";
import type { StreamChannelStats, WebSocketTopicStats } from "@/lib/sidecar";
import { streamTopicTier, webSocketTopicState } from "./stream-health";

export type TopicOrigin = "client" | "stream" | "websocket";
export type TopicTone = "positive" | "warn" | "negative" | "muted";

export const ORIGIN_LABEL: Record<TopicOrigin, string> = {
  client: "Client",
  stream: "Stream",
  websocket: "WebSocket",
};

export interface DataHubTopicRow {
  /** Unique across origins, stable across polls. */
  id: string;
  origin: TopicOrigin;
  /** Symbol (stream), route (websocket) or quote:<SYMBOL> (client). */
  topic: string;
  /** Source of the row's data, shown beside the topic name when known. */
  detail: string | null;
  subscribers: number | null;
  publishes: number | null;
  lastPublishAgeMs: number | null;
  lastRefreshAgeMs: number | null;
  errors: number | null;
  lastError: string | null;
  lastErrorAgeMs: number | null;
  stateLabel: string;
  stateTone: TopicTone;
}

export type TopicNumericKey =
  "subscribers" | "publishes" | "lastPublishAgeMs" | "lastRefreshAgeMs" | "errors";

export interface BackendTopicInput {
  channels: StreamChannelStats[];
  /** Undefined when the backend build does not report websocket endpoints. */
  websocket: WebSocketTopicStats[] | undefined;
  /**
   * Wall-clock ms of the poll that produced `channels` and `websocket`. Backend ages were
   * measured at that moment, so each one is advanced by the time elapsed since then. Omit
   * only when no poll time is known; the ages are then used as reported.
   */
  fetchedAtMs?: number | null;
  /** Message of the latest failed poll. The rows shown are then the last good poll. */
  error?: string | null;
}

function nonNegative(value: number | null | undefined): number | null {
  return value == null || !Number.isFinite(value) ? null : Math.max(0, value);
}

/** A backend age advanced by the time since its poll; null stays a gap. */
function aged(value: number | null | undefined, elapsedMs: number): number | null {
  const base = nonNegative(value);
  return base === null ? null : base + elapsedMs;
}

function clientRow(row: TopicRow, nowMs: number): DataHubTopicRow {
  const label = {
    push: "PUSH",
    "in-flight": "IN-FLIGHT",
    error: "ERROR",
    idle: "IDLE",
  }[row.state];
  const tone: TopicTone = {
    push: "positive",
    "in-flight": "warn",
    error: "negative",
    idle: "muted",
  }[row.state] as TopicTone;
  return {
    id: `client:${row.topic}`,
    origin: "client",
    topic: row.topic,
    detail: null,
    subscribers: row.subscribers,
    publishes: row.publishes,
    lastPublishAgeMs:
      row.lastPublishAt === null ? null : Math.max(0, nowMs - row.lastPublishAt),
    lastRefreshAgeMs:
      row.lastRefreshAt === null ? null : Math.max(0, nowMs - row.lastRefreshAt),
    errors: row.errors,
    lastError: row.lastError?.message ?? null,
    lastErrorAgeMs: row.lastError === null ? null : Math.max(0, nowMs - row.lastError.at),
    stateLabel: label,
    stateTone: tone,
  };
}

function streamRow(channel: StreamChannelStats, elapsedMs: number): DataHubTopicRow {
  const status = channel.status ?? "";
  const lastTickAge = aged(channel.last_tick_age_ms, elapsedMs);
  const lastErrorAge = aged(channel.last_error_age_ms, elapsedMs);
  let stateLabel: string;
  let stateTone: TopicTone;
  if (status === "error") {
    stateLabel = "ERROR";
    stateTone = "negative";
  } else if (status === "idle") {
    stateLabel = "IDLE";
    stateTone = "muted";
  } else {
    const tier = streamTopicTier({
      status: channel.status,
      last_tick_age_ms: lastTickAge,
      last_error: channel.last_error,
      last_error_age_ms: lastErrorAge,
    });
    stateLabel = { live: "LIVE", degraded: "DEGRADED", stale: "STALE" }[tier];
    stateTone = { live: "positive", degraded: "warn", stale: "negative" }[
      tier
    ] as TopicTone;
  }
  const detailParts = [
    channel.source,
    channel.last_price == null ? null : `last ${channel.last_price}`,
  ];
  return {
    id: `stream:${channel.symbol}`,
    origin: "stream",
    topic: channel.symbol,
    detail: detailParts.filter((p): p is string => p !== null).join(" · ") || null,
    subscribers: nonNegative(channel.subscribers),
    publishes: nonNegative(channel.publish_count),
    lastPublishAgeMs: lastTickAge,
    lastRefreshAgeMs: aged(channel.last_refresh_age_ms, elapsedMs),
    errors: nonNegative(channel.error_count),
    lastError: channel.last_error ?? null,
    lastErrorAgeMs: lastErrorAge,
    stateLabel,
    stateTone,
  };
}

function websocketRow(endpoint: WebSocketTopicStats, elapsedMs: number): DataHubTopicRow {
  const lastErrorAge = aged(endpoint.last_error_age_ms, elapsedMs);
  const state = webSocketTopicState({
    subscribers: endpoint.subscribers,
    error_count: endpoint.error_count,
    last_error_age_ms: lastErrorAge,
  });
  return {
    id: `websocket:${endpoint.topic}`,
    origin: "websocket",
    topic: endpoint.topic,
    detail: null,
    subscribers: nonNegative(endpoint.subscribers),
    publishes: nonNegative(endpoint.publish_count),
    lastPublishAgeMs: aged(endpoint.last_publish_age_ms, elapsedMs),
    lastRefreshAgeMs: aged(endpoint.last_refresh_age_ms, elapsedMs),
    errors: nonNegative(endpoint.error_count),
    lastError: endpoint.last_error ?? null,
    lastErrorAgeMs: lastErrorAge,
    stateLabel: { live: "LIVE", degraded: "DEGRADED", stale: "STALE", idle: "IDLE" }[state],
    stateTone: { live: "positive", degraded: "warn", stale: "negative", idle: "muted" }[
      state
    ] as TopicTone,
  };
}

/** Every row from the three sources, in source order (client, stream, websocket). */
export function buildDataHubRows(
  client: readonly TopicRow[],
  backend: BackendTopicInput | null,
  nowMs: number,
): DataHubTopicRow[] {
  const rows = client.map((r) => clientRow(r, nowMs));
  if (backend) {
    const elapsedMs =
      backend.fetchedAtMs == null ? 0 : Math.max(0, nowMs - backend.fetchedAtMs);
    rows.push(...backend.channels.map((c) => streamRow(c, elapsedMs)));
    rows.push(...(backend.websocket ?? []).map((w) => websocketRow(w, elapsedMs)));
  }
  return rows;
}

/** Case-insensitive substring filter over the topic name. An empty query keeps every row. */
export function filterDataHubRows(
  rows: readonly DataHubTopicRow[],
  query: string,
): DataHubTopicRow[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...rows];
  return rows.filter((r) => r.topic.toLowerCase().includes(q));
}

function numericValue(row: DataHubTopicRow, key: TopicNumericKey): number | null {
  switch (key) {
    case "subscribers":
      return row.subscribers;
    case "publishes":
      return row.publishes;
    case "lastPublishAgeMs":
      return row.lastPublishAgeMs;
    case "lastRefreshAgeMs":
      return row.lastRefreshAgeMs;
    case "errors":
      return row.errors;
  }
}

/**
 * Numeric sort. A row whose value is null sorts last in both directions, so a topic
 * that never published is never ranked as the lowest. Ties sort by topic name.
 */
export function sortDataHubRows(
  rows: readonly DataHubTopicRow[],
  key: TopicNumericKey,
  direction: "asc" | "desc",
): DataHubTopicRow[] {
  const sign = direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = numericValue(a, key);
    const vb = numericValue(b, key);
    if (va === null && vb === null) return a.topic.localeCompare(b.topic);
    if (va === null) return 1;
    if (vb === null) return -1;
    if (va === vb) return a.topic.localeCompare(b.topic);
    return (va - vb) * sign;
  });
}
