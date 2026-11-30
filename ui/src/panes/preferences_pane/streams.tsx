import { useEffect, useState } from "react";
import { Card, CardBody, CardHeader, Pill } from "@/design-system";
import { t } from "@/i18n";
import { useAppStore } from "@/lib/store";
import { usePaneIsVisible } from "@/lib/pane-visibility";
import { fetchStreamStats } from "@/lib/sidecar";
import { SummaryStat } from "./migration";
import { DataHubInspector } from "./datahub-inspector";

/**
 * Streams section of Preferences: the backend stream hub and websocket endpoints
 * (GET /api/stream/stats, polled every 2.5 s while visible) and, in one developer
 * table below, every data topic the app runs (client quotes, stream channels and
 * websocket endpoints) with subscribers, publishes, last publish and refresh,
 * errors and state.
 */
export function StreamsSection() {
  const port = useAppStore((s) => s.sidecarPort);
  const [stats, setStats] = useState<Awaited<ReturnType<typeof fetchStreamStats>> | null>(null);
  // Wall-clock time of the poll that produced `stats`; the table advances each age from it.
  const [statsAt, setStatsAt] = useState<number | null>(null);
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
        if (!cancelled) { setStats(result); setStatsAt(Date.now()); setError(null); }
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
  const subscribers = rows.reduce((sum, row) => sum + row.subscribers, 0);
  const backend =
    stats == null
      ? null
      : {
          channels: rows,
          websocket: stats.websocket_topics,
          fetchedAtMs: statsAt,
          error,
        };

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
        ) : loading && stats === null ? (
          <div role="status" aria-live="polite" className="u-text-mute u-text-12">
            loading stream channels…
          </div>
        ) : null}
      </CardBody>
      <CardHeader>Data-hub topics (this app and the backend)</CardHeader>
      <CardBody>
        <DataHubInspector backend={backend} />
      </CardBody>
    </Card>
  );
}
