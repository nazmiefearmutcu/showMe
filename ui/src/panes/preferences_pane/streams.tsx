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
} from "@/lib/sidecar";
import { SummaryStat } from "./migration";
import { DataHubInspector } from "./datahub-inspector";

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
  const subscribers = rows.reduce((sum, row) => sum + row.subscribers, 0);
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
      </CardBody>
      <CardHeader>Data-hub topics (this app)</CardHeader>
      <CardBody>
        <DataHubInspector />
      </CardBody>
    </Card>
  );
}
