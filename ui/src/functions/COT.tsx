/**
 * COT — Commitments of Traders (CFTC public reporting, keyless).
 *
 * Market search and a weekly report per trader group. Three views share one
 * header: Report (the weekly table with week-on-week changes), Sentiment (net
 * position and open-interest cards with a three-year percentile and a 52-week
 * percentile trend) and History (net positions with open interest on a second
 * axis, extreme-percentile bands and zero-line flips). Every number is served by
 * the backend; a gap stays a gap and every view states its source and as-of.
 */
import { useMemo, useState, type FormEvent } from "react";
import "./COT.css";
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
  StatusDivider,
  StatusSection,
  Tabs,
} from "@/design-system";
import { downloadCsv, fileSlug, TimeSeriesChart } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption, usePersistentString } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  buildHistorySeries,
  CSV_HEADER,
  csvRows,
  DEFAULT_MARKET,
  extremeBands,
  formatChange,
  formatContracts,
  formatPercentile,
  LOOKBACK_OPTIONS,
  percentileTrend,
  REPORT_OPTIONS,
  readTone,
  reportRows,
  zeroFlipMarkers,
  type CotHistoryRow,
  type CotLookback,
  type CotPayload,
  type CotReportType,
} from "./COT-model";

const REPORT_IDS = REPORT_OPTIONS.map((o) => o.value);
const LOOKBACK_IDS = LOOKBACK_OPTIONS.map((o) => o.value);
const VIEW_ITEMS = [
  { id: "report", label: "Report" },
  { id: "sentiment", label: "Sentiment" },
  { id: "history", label: "History" },
];
type ViewId = (typeof VIEW_ITEMS)[number]["id"];

const MIN_SEARCH_CHARS = 2;

const REPORT_COLUMNS: DataGridColumn<CotHistoryRow>[] = [
  { key: "date", header: "Report date", width: 104 },
  {
    key: "open_interest",
    header: "Open int.",
    align: "right",
    numeric: true,
    render: (r) => formatContracts(r.open_interest),
  },
  {
    key: "open_interest_chg",
    header: "OI Δ",
    align: "right",
    numeric: true,
    render: (r) => formatChange(r.open_interest_chg),
  },
  {
    key: "commercial_long",
    header: "Comm. long",
    align: "right",
    numeric: true,
    render: (r) => formatContracts(r.commercial_long),
  },
  {
    key: "commercial_short",
    header: "Comm. short",
    align: "right",
    numeric: true,
    render: (r) => formatContracts(r.commercial_short),
  },
  {
    key: "commercial_net",
    header: "Comm. net",
    align: "right",
    numeric: true,
    render: (r) => formatContracts(r.commercial_net),
  },
  {
    key: "commercial_net_chg",
    header: "Comm. Δ",
    align: "right",
    numeric: true,
    render: (r) => formatChange(r.commercial_net_chg),
  },
  {
    key: "speculative_long",
    header: "Spec. long",
    align: "right",
    numeric: true,
    render: (r) => formatContracts(r.speculative_long),
  },
  {
    key: "speculative_short",
    header: "Spec. short",
    align: "right",
    numeric: true,
    render: (r) => formatContracts(r.speculative_short),
  },
  {
    key: "speculative_net",
    header: "Spec. net",
    align: "right",
    numeric: true,
    render: (r) => formatContracts(r.speculative_net),
  },
  {
    key: "speculative_net_chg",
    header: "Spec. Δ",
    align: "right",
    numeric: true,
    render: (r) => formatChange(r.speculative_net_chg),
  },
  {
    key: "spread",
    header: "Spread",
    align: "right",
    numeric: true,
    render: (r) => formatContracts(r.spread),
  },
];

export function COTPane({ code }: FunctionPaneProps) {
  const [reportType, setReportType] = usePersistentOption<CotReportType>(
    "showme.cot-report",
    REPORT_IDS,
    "disaggregated",
  );
  const [lookback, setLookback] = usePersistentOption<CotLookback>(
    "showme.cot-lookback",
    LOOKBACK_IDS,
    "3Y",
  );
  const [market, setMarket] = usePersistentString("showme.cot-market", DEFAULT_MARKET);
  const [view, setView] = useState<ViewId>("report");
  const [searchInput, setSearchInput] = useState("");
  const [searchText, setSearchText] = useState("");

  const searchFn = useFunction<CotPayload>({
    code,
    params: { query: searchText },
    enabled: searchText.length >= MIN_SEARCH_CHARS,
    autoRefreshMs: false,
  });
  const report = useFunction<CotPayload>({
    code,
    params: { market, report_type: reportType, lookback },
  });

  const payload: CotPayload = report.data?.data ?? {};
  const status = payload.status ?? "—";
  const history = useMemo(() => payload.history ?? [], [payload.history]);
  const reportRowsList = useMemo(() => reportRows(history), [history]);
  const series = useMemo(() => buildHistorySeries(history), [history]);
  const bands = useMemo(() => extremeBands(history, "speculative_net_pctl"), [history]);
  const flips = useMemo(() => zeroFlipMarkers(history, "speculative_net"), [history]);
  const marketName = payload.market?.name ?? null;
  const asOf = payload.as_of ?? null;
  const source = payload.source ?? "CFTC Public Reporting";
  const stale = payload.cache_state === "stale";
  const searchPayload: CotPayload = searchFn.data?.data ?? {};
  const matches = searchPayload.search ?? [];
  const ok = status === "ok" && history.length > 0;

  const onSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSearchText(searchInput.trim());
  };

  const exportCsv = () => {
    if (!ok) return;
    downloadCsv(
      fileSlug("cot", payload.market?.code ?? market, reportType, lookback),
      [...CSV_HEADER],
      csvRows(history),
      { source, asOf },
    );
  };

  const sentiment = payload.sentiment ?? null;

  return (
    <Pane>
      <PaneHeader
        code={code}
        title="Commitments of Traders"
        subtitle={`${marketName ?? `CFTC ${market}`} · ${payload.report_label ?? reportLabel(reportType)} · as of ${asOf ?? "—"}`}
        trailing={
          <FunctionControlGroup>
            <SegmentedControl
              label="REPORT"
              title="CFTC report type"
              value={reportType}
              options={REPORT_OPTIONS}
              onChange={setReportType}
            />
            <SegmentedControl
              label="HISTORY"
              title="Weeks of history served"
              value={lookback}
              options={LOOKBACK_OPTIONS}
              onChange={setLookback}
            />
            <LoadStatePill state={report.state} status={payload.status} />
          </FunctionControlGroup>
        }
      />
      <PaneBody>
        <form
          onSubmit={onSearch}
          role="search"
          aria-label="Search CFTC markets"
          className="cot-search"
        >
          <label htmlFor="cot-search-input" className="cot-search__label">
            Market
          </label>
          <input
            id="cot-search-input"
            className="cot-search__input"
            type="text"
            value={searchInput}
            placeholder="Search a market name, e.g. GOLD, EURO, CRUDE"
            onChange={(event) => setSearchInput(event.target.value)}
            autoComplete="off"
          />
          <button
            type="submit"
            className="btn"
            disabled={searchInput.trim().length < MIN_SEARCH_CHARS}
          >
            Search
          </button>
        </form>

        {searchText.length >= MIN_SEARCH_CHARS && (
          <SearchResults
            state={searchFn.state}
            matches={matches}
            reason={searchPayload.reason ?? null}
            status={searchPayload.status ?? null}
            onPick={(picked) => {
              setMarket(picked);
              setSearchText("");
              setSearchInput("");
            }}
          />
        )}

        {!report.data && report.state === "error" ? (
          <Empty
            title="Could not load COT"
            body={report.error?.message ?? "The request failed."}
          />
        ) : !report.data ? (
          <div className="u-grid-gap-12">
            <Skeleton height={64} />
            <Skeleton height={180} />
          </div>
        ) : status === "provider_unavailable" ? (
          <Empty
            title="CFTC data unavailable"
            body={
              payload.reason ??
              "The CFTC public reporting API did not answer and no cached report exists."
            }
          />
        ) : status === "input_error" ? (
          <Empty
            title="Check the selection"
            body={payload.reason ?? "The market code or options are not valid."}
          />
        ) : !ok ? (
          <Empty
            title={
              payload.not_published ? "Not published in this report" : "No report rows"
            }
            body={payload.reason ?? "No CFTC weekly rows are available for this market."}
            action={
              payload.next_actions?.length ? (
                <span className="u-text-mute">{payload.next_actions[0]}</span>
              ) : undefined
            }
          />
        ) : (
          <>
            {stale && (
              <p className="cot-note cot-note--warn" role="status">
                CFTC API unreachable. Showing the last cached report from {asOf}.
              </p>
            )}
            <Tabs
              items={VIEW_ITEMS}
              active={view}
              onChange={(id) => setView(id as ViewId)}
              variant="segmented"
              ariaLabel="COT views"
            />

            {view === "report" && (
              <section aria-label="Weekly report" className="cot-panel">
                <div className="cot-toolbar">
                  <span className="cot-hint">
                    {history.length} weekly reports · changes are week on week · — means not
                    published or not reported
                  </span>
                  <button type="button" className="btn" onClick={exportCsv} disabled={!ok}>
                    Export CSV
                  </button>
                </div>
                <DataGrid
                  columns={REPORT_COLUMNS}
                  rows={reportRowsList}
                  rowKey={(row) => row.date}
                  density="compact"
                  ariaLabel={`COT weekly report for ${marketName ?? market}`}
                  keyboardNavigable
                  pageSize={25}
                  columnsMenu
                  persistKey="cot-report"
                />
              </section>
            )}

            {view === "sentiment" && sentiment && (
              <section aria-label="Positioning sentiment" className="cot-panel">
                <div className="cot-cards">
                  <StatCard
                    label="Commercial net"
                    value={formatContracts(sentiment.commercial.net)}
                    caption={`${sentiment.commercial.bias} · ${sentiment.commercial.reading} · pctl ${formatPercentile(sentiment.commercial.percentile)} (${sentiment.commercial.sample_weeks} wks)`}
                    delta={sentiment.commercial.net_change ?? undefined}
                    deltaFormat="raw"
                    tone={readTone(sentiment.commercial)}
                    trend={percentileTrend(history, "commercial_net_pctl")}
                  />
                  <StatCard
                    label="Speculative net"
                    value={formatContracts(sentiment.speculative.net)}
                    caption={`${sentiment.speculative.bias} · ${sentiment.speculative.reading} · pctl ${formatPercentile(sentiment.speculative.percentile)} (${sentiment.speculative.sample_weeks} wks)`}
                    delta={sentiment.speculative.net_change ?? undefined}
                    deltaFormat="raw"
                    tone={readTone(sentiment.speculative)}
                    trend={percentileTrend(history, "speculative_net_pctl")}
                  />
                  <StatCard
                    label="Open interest"
                    value={formatContracts(sentiment.open_interest.value)}
                    caption={`pctl ${formatPercentile(sentiment.open_interest.percentile)} (${sentiment.open_interest.sample_weeks} wks)`}
                    delta={sentiment.open_interest.change ?? undefined}
                    deltaFormat="raw"
                    trend={percentileTrend(history, "open_interest_pctl")}
                  />
                </div>
                <p className="cot-hint">
                  Percentile = share of the trailing {sentiment.commercial.window_weeks}{" "}
                  weeks at or below the current net position (0 = most short, 100 = most
                  long). Commercial reads are contrarian; speculative reads are trend.
                  Positioning heuristics, not forecasts. Sparklines show the last 52 weeks.
                </p>
                {sentiment.note && (
                  <p className="cot-note" role="note">
                    {sentiment.note}
                  </p>
                )}
              </section>
            )}

            {view === "history" && (
              <section aria-label="Historical positioning" className="cot-panel">
                <TimeSeriesChart
                  series={series}
                  bands={bands}
                  markers={flips}
                  refLines={[{ value: 0, label: "0", axis: "left" }]}
                  title="Net positions and open interest"
                  subtitle={`${history.length} weekly reports · shaded: speculative percentile extreme (≥80 or ≤20) · flip: net crosses zero`}
                  height={340}
                  valueFormat={{ decimals: 0 }}
                  hidePresets
                  hideValueModes
                  source={source}
                  asOf={asOf}
                  exportName={`cot-${(payload.market?.code ?? market).toLowerCase()}`}
                  testId="cot-history-chart"
                />
              </section>
            )}
          </>
        )}
      </PaneBody>
      <PaneFooter>
        <StatusSection label="source" value={source} />
        <StatusDivider />
        <StatusSection label="as of" value={asOf ?? "—"} tone="accent" />
        <StatusDivider />
        <StatusSection label="cache" value={payload.cache_state ?? "—"} />
        <StatusDivider />
        <StatusSection
          label="percentile window"
          value={`${payload.percentile_window_weeks ?? 156} wks`}
        />
      </PaneFooter>
    </Pane>
  );
}

function reportLabel(reportType: CotReportType): string {
  return REPORT_OPTIONS.find((o) => o.value === reportType)?.title ?? reportType;
}

function SearchResults({
  state,
  matches,
  reason,
  status,
  onPick,
}: {
  state: string;
  matches: { code: string; market: string; commodity: string }[];
  reason: string | null;
  status: string | null;
  onPick: (code: string) => void;
}) {
  if (state === "loading" || state === "idle") {
    return <Skeleton height={32} />;
  }
  if (
    status === "provider_unavailable" ||
    status === "input_error" ||
    matches.length === 0
  ) {
    return (
      <p className="cot-note" role="status">
        {reason ?? "No markets match that search."}
      </p>
    );
  }
  return (
    <ul className="cot-results" aria-label="Matching CFTC markets">
      {matches.map((m) => (
        <li key={m.code}>
          <button
            type="button"
            className="cot-results__item"
            onClick={() => onPick(m.code)}
          >
            <span>{m.market || m.code}</span>
            <span className="cot-results__code">{m.code}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
