/**
 * FIIF — India institutional flows (NSE FII/FPI and DII daily trading activity).
 *
 * Three views share one header: Flows (diverging net-flow bars per session with the
 * FII cumulative line), Table (buy, sell and net per session, newest first, with a
 * CSV export) and Rolling (5- and 20-session sums). Every number is served by the
 * backend; a missing leg stays an em dash and every view names its source and as-of.
 * Data refreshes automatically; there is no manual refresh control.
 */
import { useMemo, useState } from "react";
import "./FIIF.css";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Skeleton,
  StatCard,
  Tabs,
} from "@/design-system";
import { BarChart, TimeSeriesChart, downloadCsv, fileSlug } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  CSV_HEADER,
  csvRows,
  DEFAULT_LOOKBACK,
  flowChartModel,
  formatCrore,
  hasIndexOverlay,
  indexReturnPoints,
  LOOKBACK_OPTIONS,
  netTone,
  newestFirst,
  rollingCaption,
  UNIT_LABEL,
  type FiifLookback,
  type FiifPayload,
  type FiifRow,
} from "./FIIF-model";

const LOOKBACK_IDS = LOOKBACK_OPTIONS.map((o) => o.value);
const VIEW_ITEMS = [
  { id: "flows", label: "Flows" },
  { id: "table", label: "Table" },
  { id: "rolling", label: "Rolling" },
];
type ViewId = (typeof VIEW_ITEMS)[number]["id"];

const TABLE_COLUMNS: DataGridColumn<FiifRow>[] = [
  { key: "date", header: "Session", width: 104 },
  {
    key: "fii_buy",
    header: "FII buy",
    align: "right",
    numeric: true,
    render: (r) => formatCrore(r.fii_buy),
  },
  {
    key: "fii_sell",
    header: "FII sell",
    align: "right",
    numeric: true,
    render: (r) => formatCrore(r.fii_sell),
  },
  {
    key: "fii_net",
    header: "FII net",
    align: "right",
    numeric: true,
    render: (r) => formatCrore(r.fii_net, true),
  },
  {
    key: "dii_buy",
    header: "DII buy",
    align: "right",
    numeric: true,
    render: (r) => formatCrore(r.dii_buy),
  },
  {
    key: "dii_sell",
    header: "DII sell",
    align: "right",
    numeric: true,
    render: (r) => formatCrore(r.dii_sell),
  },
  {
    key: "dii_net",
    header: "DII net",
    align: "right",
    numeric: true,
    render: (r) => formatCrore(r.dii_net, true),
  },
  {
    key: "combined_net",
    header: "Combined net",
    align: "right",
    numeric: true,
    render: (r) => formatCrore(r.combined_net, true),
  },
];

function formatAsOf(value: string | null | undefined): string {
  return value && value.length > 0 ? value : "—";
}

export function FIIFPane({ code }: FunctionPaneProps) {
  const [lookback, setLookback] = usePersistentOption<FiifLookback>(
    "showme.fiif-lookback",
    LOOKBACK_IDS,
    DEFAULT_LOOKBACK,
  );
  const [view, setView] = useState<ViewId>("flows");

  const call = useFunction<FiifPayload>({
    code,
    params: { lookback },
  });

  const payload: FiifPayload = call.data?.data ?? {};
  const status = payload.status ?? "—";
  const rows = useMemo(() => payload.history ?? [], [payload.history]);
  const tableRows = useMemo(() => newestFirst(rows), [rows]);
  const chart = useMemo(() => flowChartModel(rows), [rows]);
  const indexPoints = useMemo(() => indexReturnPoints(rows), [rows]);
  const overlayOn = hasIndexOverlay(rows);
  // The overlay's reason is shown whenever the overlay draws nothing, including an ok fetch with no paired returns.
  const indexReason = payload.index?.reason ?? null;
  const latest = payload.latest ?? null;
  const rolling = payload.rolling;
  const sessions = rolling?.sessions_collected ?? 0;
  const asOf = payload.as_of ?? null;
  const source = payload.source ?? "NSE India FII/FPI and DII trading activity";
  const stale = payload.cache_state === "stale";
  const notPublished = status === "not_published";
  // A session not yet published still shows the sessions already stored.
  const ok = (status === "ok" || notPublished) && rows.length > 0;

  const exportCsv = () => {
    if (!rows.length) return;
    downloadCsv(
      fileSlug("fiif", lookback, asOf ?? "none"),
      [...CSV_HEADER],
      csvRows(rows),
      {
        source,
        asOf,
      },
    );
  };

  return (
    <Pane>
      <PaneHeader
        code={code}
        title="Institutional Flows"
        subtitle={`India FII/FPI and DII · ${UNIT_LABEL} · as of ${formatAsOf(asOf)}`}
        trailing={
          <FunctionControlGroup>
            <SegmentedControl
              label="HISTORY"
              title="Sessions served"
              value={lookback}
              options={LOOKBACK_OPTIONS}
              onChange={setLookback}
            />
            <LoadStatePill state={call.state} status={payload.status} />
          </FunctionControlGroup>
        }
      />
      <PaneBody>
        {!call.data && call.state === "error" ? (
          <Empty
            title="Could not load institutional flows"
            body={call.error?.message ?? "The request failed."}
          />
        ) : !call.data ? (
          <div className="u-grid-gap-12">
            <Skeleton height={64} />
            <Skeleton height={180} />
          </div>
        ) : status === "provider_unavailable" ? (
          <Empty
            title="NSE flows unavailable"
            body={
              payload.reason ??
              "The NSE FII/DII feed did not answer and no session is stored yet."
            }
          />
        ) : status === "input_error" ? (
          <Empty
            title="Check the selection"
            body={payload.reason ?? "The history option is not valid."}
          />
        ) : !ok ? (
          <Empty
            title={notPublished ? "Not yet published" : "No sessions stored yet"}
            body={
              payload.reason ??
              "NSE publishes the FII/DII report each evening; sessions are stored as they are seen."
            }
          />
        ) : (
          <>
            {notPublished && (
              <p className="fiif-note" role="status">
                {payload.reason}
              </p>
            )}
            {stale && (
              <p className="fiif-note fiif-note--warn" role="status">
                NSE could not be reached. Showing stored sessions up to {asOf}.
              </p>
            )}

            <div className="fiif-cards">
              <StatCard
                label="FII/FPI net · latest"
                value={formatCrore(latest?.fii_net, true)}
                tone={netTone(latest?.fii_net)}
                caption={`${UNIT_LABEL} · ${formatAsOf(latest?.date)}`}
              />
              <StatCard
                label="DII net · latest"
                value={formatCrore(latest?.dii_net, true)}
                tone={netTone(latest?.dii_net)}
                caption={`${UNIT_LABEL} · ${formatAsOf(latest?.date)}`}
              />
              <StatCard
                label="Combined net · latest"
                value={formatCrore(latest?.combined_net, true)}
                tone={netTone(latest?.combined_net)}
                caption={`${UNIT_LABEL} · FII + DII`}
              />
              <StatCard
                label="Sessions stored"
                value={String(payload.history_sessions ?? rows.length)}
                caption={`since ${payload.collecting_since ?? "—"}`}
              />
            </div>

            <Tabs
              items={VIEW_ITEMS}
              active={view}
              onChange={(id) => setView(id as ViewId)}
              variant="segmented"
              ariaLabel="Institutional flow views"
            />

            {view === "flows" && (
              <section aria-label="Daily net flows" className="fiif-panel">
                <BarChart
                  title="Daily net flows"
                  subtitle={`${UNIT_LABEL} · bars: FII/FPI and DII net · line: FII/FPI cumulative since ${payload.collecting_since ?? "—"}`}
                  categories={chart.categories}
                  series={chart.series}
                  mode="grouped"
                  valueFormat={{ decimals: 0 }}
                  showValues="never"
                  refLines={[{ value: 0 }]}
                  height={300}
                  source={source}
                  asOf={asOf}
                  exportName={`fiif-net-${lookback}`}
                  testId="fiif-net-chart"
                />
                {overlayOn && (
                  <TimeSeriesChart
                    title="NIFTY 50 daily return"
                    subtitle="Percent, close to close, on its own axis (not the crore scale)"
                    series={[
                      {
                        id: "index_return",
                        label: "NIFTY 50 daily return (%)",
                        points: indexPoints,
                        kind: "bar",
                      },
                    ]}
                    height={150}
                    valueFormat={{ suffix: "%", decimals: 2 }}
                    refLines={[{ value: 0 }]}
                    hidePresets
                    hideValueModes
                    source="Yahoo Finance daily close, ^NSEI"
                    asOf={payload.index?.as_of ?? null}
                    exportName={`fiif-nifty-return-${lookback}`}
                    testId="fiif-index-chart"
                  />
                )}
                {!overlayOn && indexReason && (
                  <p className="fiif-note" role="note">
                    NIFTY 50 overlay: {indexReason}
                  </p>
                )}
              </section>
            )}

            {view === "table" && (
              <section aria-label="Session table" className="fiif-panel">
                <div className="fiif-toolbar">
                  <span className="fiif-hint">
                    {rows.length} sessions · {UNIT_LABEL} · — means not reported by NSE
                  </span>
                  <button
                    type="button"
                    className="btn"
                    onClick={exportCsv}
                    disabled={!rows.length}
                  >
                    Export CSV
                  </button>
                </div>
                <DataGrid
                  columns={TABLE_COLUMNS}
                  rows={tableRows}
                  rowKey={(r) => r.date}
                  ariaLabel="Institutional flows by session"
                />
              </section>
            )}

            {view === "rolling" && (
              <section aria-label="Rolling sums" className="fiif-panel">
                <div className="fiif-cards">
                  <StatCard
                    label="FII/FPI · 5 sessions"
                    value={formatCrore(rolling?.fii_net_5d, true)}
                    tone={netTone(rolling?.fii_net_5d)}
                    caption={rollingCaption(rolling?.fii_net_5d, sessions, 5)}
                  />
                  <StatCard
                    label="FII/FPI · 20 sessions"
                    value={formatCrore(rolling?.fii_net_20d, true)}
                    tone={netTone(rolling?.fii_net_20d)}
                    caption={rollingCaption(rolling?.fii_net_20d, sessions, 20)}
                  />
                  <StatCard
                    label="DII · 5 sessions"
                    value={formatCrore(rolling?.dii_net_5d, true)}
                    tone={netTone(rolling?.dii_net_5d)}
                    caption={rollingCaption(rolling?.dii_net_5d, sessions, 5)}
                  />
                  <StatCard
                    label="DII · 20 sessions"
                    value={formatCrore(rolling?.dii_net_20d, true)}
                    tone={netTone(rolling?.dii_net_20d)}
                    caption={rollingCaption(rolling?.dii_net_20d, sessions, 20)}
                  />
                </div>
                <p className="fiif-hint">
                  Sums cover the sessions this app has stored since{" "}
                  {payload.collecting_since ?? "—"}. A sum appears once its full window is
                  collected and no leg in it is missing.
                </p>
              </section>
            )}
          </>
        )}
      </PaneBody>
      <PaneFooter>
        <span className="u-text-mute">
          Source: {source}
          {payload.fetched_at ? ` · fetched ${payload.fetched_at}` : ""}
          {payload.cache_state ? ` · ${payload.cache_state}` : ""}
        </span>
      </PaneFooter>
    </Pane>
  );
}

export default FIIFPane;
