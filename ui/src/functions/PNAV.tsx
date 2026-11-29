/**
 * PNAV - Portfolio NAV & Returns.
 *
 * Six tabs over one payload from the backend: Overview (NAV / TWR / rebased with
 * benchmark and cost basis), Drawdowns (underwater pane and worst periods),
 * Returns (monthly heatmap and period comparison), Risk (rolling metrics, return
 * distribution with VaR / CVaR and ratio table), Correlation, and Monte Carlo
 * (a labelled simulation). Gaps are shown as gaps, and every panel names its
 * source and as-of date.
 */
import { useMemo, type ChangeEvent } from "react";
import {
  DataGrid,
  Pane,
  PaneBody,
  PaneEmpty,
  PaneError,
  PaneFooter,
  PaneHeader,
  PaneLoading,
  StatCard,
  Tabs,
} from "@/design-system";
import type { DataGridColumn } from "@/design-system";
import {
  Heatmap,
  Histogram,
  monthlyReturnsMatrix,
  Segmented,
  TimeSeriesChart,
  YEAR_COLUMN,
} from "@/viz";
import { formatMissing, formatNumberFixed, formatPercent } from "@/lib/format";
import { useFunction } from "@/lib/useFunction";
import { LoadStatePill, FunctionControlGroup } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  fanSeries,
  hasSeries,
  overviewSeries,
  PERIOD_PRESETS,
  riskRefLines,
  rollingSeries,
  ROLLING_METRICS,
  underwaterSeries,
  VIEW_MODES,
  windowPoints,
  twrTimedValues,
  ZERO_LINE,
  type PeriodPreset,
  type PnavPeriod,
  type PnavDrawdown,
  type PnavReport,
  type RollingMetric,
  type ViewMode,
} from "./pnav-model";

const BENCHMARKS = ["SPY", "QQQ", "IWM", "VTI", "EFA", "AGG"] as const;
type Benchmark = (typeof BENCHMARKS)[number];
const TAB_IDS = [
  "overview",
  "drawdowns",
  "returns",
  "risk",
  "correlation",
  "montecarlo",
] as const;
type TabId = (typeof TAB_IDS)[number];
const TABS: { id: TabId; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "drawdowns", label: "Drawdowns" },
  { id: "returns", label: "Returns" },
  { id: "risk", label: "Risk" },
  { id: "correlation", label: "Correlation" },
  { id: "montecarlo", label: "Monte Carlo" },
];
const BENCH_TOGGLE = ["on", "off"] as const;
type BenchToggle = (typeof BENCH_TOGGLE)[number];

const SOURCE_LINE = "Local tax-lot ledger · yfinance daily closes";
const PCT_SIGNED = { fromFraction: true, signed: true, digits: 2 } as const;
const PCT = { fromFraction: true, digits: 2 } as const;

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function pct(v: number | null | undefined, signed = false): string {
  return formatPercent(v ?? null, signed ? PCT_SIGNED : PCT);
}

function ratio(v: number | null | undefined): string {
  return v === null || v === undefined || !Number.isFinite(v)
    ? formatMissing
    : formatNumberFixed(v, 2);
}

function gapNote(report: PnavReport): string | null {
  const gaps = report.gaps;
  if (!gaps || gaps.gap_days === 0) return null;
  const first = gaps.dates[0];
  return `${gaps.gap_days} gap day(s)${first ? `, first ${first}` : ""}. NAV and returns are null there, not zero.`;
}

const PERIOD_COLUMNS: DataGridColumn<PnavPeriod>[] = [
  { key: "label", header: "Period" },
  {
    key: "window",
    header: "Window",
    sortable: false,
    render: (r) => `${r.start ?? formatMissing} → ${r.end ?? formatMissing}`,
  },
  {
    key: "portfolio",
    header: "Portfolio",
    align: "right",
    numeric: true,
    render: (r) => (r.portfolio === null && r.note ? r.note : pct(r.portfolio, true)),
  },
  {
    key: "benchmark",
    header: "Benchmark",
    align: "right",
    numeric: true,
    render: (r) => pct(r.benchmark, true),
  },
  {
    key: "excess",
    header: "Excess",
    align: "right",
    numeric: true,
    render: (r) => pct(r.excess, true),
  },
];

const DD_COLUMNS: DataGridColumn<PnavDrawdown>[] = [
  { key: "peak", header: "Peak" },
  { key: "trough", header: "Trough" },
  { key: "recovery", header: "Recovery", render: (r) => r.recovery ?? "open" },
  {
    key: "depth",
    header: "Depth",
    align: "right",
    numeric: true,
    render: (r) => pct(r.depth, true),
  },
  { key: "days_to_trough", header: "Days to trough", align: "right", numeric: true },
  {
    key: "days_to_recover",
    header: "Days to recover",
    align: "right",
    numeric: true,
    render: (r) => (r.days_to_recover === null ? formatMissing : String(r.days_to_recover)),
  },
  { key: "length_days", header: "Length (days)", align: "right", numeric: true },
];

interface MetricRow {
  metric: string;
  value: string;
  note: string;
}

function metricRows(report: PnavReport): MetricRow[] {
  const d = report.distribution;
  const r = report.ratios ?? {};
  const rel = report.relative ?? {};
  const n = (k: string) => num(r[k]);
  const rows: MetricRow[] = [
    {
      metric: "CAGR",
      value: pct(n("cagr"), true),
      note: "Needs at least 1 year of history",
    },
    {
      metric: "Volatility (annual)",
      value: pct(num(report.stats?.vol_annual)),
      note: "252-day annualised",
    },
    { metric: "Sharpe", value: ratio(n("sharpe")), note: "Risk-free rate 0" },
    { metric: "Sortino", value: ratio(n("sortino")), note: "Downside deviation" },
    { metric: "Calmar", value: ratio(n("calmar")), note: "CAGR / max drawdown" },
    { metric: "Max drawdown", value: pct(n("max_drawdown"), true), note: "Peak to trough" },
    {
      metric: "Win rate",
      value: pct(n("win_rate")),
      note: `${num(r.win_days) ?? 0} win / ${num(r.loss_days) ?? 0} loss days`,
    },
    {
      metric: "Average win / loss",
      value: `${pct(n("avg_win"), true)} / ${pct(n("avg_loss"), true)}`,
      note: "Daily returns",
    },
    {
      metric: "Best day",
      value: pct(n("best_day"), true),
      note: num(r.best_day) === null ? "" : String(r.best_day_date ?? ""),
    },
    {
      metric: "Worst day",
      value: pct(n("worst_day"), true),
      note: num(r.worst_day) === null ? "" : String(r.worst_day_date ?? ""),
    },
    {
      metric: "Profit factor",
      value: ratio(n("profit_factor")),
      note: "Gross gains / gross losses",
    },
    { metric: "Skew", value: ratio(d?.skew ?? null), note: "Daily return distribution" },
    {
      metric: "Excess kurtosis",
      value: ratio(d?.excess_kurtosis ?? null),
      note: "0 for a normal distribution",
    },
    {
      metric: "VaR 95% (historical)",
      value: pct(d?.var95_historical ?? null),
      note: "Daily loss exceeded 5% of days",
    },
    {
      metric: "CVaR 95% (historical)",
      value: pct(d?.cvar95_historical ?? null),
      note: "Average loss beyond VaR",
    },
    {
      metric: "VaR 95% (parametric)",
      value: pct(d?.var95_parametric ?? null),
      note: "Normal approximation",
    },
  ];
  if (!rel.insufficient) {
    rows.push(
      {
        metric: "Alpha (annual, vs benchmark)",
        value: pct(num(rel.alpha_annual), true),
        note: `${num(rel.n_aligned) ?? 0} aligned days`,
      },
      {
        metric: "Beta",
        value: ratio(num(rel.beta)),
        note: "Covariance over benchmark variance",
      },
      {
        metric: "R²",
        value: ratio(num(rel.r_squared)),
        note: "Share of variance explained",
      },
      {
        metric: "Tracking error",
        value: pct(num(rel.tracking_error)),
        note: "Annualised active return volatility",
      },
      {
        metric: "Information ratio",
        value: ratio(num(rel.information_ratio)),
        note: "Active return / tracking error",
      },
      { metric: "Up capture", value: pct(num(rel.up_capture)), note: "Benchmark up days" },
      {
        metric: "Down capture",
        value: pct(num(rel.down_capture)),
        note: "Benchmark down days",
      },
    );
  }
  return rows;
}

const METRIC_COLUMNS: DataGridColumn<MetricRow>[] = [
  { key: "metric", header: "Metric" },
  { key: "value", header: "Value", align: "right", numeric: true },
  { key: "note", header: "Basis", sortable: false },
];

export function PNAVPane({ code }: FunctionPaneProps) {
  const [benchmark, setBenchmark] = usePersistentOption<Benchmark>(
    "pnav.benchmark",
    BENCHMARKS,
    "SPY",
  );
  const [tab, setTab] = usePersistentOption<TabId>("pnav.tab", TAB_IDS, "overview");
  const [period, setPeriod] = usePersistentOption<PeriodPreset>(
    "pnav.period",
    PERIOD_PRESETS,
    "MAX",
  );
  const [view, setView] = usePersistentOption<ViewMode>("pnav.view", VIEW_MODES, "twr");
  const [benchToggle, setBenchToggle] = usePersistentOption<BenchToggle>(
    "pnav.bench",
    BENCH_TOGGLE,
    "on",
  );
  const [metric, setMetric] = usePersistentOption<RollingMetric>(
    "pnav.metric",
    ROLLING_METRICS,
    "vol",
  );

  const { state, data, error, refetch } = useFunction<PnavReport>({
    code: "PNAV",
    params: { benchmark },
  });
  const report = data?.data as PnavReport | undefined;
  const sourceLine = report
    ? `${SOURCE_LINE} · as of ${report.as_of} · benchmark ${report.benchmark}`
    : SOURCE_LINE;

  const onBenchmark = (e: ChangeEvent<HTMLSelectElement>) =>
    setBenchmark(e.target.value as Benchmark);

  const body = useMemo(() => {
    if (state === "idle" || state === "loading") return <PaneLoading rows={8} />;
    if (state === "error") {
      return (
        <PaneError message={error?.message ?? "PNAV request failed."} onRetry={refetch} />
      );
    }
    if (!report) {
      return (
        <PaneEmpty
          title="No NAV data"
          body="PNAV returned no payload. Refresh to try again."
        />
      );
    }
    if (!hasSeries(report)) {
      const title =
        report.status === "empty_ledger"
          ? "No ledger yet"
          : report.status === "provider_unavailable"
            ? "Prices unavailable"
            : "Not enough priced history";
      return (
        <PaneEmpty title={title} body={report.reason ?? "PNAV needs a priced ledger."} />
      );
    }
    const points = report.series?.points ?? [];
    const win = windowPoints(points, period);
    const k = report.kpis;
    const gaps = gapNote(report);
    const bench = report.benchmark;
    const benchPeriod = report.periods?.find((p) => p.label === "Since first trade");

    const ribbon = (
      <div
        className="u-grid-gap-8"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(128px, 1fr))",
          gap: 8,
        }}
      >
        <StatCard
          label="NAV"
          value={k?.nav_last == null ? formatMissing : formatNumberFixed(k.nav_last, 0)}
          caption={`Cost ${k?.cost_basis_last == null ? formatMissing : formatNumberFixed(k.cost_basis_last, 0)}`}
        />
        <StatCard
          label="TWR since first trade"
          value={pct(k?.twr_total ?? null, true)}
          tone={(k?.twr_total ?? 0) < 0 ? "negative" : "positive"}
        />
        <StatCard
          label={`${bench} since first trade`}
          value={pct(benchPeriod?.benchmark ?? null, true)}
          caption={`Excess ${pct(benchPeriod?.excess ?? null, true)}`}
        />
        <StatCard
          label="CAGR"
          value={pct(k?.cagr ?? null, true)}
          caption="Needs one year"
        />
        <StatCard
          label="Volatility"
          value={pct(k?.vol_annual ?? null)}
          caption="Annualised"
        />
        <StatCard label="Sharpe" value={ratio(k?.sharpe ?? null)} caption="Risk-free 0" />
        <StatCard
          label="Max drawdown"
          value={pct(k?.max_drawdown ?? null, true)}
          tone="negative"
          caption={`Now ${pct(k?.current_drawdown ?? null, true)}`}
        />
      </div>
    );

    let tabBody;
    if (tab === "overview") {
      tabBody = (
        <div className="u-grid-gap-8">
          {ribbon}
          <div
            className="u-row-gap-8"
            style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}
          >
            <Segmented
              ariaLabel="Period"
              value={period}
              onChange={setPeriod}
              options={PERIOD_PRESETS.map((p) => ({ id: p, label: p }))}
            />
            <Segmented
              ariaLabel="Series"
              value={view}
              onChange={setView}
              options={[
                { id: "nav", label: "NAV" },
                { id: "twr", label: "TWR" },
                { id: "rebased", label: "Rebased 100" },
              ]}
            />
            <Segmented
              ariaLabel="Benchmark overlay"
              value={benchToggle}
              onChange={setBenchToggle}
              options={[
                { id: "on", label: bench },
                { id: "off", label: "Hide" },
              ]}
            />
          </div>
          <TimeSeriesChart
            testId="pnav-overview-chart"
            hideValueModes
            hidePresets
            series={overviewSeries(win, {
              view,
              showBenchmark: benchToggle === "on" && view !== "nav",
              benchmarkLabel: bench,
            })}
            title={view === "nav" ? "Portfolio NAV and cost basis" : "Time-weighted return"}
            subtitle={report.series?.basis}
            height={340}
            source={sourceLine}
            asOf={report.as_of}
            exportName="pnav-overview"
            note={gaps ?? undefined}
          />
        </div>
      );
    } else if (tab === "drawdowns") {
      const periods = report.drawdowns?.periods ?? [];
      tabBody = (
        <div className="u-grid-gap-8">
          <TimeSeriesChart
            testId="pnav-drawdown-chart"
            series={overviewSeries(points, {
              view: "twr",
              showBenchmark: false,
              benchmarkLabel: bench,
            })}
            lowerPane={{
              title: "Underwater (drawdown from peak)",
              series: underwaterSeries(points),
              refLines: [ZERO_LINE],
              valueFormat: { suffix: "%", multiplier: 100, decimals: 1 },
              height: 150,
            }}
            title="Time-weighted return index"
            height={220}
            source={sourceLine}
            asOf={report.as_of}
            exportName="pnav-drawdown"
            note={gaps ?? undefined}
          />
          <DataGrid
            ariaLabel="Worst drawdown periods"
            columns={DD_COLUMNS}
            rows={periods}
            rowKey={(r) => r.peak + r.trough}
            empty={<span>No drawdown deeper than zero in the priced history.</span>}
          />
        </div>
      );
    } else if (tab === "returns") {
      const monthly = monthlyReturnsMatrix(twrTimedValues(points), "equity");
      tabBody = (
        <div className="u-grid-gap-8">
          <Heatmap
            testId="pnav-monthly-heatmap"
            rows={monthly.rows}
            cols={monthly.cols}
            values={monthly.values}
            emphasizeCols={[YEAR_COLUMN]}
            valueFormat={{ suffix: "%", multiplier: 100, decimals: 1 }}
            title="Monthly returns (time-weighted)"
            source={sourceLine}
            asOf={report.as_of}
            exportName="pnav-monthly-returns"
            emptyText="No complete month of priced history yet."
          />
          <DataGrid
            ariaLabel="Portfolio against benchmark over standard periods"
            columns={PERIOD_COLUMNS.map((c) =>
              c.key === "benchmark" ? { ...c, header: bench } : c,
            )}
            rows={report.periods ?? []}
            rowKey={(r) => r.label}
          />
        </div>
      );
    } else if (tab === "risk") {
      const rolling = report.rolling;
      const dist = report.distribution;
      tabBody = (
        <div className="u-grid-gap-8">
          <Segmented
            ariaLabel="Rolling metric"
            value={metric}
            onChange={setMetric}
            options={[
              { id: "vol", label: "Volatility" },
              { id: "sharpe", label: "Sharpe" },
              { id: "beta", label: "Beta" },
            ]}
          />
          {rolling && rolling.points.length > 0 ? (
            <TimeSeriesChart
              testId="pnav-rolling-chart"
              series={rollingSeries(rolling.points, metric, rolling.windows)}
              title={
                metric === "vol"
                  ? "Rolling volatility, annualised (%)"
                  : metric === "sharpe"
                    ? "Rolling Sharpe (risk-free 0)"
                    : `Rolling beta vs ${report.benchmark}`
              }
              subtitle={`Windows ${rolling.windows.join(" / ")} trading days`}
              height={240}
              source={sourceLine}
              asOf={report.as_of}
              exportName={`pnav-rolling-${metric}`}
            />
          ) : (
            <PaneEmpty
              title="Not enough history"
              body={`Rolling statistics need at least ${rolling?.windows[0] ?? 63} priced returns.`}
            />
          )}
          {dist && !dist.insufficient && dist.values && dist.values.length > 0 ? (
            <Histogram
              testId="pnav-return-histogram"
              values={dist.values}
              refLines={riskRefLines(dist.var95_historical, dist.cvar95_historical)}
              normalOverlay
              valueFormat={{ suffix: "%", multiplier: 100, decimals: 2 }}
              title="Daily return distribution"
              subtitle={`${dist.n} daily returns`}
              source={sourceLine}
              asOf={report.as_of}
              exportName="pnav-return-distribution"
            />
          ) : null}
          <DataGrid
            ariaLabel="Ratios, distribution and relative risk"
            columns={METRIC_COLUMNS}
            rows={metricRows(report)}
            rowKey={(r) => r.metric}
            density="compact"
          />
        </div>
      );
    } else if (tab === "correlation") {
      const c = report.correlation;
      if (!c || c.symbols.length < 2) {
        tabBody = (
          <PaneEmpty
            title="Not enough holdings"
            body="Correlation needs at least two priced holdings."
          />
        );
      } else {
        tabBody = (
          <div className="u-grid-gap-8">
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
                gap: 8,
              }}
            >
              <StatCard
                label="Weighted average"
                value={ratio(c.weighted_avg)}
                caption="Weights = current market value"
              />
              <StatCard
                label="Most correlated"
                value={c.most ? `${c.most.a} / ${c.most.b}` : formatMissing}
                caption={c.most ? ratio(c.most.r) : "No complete pair"}
              />
              <StatCard
                label="Least correlated"
                value={c.least ? `${c.least.a} / ${c.least.b}` : formatMissing}
                caption={c.least ? ratio(c.least.r) : "No complete pair"}
              />
            </div>
            <Heatmap
              testId="pnav-correlation-heatmap"
              rows={c.symbols}
              cols={c.symbols}
              values={c.matrix}
              scale="diverging"
              domain={{ min: -1, max: 1 }}
              cellLabels="auto"
              valueFormat={{ decimals: 2 }}
              title="Holdings correlation (daily returns)"
              subtitle={`${c.n_obs} return days; pairs need ${c.min_obs}+ overlapping days`}
              source={sourceLine}
              asOf={report.as_of}
              exportName="pnav-correlation"
            />
          </div>
        );
      }
    } else {
      const mc = report.monte_carlo;
      if (!mc || mc.insufficient || !mc.fan) {
        tabBody = (
          <PaneEmpty
            title="Simulation unavailable"
            body={mc?.reason ?? "Monte Carlo needs more daily returns."}
          />
        );
      } else {
        tabBody = (
          <div className="u-grid-gap-8">
            <p role="note" style={{ margin: 0, fontSize: 12, color: "var(--text-mute)" }}>
              Simulation of future outcomes, not history. {mc.paths} paths of {mc.horizon}{" "}
              trading days, resampled from the portfolio&apos;s own daily returns. Seed{" "}
              {mc.seed}. Method: {mc.method}
            </p>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
                gap: 8,
              }}
            >
              <StatCard
                label="Probability of loss"
                value={pct(mc.prob_loss ?? null)}
                caption="Ends below today's value"
              />
              <StatCard
                label="Terminal 5th pct"
                value={ratio(mc.terminal_p5 ?? null)}
                caption="Wealth multiple"
              />
              <StatCard
                label="Terminal median"
                value={ratio(mc.terminal_p50 ?? null)}
                caption="Wealth multiple"
              />
              <StatCard
                label="Terminal 95th pct"
                value={ratio(mc.terminal_p95 ?? null)}
                caption="Wealth multiple"
              />
              <StatCard
                label="Median path max drawdown"
                value={pct(mc.median_max_drawdown ?? null, true)}
                tone="negative"
              />
            </div>
            <TimeSeriesChart
              testId="pnav-montecarlo-chart"
              series={fanSeries(mc.fan, report.as_of)}
              title="Simulated wealth fan (start = 1.00)"
              subtitle="5th, median and 95th percentile across simulated paths"
              height={300}
              source="Bootstrap simulation of PNAV daily returns"
              asOf={report.as_of}
              exportName="pnav-monte-carlo"
            />
          </div>
        );
      }
    }

    return (
      <div className="u-grid-gap-12">
        <Tabs
          items={TABS}
          active={tab}
          onChange={(id) => setTab(id as TabId)}
          ariaLabel="PNAV sections"
        />
        <div role="tabpanel">{tabBody}</div>
        {report.warnings && report.warnings.length > 0 ? (
          <ul
            role="status"
            style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: "var(--text-mute)" }}
          >
            {report.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  }, [
    state,
    error,
    refetch,
    report,
    period,
    setPeriod,
    view,
    setView,
    benchToggle,
    setBenchToggle,
    metric,
    setMetric,
    tab,
    setTab,
    sourceLine,
  ]);

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Portfolio NAV & returns"
          subtitle={
            report
              ? `${report.ledger?.trades ?? 0} ledger trades · ${report.ledger?.symbols.length ?? 0} symbols`
              : "Local ledger"
          }
          trailing={
            <FunctionControlGroup>
              <LoadStatePill state={state} status={report?.status} />
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 12,
                }}
              >
                <span>Benchmark</span>
                <select
                  aria-label="Benchmark ticker"
                  value={benchmark}
                  onChange={onBenchmark}
                  style={{ fontVariantNumeric: "tabular-nums" }}
                >
                  {BENCHMARKS.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="btn btn--ghost u-btn-24 u-pad-x-8"
                onClick={refetch}
              >
                Refresh
              </button>
            </FunctionControlGroup>
          }
        />
        <PaneBody>{body}</PaneBody>
        <PaneFooter>
          <span style={{ fontSize: 12, color: "var(--text-mute)" }}>
            {sourceLine}. Price-only returns: dividends and fees are not in the ledger.
            Risk-free rate 0.
          </span>
        </PaneFooter>
      </Pane>
    </div>
  );
}
