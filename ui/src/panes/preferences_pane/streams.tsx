import { useEffect, useMemo, useState } from "react";
import {
  Card,
  CardBody,
  CardHeader,
  DataGrid,
  type DataGridColumn,
  Pill,
} from "@/design-system";
import { t } from "@/i18n";
import { useAppStore } from "@/lib/store";
import { usePaneIsVisible } from "@/lib/pane-visibility";
import {
  fetchStreamStats,
  type StreamChannelStats,
  type WebSocketTopicStats,
} from "@/lib/sidecar";
import { SummaryStat } from "./migration";
import { DataHubInspector } from "./datahub-inspector";
import {
  STREAM_TIER_LABEL,
  STREAM_TIER_TONE,
  WS_TOPIC_STATE_LABEL,
  WS_TOPIC_STATE_TONE,
  streamAgeText,
  streamTopicTier,
  webSocketTopicState,
} from "./stream-health";

export function StreamsSection() {
  const port = useAppStore((s) => s.sidecarPort);
  const [stats, setStats] = useState<Awaited<ReturnType<typeof fetchStreamStats>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const visible = usePaneIsVisible();

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      setLoading(true);
      try {
        const result = await fetchStreamStats();
        if (!cancelled) { setStats(result); setError(null); }
      } catch (err) {
        if (!cancelled) setError(String(err));
      } finally {
        if (!cancelled) { setLoading(false); timer = setTimeout(() => void poll(), 2_500); }
      }
    };
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [port, visible]);

  const rows = stats?.channels ?? [];
  const wsRows = stats?.websocket_topics ?? [];
  const subscribers = rows.reduce((sum, row) => sum + row.subscribers, 0);
  const wsCols = useMemo<DataGridColumn<WebSocketTopicStats>[]>(
    () => [
      { key: "topic", header: "Endpoint", width: 140 },
      {
        key: "subscribers",
        header: "Connections",
        numeric: true,
        width: 110,
        render: (row) => (row.subscribers == null ? "—" : row.subscribers.toLocaleString("en-US")),
      },
      {
        key: "publish_count",
        header: "Messages",
        numeric: true,
        width: 100,
        render: (row) => (row.publish_count == null ? "—" : row.publish_count.toLocaleString("en-US")),
      },
      {
        key: "last_publish_age_ms",
        header: "Last message",
        width: 120,
        render: (row) => (
          <span className="u-text-secondary" data-testid={`ws-last-publish-${row.topic}`}>
            {streamAgeText(row.last_publish_age_ms)}
          </span>
        ),
      },
      {
        key: "error_count",
        header: "Errors",
        numeric: true,
        width: 80,
        render: (row) => (row.error_count == null ? "—" : row.error_count),
      },
      {
        key: "last_error",
        header: "Last error",
        width: 220,
        render: (row) =>
          row.last_error ? (
            <span className="u-text-negative" title={row.last_error} data-testid={`ws-last-error-${row.topic}`}>
              {row.last_error.length > 60 ? `${row.last_error.slice(0, 60)}…` : row.last_error}
            </span>
          ) : (
            <span className="u-text-mute">none</span>
          ),
      },
      {
        key: "state",
        header: "State",
        width: 110,
        render: (row) => {
          const state = webSocketTopicState(row);
          return (
            <span data-testid={`ws-state-${row.topic}`}>
              <Pill tone={WS_TOPIC_STATE_TONE[state]} withDot={false}>
                {WS_TOPIC_STATE_LABEL[state]}
              </Pill>
            </span>
          );
        },
      },
    ],
    [],
  );
  const cols = useMemo<DataGridColumn<StreamChannelStats>[]>(
    () => [
      { key: "symbol", header: "Symbol", width: 120 },
      {
        key: "subscribers",
        header: "Subs",
        numeric: true,
        width: 80,
      },
      {
        key: "publish_count",
        header: "Publishes",
        numeric: true,
        width: 100,
        // A missing counter is a gap, never a zero.
        render: (row) => (row.publish_count == null ? "—" : row.publish_count.toLocaleString("en-US")),
      },
      {
        key: "last_tick_age_ms",
        header: "Last publish",
        width: 110,
        render: (row) => (
          <span className="u-text-secondary" data-testid={`stream-last-publish-${row.symbol}`}>
            {streamAgeText(row.last_tick_age_ms)}
          </span>
        ),
      },
      {
        key: "error_count",
        header: "Errors",
        numeric: true,
        width: 80,
        render: (row) => (row.error_count == null ? "—" : row.error_count),
      },
      {
        key: "last_error",
        header: "Last error",
        width: 200,
        render: (row) =>
          row.last_error ? (
            <span className="u-text-negative" title={row.last_error} data-testid={`stream-last-error-${row.symbol}`}>
              {row.last_error.length > 60 ? `${row.last_error.slice(0, 60)}…` : row.last_error}
            </span>
          ) : (
            <span className="u-text-mute">none</span>
          ),
      },
      {
        key: "state",
        header: "State",
        width: 110,
        render: (row) => {
          const tier = streamTopicTier(row);
          return (
            <span data-testid={`stream-state-${row.symbol}`}>
              <Pill tone={STREAM_TIER_TONE[tier]} withDot={false}>
                {STREAM_TIER_LABEL[tier]}
              </Pill>
            </span>
          );
        },
      },
      {
        key: "last_price",
        header: "Last",
        numeric: true,
        width: 120,
        render: (row) =>
          row.last_price == null
            ? "-"
            : row.last_price.toLocaleString("en-US", {
                maximumFractionDigits: 6,
              }),
      },
      {
        key: "source",
        header: "Source",
        width: 100,
        render: (row) => row.source ?? "-",
      },
    ],
    [],
  );

  return (
    <Card>
      <CardHeader
        trailing={
          <span className="u-flex u-gap-6 u-items-center">
            <Pill tone={subscribers > 0 ? "positive" : "muted"} withDot={subscribers > 0}>
              {subscribers} subs
            </Pill>

          </span>
        }
      >
        {t("preferences.streams")}
      </CardHeader>
      <CardBody>
        <div className="streams-stat-grid">
          <SummaryStat label="channels" value={rows.length} />
          <SummaryStat label="subscribers" value={subscribers} />
          <SummaryStat
            label="status"
            value={error ? "error" : subscribers > 0 ? "live" : "idle"}
          />
        </div>

        {error ? (
          <pre role="alert" className="streams-error">{error}</pre>
        ) : loading && rows.length === 0 ? (
          <div role="status" aria-live="polite" className="u-text-mute u-text-12">
            loading stream channels…
          </div>
        ) : rows.length === 0 ? (
          <div className="u-text-mute u-text-12">
            no active stream channels
          </div>
        ) : (
          <DataGrid
            columns={cols}
            rows={rows}
            rowKey={(row) => row.symbol}
            density="compact"
          />
        )}

        <h3 className="u-text-12 u-text-mute">WebSocket endpoints</h3>
        {stats == null ? null : stats.websocket_topics === undefined ? (
          <div className="u-text-mute u-text-12" data-testid="ws-topics-unavailable">
            this backend build does not report websocket endpoints
          </div>
        ) : (
          <DataGrid
            columns={wsCols}
            rows={wsRows}
            rowKey={(row) => row.topic}
            density="compact"
          />
        )}
      </CardBody>
      <CardHeader>Data-hub topics (this app)</CardHeader>
      <CardBody>
        <DataHubInspector />
      </CardBody>
    </Card>
  );
}
