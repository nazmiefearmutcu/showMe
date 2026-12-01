/**
 * BacktestResults — the results view shared by STRA (saved strategy backtest)
 * and the BTFW section of PortfolioAnalytics.
 *
 * One calm surface, grouped by Tabs: Equity (equity over drawdown), Metrics
 * (the KPI grid), Trades (ledger with CSV and JSON export), Monthly
 * (diverging heatmap), Drawdowns (episodes), Rolling (Sharpe and volatility)
 * and Robustness (benchmark-relative statistics and the random-signal null).
 *
 * Every panel states its source and as-of. Anything not measured shows an em
 * dash with its reason. All charts come from the shared viz kit.
 */
import { useState, type ReactNode } from "react";
import {
  Heatmap,
  Histogram,
  TimeSeriesChart,
  type TsSeries,
  type TsValueFormat,
} from "@/viz";
import { Empty, StatCard, Tabs, DataGrid, type DataGridColumn } from "@/design-system";
import {
  EM_DASH,
  fmtAmount,
  fmtPct,
  fmtRatio,
  kpiCards,
  ledgerCell,
  ledgerColumns,
  monthMatrix,
  nullSummary,
  toChartPoints,
  type BacktestReport,
  type LedgerRow,
} from "./report-model";
import { downloadLedgerCsv, downloadReportJson } from "./report-export";

const PCT_FORMAT: TsValueFormat = { multiplier: 100, suffix: "%", decimals: 1 };
const HEAT_PCT = { multiplier: 100, suffix: "%", decimals: 1 };

type TabId =
  "equity" | "metrics" | "trades" | "monthly" | "drawdowns" | "rolling" | "robustness";

const TABS: { id: TabId; label: string }[] = [
  { id: "equity", label: "Equity" },
  { id: "metrics", label: "Metrics" },
  { id: "trades", label: "Trades" },
  { id: "monthly", label: "Monthly" },
  { id: "drawdowns", label: "Drawdowns" },
  { id: "rolling", label: "Rolling" },
  { id: "robustness", label: "Benchmark and null" },
];

export interface BacktestResultsProps {
  report: BacktestReport;
  /** File-name stem for exports, e.g. "strategy-rsi". */
  stem: string;
}

function provenanceLine(report: BacktestReport): string {
  const parts = [
    report.source ? `source ${report.source}` : null,
    report.as_of ? `as of ${report.as_of}` : null,
    report.symbol && report.interval ? `${report.symbol} ${report.interval}` : null,
    report.bars !== null ? `${report.bars} bars` : null,
    report.costs,
  ].filter((p): p is string => Boolean(p));
  return parts.join(" · ");
}

export function BacktestResults({ report, stem }: BacktestResultsProps) {
  const [tab, setTab] = useState<TabId>("equity");

  if (report.status !== "ok" || report.metrics === null) {
    return (
      <div
        data-testid="backtest-results"
        className="backtest-results backtest-results--empty"
      >
        <Empty
          title="No backtest results"
          body={report.reason ?? "The backtest did not produce results for this input."}
          icon="∅"
        />
      </div>
    );
  }

  const equityPoints = toChartPoints(report.equity);
  const drawdownPoints = toChartPoints(report.drawdown);
  const benchmarkPoints = toChartPoints(report.benchmark.rebased);

  const equitySeries: TsSeries[] = [
    {
      id: "equity",
      label: "Equity",
      points: equityPoints,
      color: "var(--accent-primary)",
      kind: "line",
    },
  ];
  if (benchmarkPoints.length > 0) {
    equitySeries.push({
      id: "benchmark",
      label: `${report.benchmark.symbol ?? "Benchmark"} (rebased)`,
      points: benchmarkPoints,
      color: "var(--text-secondary)",
      kind: "line",
      dashed: true,
    });
  }
  const drawdownSeries: TsSeries[] = [
    {
      id: "drawdown",
      label: "Drawdown",
      points: drawdownPoints,
      color: "var(--negative)",
      kind: "area",
    },
  ];

  let panel: ReactNode;
  switch (tab) {
    case "equity":
      panel = (
        <TimeSeriesChart
          testId="backtest-equity-chart"
          title="Equity and drawdown"
          series={equitySeries}
          lowerPane={{
            series: drawdownSeries,
            title: "Drawdown",
            valueFormat: PCT_FORMAT,
            height: 120,
          }}
          valueFormat={{ decimals: 0 }}
          height={300}
          source={report.source}
          asOf={report.as_of}
          exportName={`${stem}-equity`}
          emptyText="No equity points: the run had no bars in range."
          note={report.methodology ?? undefined}
        />
      );
      break;
    case "metrics":
      panel = <MetricsGrid report={report} />;
      break;
    case "trades":
      panel = <TradesPanel report={report} stem={stem} />;
      break;
    case "monthly": {
      const matrix = monthMatrix(report.monthly);
      panel = (
        <Heatmap
          testId="backtest-monthly-heatmap"
          title="Monthly returns"
          rows={matrix.rows}
          cols={matrix.cols}
          values={matrix.values}
          scale="diverging"
          valueFormat={HEAT_PCT}
          emphasizeCols={["Year"]}
          colorLegend
          height={Math.max(160, 28 * (matrix.rows.length + 2))}
          source={report.source ?? undefined}
          asOf={report.as_of ?? undefined}
          exportName={`${stem}-monthly`}
          emptyText={report.monthly.reason ?? "No complete month in the run."}
          note={
            report.monthly.period_total !== null
              ? `Blank cells are months without bars. Period total ${fmtPct(report.monthly.period_total)}.`
              : "Blank cells are months without bars."
          }
        />
      );
      break;
    }
    case "drawdowns":
      panel = <EpisodesPanel report={report} />;
      break;
    case "rolling": {
      const points = report.rolling.points;
      const sharpe = points
        .map((p) => ({ t: parseTsOrNull(p.t), v: p.sharpe }))
        .filter((p) => p.t !== null) as { t: number; v: number | null }[];
      const vol = points
        .map((p) => ({ t: parseTsOrNull(p.t), v: p.volatility }))
        .filter((p) => p.t !== null) as { t: number; v: number | null }[];
      const hasAny = sharpe.some((p) => p.v !== null);
      panel = hasAny ? (
        <TimeSeriesChart
          testId="backtest-rolling-chart"
          title={`Rolling ${report.rolling.window ?? ""}-bar Sharpe and volatility`}
          series={[
            {
              id: "sharpe",
              label: "Rolling Sharpe",
              points: sharpe,
              color: "var(--accent-primary)",
              kind: "line",
            },
            {
              id: "vol",
              label: "Rolling volatility",
              points: vol,
              color: "var(--warning)",
              kind: "line",
              axis: "right",
            },
          ]}
          rightValueFormat={PCT_FORMAT}
          height={280}
          source={report.source}
          asOf={report.as_of}
          exportName={`${stem}-rolling`}
          note="The first window has no value: a gap, not zero."
        />
      ) : (
        <Empty
          title="Rolling metrics need more bars"
          body={report.rolling.reason ?? "No full window yet."}
          icon="∅"
        />
      );
      break;
    }
    case "robustness":
      panel = <RobustnessPanel report={report} stem={stem} />;
      break;
    default:
      panel = null;
  }

  return (
    <div data-testid="backtest-results" className="backtest-results">
      <header className="backtest-results__head">
        <span className="backtest-results__provenance" data-testid="backtest-provenance">
          {provenanceLine(report)}
        </span>
        <span className="backtest-results__exports">
          <button
            type="button"
            className="btn btn--ghost"
            data-testid="backtest-export-json"
            onClick={() => downloadReportJson(report, stem)}
          >
            Export JSON
          </button>
        </span>
      </header>
      <Tabs
        variant="segmented"
        ariaLabel="Backtest result views"
        items={TABS.map((t) => ({ id: t.id, label: t.label }))}
        active={tab}
        onChange={(id) => setTab(id as TabId)}
      />
      <div className="backtest-results__panel" role="tabpanel">
        {panel}
      </div>
    </div>
  );
}

function parseTsOrNull(raw: string): number | null {
  const t = Date.parse(raw.replace(" ", "T"));
  return Number.isFinite(t) ? t : null;
}

function MetricsGrid({ report }: { report: BacktestReport }) {
  const cards = kpiCards(report.metrics);
  const groups = ["Return", "Risk", "Ratio", "Trades"] as const;
  const m = report.metrics;
  return (
    <div data-testid="backtest-kpi-grid" className="backtest-kpi">
      {groups.map((group) => (
        <section key={group} className="backtest-kpi__group" aria-label={group}>
          <h4 className="backtest-kpi__title">{group}</h4>
          <div className="backtest-kpi__grid">
            {cards
              .filter((c) => c.group === group)
              .map((c) => (
                <StatCard
                  key={c.key}
                  label={c.label}
                  value={<span className="tabular-nums">{c.value}</span>}
                  caption={c.caption}
                  tone={c.tone}
                />
              ))}
          </div>
        </section>
      ))}
      {m?.sample_note ? <p className="backtest-kpi__note">{m.sample_note}</p> : null}
      <p className="backtest-kpi__note">
        Trade statistics: {m?.trade_basis ?? "closed trades"}.{" "}
        {report.costs ? `Costs: ${report.costs}.` : ""}
      </p>
    </div>
  );
}

function TradesPanel({ report, stem }: { report: BacktestReport; stem: string }) {
  const columns = ledgerColumns(report.trades);
  const gridColumns: DataGridColumn<LedgerRow>[] = columns.map((c) => ({
    key: c.key,
    header: c.header,
    numeric: c.numeric,
    align: c.numeric ? "right" : "left",
    render: (row: LedgerRow) => {
      const v = ledgerCell(row, c.key);
      if (v === null) return EM_DASH;
      if (typeof v === "number")
        return (
          <span className="tabular-nums">
            {fmtAmount(v, c.key.includes("price") ? 4 : 2)}
          </span>
        );
      return v;
    },
  }));
  const exportable = report.trades.length > 0;
  return (
    <div data-testid="backtest-trades" className="backtest-trades">
      <div className="backtest-trades__bar">
        <span className="u-text-secondary">
          {report.tradesTruncated
            ? `Showing the first ${report.trades.length} of ${report.tradesTotal} trades; export writes the same rows.`
            : `${report.trades.length} trade${report.trades.length === 1 ? "" : "s"}`}
        </span>
        <span className="backtest-trades__actions">
          <button
            type="button"
            className="btn btn--ghost"
            data-testid="backtest-export-csv"
            disabled={!exportable}
            onClick={() => downloadLedgerCsv(report, stem)}
          >
            Export CSV
          </button>
        </span>
      </div>
      {exportable ? (
        <DataGrid<LedgerRow>
          ariaLabel="Trade ledger"
          columns={gridColumns}
          rows={report.trades}
          rowKey={(_r, i) => i}
          density="compact"
        />
      ) : (
        <Empty
          title="Zero trades in this range"
          body="The rules did not fire within the bars loaded. This is a result, not a missing value."
          icon="∅"
        />
      )}
    </div>
  );
}

function EpisodesPanel({ report }: { report: BacktestReport }) {
  if (report.episodes.length === 0) {
    return (
      <Empty
        title="No drawdown episodes"
        body="Equity never fell below a previous high."
        icon="∅"
      />
    );
  }
  const rows = report.episodes.map((e, i) => ({ ...e, rank: i + 1 }));
  const columns: DataGridColumn<(typeof rows)[number]>[] = [
    { key: "rank", header: "#", numeric: true, align: "right", render: (r) => r.rank },
    { key: "peak", header: "Peak", render: (r) => r.peak },
    { key: "trough", header: "Trough", render: (r) => r.trough },
    { key: "recovery", header: "Recovery", render: (r) => r.recovery ?? "not recovered" },
    {
      key: "depth",
      header: "Depth",
      numeric: true,
      align: "right",
      render: (r) => <span className="tabular-nums">{fmtPct(r.depth)}</span>,
    },
    {
      key: "bars_to_trough",
      header: "Bars to trough",
      numeric: true,
      align: "right",
      render: (r) => r.bars_to_trough ?? EM_DASH,
    },
    {
      key: "bars_total",
      header: "Bars in episode",
      numeric: true,
      align: "right",
      render: (r) => r.bars_total ?? EM_DASH,
    },
  ];
  return (
    <div data-testid="backtest-episodes">
      <p className="u-text-secondary">
        Deepest {rows.length} drawdown episodes from the equity curve, exact, no smoothing.
      </p>
      <DataGrid<(typeof rows)[number]>
        ariaLabel="Drawdown episodes"
        columns={columns}
        rows={rows}
        rowKey={(r) => r.rank}
        density="compact"
      />
    </div>
  );
}

function RobustnessPanel({ report, stem }: { report: BacktestReport; stem: string }) {
  const b = report.benchmark;
  const benchCards: { key: string; label: string; value: string; caption: string }[] = [
    { key: "alpha", label: "Alpha (ann.)", value: fmtPct(b.alpha), caption: "" },
    { key: "beta", label: "Beta", value: fmtRatio(b.beta), caption: "" },
    {
      key: "ir",
      label: "Information ratio",
      value: fmtRatio(b.information_ratio),
      caption: "",
    },
    { key: "te", label: "Tracking error", value: fmtPct(b.tracking_error), caption: "" },
    { key: "r2", label: "R-squared", value: fmtRatio(b.r_squared), caption: "" },
    { key: "corr", label: "Correlation", value: fmtRatio(b.correlation), caption: "" },
  ];
  const windowText =
    b.status === "ok" && b.window_start && b.window_end
      ? `${b.aligned_bars} aligned bars, ${b.window_start.slice(0, 10)} to ${b.window_end.slice(0, 10)}`
      : null;
  const n = report.nullBaseline;
  const histValues = n.random_sharpes;
  return (
    <div data-testid="backtest-robustness" className="backtest-robustness">
      <section aria-label="Benchmark-relative statistics">
        <h4 className="backtest-kpi__title">Against {b.symbol ?? "the benchmark"}</h4>
        {windowText !== null ? (
          <p className="u-text-secondary" data-testid="backtest-benchmark-window">
            {windowText}
          </p>
        ) : null}
        {b.status === "ok" ? (
          <div className="backtest-kpi__grid">
            {benchCards.map((c) => (
              <StatCard
                key={c.key}
                label={c.label}
                value={<span className="tabular-nums">{c.value}</span>}
                caption={c.caption}
              />
            ))}
          </div>
        ) : (
          <p className="u-text-secondary">
            Shown as a gap: {b.reason ?? "no benchmark series"}.
          </p>
        )}
      </section>
      <section aria-label="Random-signal null baseline">
        <h4 className="backtest-kpi__title">Random-timing null</h4>
        {n.status === "ok" && histValues.length > 0 ? (
          <>
            <p className="u-text-secondary" data-testid="backtest-null-summary">
              {nullSummary(n)}
            </p>
            <p className="u-text-mute">
              {`${n.runs ?? n.samples} seeded runs (seed ${n.seed ?? EM_DASH}): trade count, holding periods and exposure kept, only the timing randomised.`}
            </p>
            <Histogram
              testId="backtest-null-histogram"
              title="Random-timing Sharpe"
              values={histValues}
              bins="auto"
              refLines={
                n.strategy_sharpe !== null
                  ? [
                      {
                        value: n.strategy_sharpe,
                        label: "strategy",
                        color: "var(--accent-primary)",
                      },
                    ]
                  : []
              }
              height={220}
              source={report.source ?? undefined}
              asOf={report.as_of ?? undefined}
              exportName={`${stem}-null`}
              emptyText={n.reason ?? "No random runs."}
            />
          </>
        ) : (
          <Empty
            title="No null baseline"
            body={n.reason ?? "The random-timing baseline could not run."}
            icon="∅"
          />
        )}
      </section>
    </div>
  );
}
