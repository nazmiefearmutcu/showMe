/**
 * PORT_OPT — Portfolio Optimizer (specialized portfolio pane, wave-2 lane L8).
 *
 * Keeps the efficient-frontier visual and adds the real missing screen: a
 * per-symbol weight matrix across max-Sharpe / min-volatility / risk-parity,
 * per-mode return / vol / Sharpe summary tiles, and the optimum points marked
 * on the frontier itself. Universe + LIVE/MODEL controls map to the exact
 * backend params (`symbols`, `live`, `days`, `mode`) verified in
 * wave2-targets §3.
 */
import { useMemo, useState } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
} from "@/design-system";
import { BarChart, type BarSeries, TimeSeriesChart, type TsSeries } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "../function-controls";
import { GoalHandoffBanner } from "./GoalHandoffBanner";
import { usePersistentNumber, usePersistentOption, usePersistentString } from "../function-control-state";
import type { FunctionPaneProps } from "../registry-types";
import {
  asRecord,
  asRows,
  DataQualityBadge,
  emptyCopy,
  fmtMoney,
  fmtNum,
  fmtPct,
  MetricStrip,
  num,
  PaneGate,
  PortfolioEmpty,
  SectionHead,
  str,
  toneClass,
  WarningStrip,
  type Row,
} from "./shared";

interface PortOptPayload {
  status?: string;
  reason?: string;
  symbols?: string[];
  samples?: number;
  efficient_frontier?: Row[];
  max_sharpe?: Row;
  min_volatility?: Row;
  risk_parity?: Row;
  rows?: Row[];
  summary?: Row;
  covariance_model?: string;
  methodology?: string;
  [key: string]: unknown;
}

type OptimizerModeKey =
  | "max_sharpe"
  | "min_volatility"
  | "risk_parity"
  | "hrp"
  | "inverse_vol"
  | "max_diversification"
  | "equal_weight"
  | "min_tracking_error"
  | "cvar";

const MODE_DEFS: Array<{ key: OptimizerModeKey; label: string }> = [
  { key: "max_sharpe", label: "Max Sharpe" },
  { key: "min_volatility", label: "Min Vol" },
  { key: "risk_parity", label: "Risk Parity" },
  { key: "hrp", label: "HRP" },
  { key: "inverse_vol", label: "Inv Vol" },
  { key: "max_diversification", label: "Max Div" },
  { key: "equal_weight", label: "Equal" },
  { key: "min_tracking_error", label: "Min TE" },
  { key: "cvar", label: "Min CVaR" },
];

/** Sections the METHODS request computes; the allocation picks one of them. */
const METHODS_SECTIONS: OptimizerModeKey[] = [
  "hrp",
  "inverse_vol",
  "max_diversification",
  "equal_weight",
  "min_tracking_error",
  "cvar",
];
const ALLOCATION_SECTION_OPTIONS = METHODS_SECTIONS.map((key) => ({
  value: key,
  label: MODE_DEFS.find((def) => def.key === key)?.label ?? key,
}));

/** Covariance estimators the METHODS run applies (backend `risk_model`). */
type CovModelKey = "sample_cov" | "ledoit_wolf" | "exp_cov";
const COV_MODEL_OPTIONS: Array<{ value: CovModelKey; label: string }> = [
  { value: "sample_cov", label: "Sample" },
  { value: "ledoit_wolf", label: "Ledoit-Wolf" },
  { value: "exp_cov", label: "Exp-weighted" },
];
const COV_MODEL_NOTE: Record<string, string> = {
  sample_cov: "sample covariance",
  ledoit_wolf: "Ledoit-Wolf shrinkage",
  exp_cov: "exponentially weighted covariance (63-day half-life)",
  decay_weighted_sample: "decay-weighted sample covariance",
};
const DEFAULT_BENCHMARK = "SPY";
/** Exponential scenario decay for the METHODS run; the value is the half-life in trading days. */
type DecayKey = "off" | "63" | "126" | "252";
const DECAY_OPTIONS: Array<{ value: DecayKey; label: string }> = [
  { value: "off", label: "Equal" },
  { value: "63", label: "63d" },
  { value: "126", label: "126d" },
  { value: "252", label: "252d" },
];
const WEIGHT_FORMAT = { multiplier: 100, suffix: "%", decimals: 1 } as const;

interface BacktestStat {
  id: string;
  label: string;
  total_return: number | null;
  cagr: number | null;
  volatility: number | null;
  sharpe: number | null;
  max_drawdown: number | null;
  initial_turnover: number | null;
}

interface WeightCell {
  symbol: string;
  weights: Array<number | null>;
  /** Fractional risk contribution per mode (sums to 1 across symbols), null when not reported. */
  risk: Array<number | null>;
}

interface SampleSize {
  samples?: number;
  recommended_minimum?: number;
  sufficient?: boolean;
  effective_scenarios?: number | null;
  decay_half_life?: number;
}

export function PortfolioOptimizerPane({ code }: FunctionPaneProps) {
  const [symbolsInput, setSymbolsInput] = useState("SPY,QQQ,IWM,TLT,GLD,EFA,EEM");
  const [mode, setMode] = useState<"all" | "frontier" | "methods">("all");
  const [live, setLive] = useState(true);
  // Backend param `risk_free` is a FRACTION (port_opt.py:38 default 0.04);
  // the control is percent-persisted and converted on the wire.
  const [riskFreePct, setRiskFreePct] = usePersistentNumber(
    "showme.port_opt.risk_free",
    4,
  );
  // METHODS only: whole-share allocation budget and the weight set it buys.
  const [capital, setCapital] = usePersistentNumber("showme.port_opt.capital", 10000);
  const [allocSection, setAllocSection] = usePersistentOption<OptimizerModeKey>(
    "showme.port_opt.alloc_section",
    METHODS_SECTIONS,
    "hrp",
  );
  // METHODS only: covariance estimator for the covariance-driven methods.
  const [covModel, setCovModel] = usePersistentOption<CovModelKey>(
    "showme.port_opt.cov_model",
    ["sample_cov", "ledoit_wolf", "exp_cov"],
    "ledoit_wolf",
  );
  // METHODS only: benchmark whose daily closes define the min-tracking-error objective.
  const [benchmarkInput, setBenchmarkInput] = usePersistentString(
    "showme.port_opt.benchmark",
    DEFAULT_BENCHMARK,
  );
  // METHODS only: tail probability of the min-CVaR objective, in percent (5 = the worst 5% of days).
  const [cvarPct, setCvarPct] = usePersistentNumber("showme.port_opt.cvar_pct", 5);

  // Exponential decay of the scenario weights (half-life in trading days), for every optimiser.
  const [decay, setDecay] = usePersistentOption<DecayKey>(
    "showme.port_opt.decay",
    ["off", "63", "126", "252"],
    "off",
  );

  const symbols = useMemo(
    () =>
      symbolsInput
        .split(/[,\s]+/)
        .map((entry) => entry.trim().toUpperCase())
        .filter(Boolean),
    [symbolsInput],
  );
  const params = useMemo(() => {
    const base = {
      symbols,
      mode,
      live,
      days: 756,
      risk_free: riskFreePct / 100,
    };
    if (mode !== "methods") {
      return decay === "off" ? base : { ...base, decay_half_life: Number(decay) };
    }
    // The chosen estimator feeds the covariance methods; backtest and allocation
    // are computed for this run only.
    return {
      ...base,
      risk_model: covModel,
      benchmark: benchmarkInput.trim().toUpperCase() || DEFAULT_BENCHMARK,
      decay_half_life: decay === "off" ? 0 : Number(decay),
      cvar_alpha: Math.min(25, Math.max(1, cvarPct)) / 100,
      backtest: true,
      allocation: { capital: Math.max(1, capital), section: allocSection },
    };
  }, [symbols, mode, live, riskFreePct, capital, allocSection, covModel, benchmarkInput, decay, cvarPct]);
  const { state, data, error, refetch } = useFunction<PortOptPayload>({ code, params });
  const payload = data?.data;

  const frontier = useMemo(
    () =>
      asRows(payload?.efficient_frontier)
        .map((point) => ({
          vol: typeof point.vol === "number" ? point.vol : null,
          ret: typeof point.return === "number" ? point.return : null,
          sharpe: typeof point.sharpe === "number" ? point.sharpe : null,
        }))
        .filter((point): point is { vol: number; ret: number; sharpe: number | null } => point.vol != null && point.ret != null),
    [payload],
  );

  const modeResults = useMemo(
    () =>
      MODE_DEFS.map((def) => ({
        ...def,
        result: asRecord(payload?.[def.key]),
      })),
    [payload],
  );
  const availableModeResults = useMemo(
    () => modeResults.filter((entry) => entry.result != null),
    [modeResults],
  );
  const availableKeys = useMemo(
    () => new Set<OptimizerModeKey>(availableModeResults.map((entry) => entry.key)),
    [availableModeResults],
  );

  const weightCells = useMemo<WeightCell[]>(() => {
    const universe = Array.isArray(payload?.symbols)
      ? payload.symbols.filter((symbol): symbol is string => typeof symbol === "string")
      : [];
    const rowsUniverse = asRows(payload?.rows)
      .map((row) => str(row.symbol))
      .filter((symbol): symbol is string => symbol != null);
    const ordered = Array.from(new Set([...universe, ...rowsUniverse]));
    return ordered.map((symbol) => ({
      symbol,
      weights: modeResults.map((entry) => {
        const weights = asRecord(entry.result?.weights);
        const value = weights?.[symbol];
        return typeof value === "number" && Number.isFinite(value) ? value : null;
      }),
      risk: modeResults.map((entry) => {
        const risk = asRecord(entry.result?.risk_contribution);
        const value = risk?.[symbol];
        return typeof value === "number" && Number.isFinite(value) ? value : null;
      }),
    }));
  }, [payload, modeResults]);

  const riskColumns = useMemo<DataGridColumn<WeightCell>[]>(
    () => [
      {
        key: "symbol",
        header: "Symbol",
        width: 108,
        render: (cell) => <span className="portfolio-analytics-num">{cell.symbol}</span>,
      },
      // Risk contribution only exists for the modes that returned a covariance (sample or decayed).
      ...MODE_DEFS.flatMap((def, index) =>
        availableKeys.has(def.key)
          ? [
              {
                key: `risk-${def.key}`,
                header: `${def.label} Risk`,
                width: 108,
                align: "right" as const,
                numeric: true,
                render: (cell: WeightCell) => (
                  <span className="portfolio-analytics-num">
                    {cell.risk[index] == null ? "—" : fmtPct(cell.risk[index], { fromFraction: true })}
                  </span>
                ),
              },
            ]
          : [],
      ),
    ],
    [availableKeys],
  );

  const sampleSize = asRecord(payload?.sample_size) as SampleSize | undefined;
  const shortHistory = sampleSize?.sufficient === false;

  /** One bar series per method this run returned; bars are weights (fractions) per symbol. */
  const weightBarSeries = useMemo<BarSeries[]>(
    () =>
      modeResults
        .filter((entry) => entry.result != null && asRecord(entry.result.weights) != null)
        .map((entry) => {
          const weights = asRecord(entry.result?.weights) ?? {};
          return {
            id: entry.key,
            label: entry.label,
            values: weightCells.map((cell) => {
              const value = weights[cell.symbol];
              return typeof value === "number" && Number.isFinite(value) ? value : null;
            }),
          };
        }),
    [modeResults, weightCells],
  );

  const weightColumns = useMemo<DataGridColumn<WeightCell>[]>(
    () => [
      {
        key: "symbol",
        header: "Symbol",
        width: 108,
        render: (cell) => <span className="portfolio-analytics-num">{cell.symbol}</span>,
      },
      // Only the modes this run returned get a column, so the matrix never shows empty methods.
      ...MODE_DEFS.flatMap((def, index) =>
        availableKeys.has(def.key)
          ? [
              {
                key: def.key,
                header: `${def.label} Wt`,
                width: 108,
                align: "right" as const,
                numeric: true,
                render: (cell: WeightCell) => (
                  <span className="portfolio-analytics-num">
                    {cell.weights[index] == null
                      ? "—"
                      : fmtPct(cell.weights[index], { fromFraction: true })}
                  </span>
                ),
              },
            ]
          : [],
      ),
    ],
    [availableKeys],
  );

  const bestSharpe = useMemo(
    () =>
      frontier.reduce<number | null>(
        (best, point) => (best == null || (point.sharpe ?? -Infinity) > best ? point.sharpe : best),
        null,
      ),
    [frontier],
  );

  const asOfText = str(asRecord(payload?.summary)?.as_of);
  const covarianceModel =
    str(payload?.covariance_model) ?? str(asRecord(payload?.summary)?.covariance_model);
  const covarianceText = covarianceModel ? ` · ${COV_MODEL_NOTE[covarianceModel] ?? covarianceModel}` : "";
  const lookbackDays = num(asRecord(payload?.summary)?.lookback_calendar_days);
  const lookbackText = lookbackDays != null ? ` · lookback ${lookbackDays} calendar days` : "";
  const modeSummaryMeta = `ex-ante, annualized${covarianceText}${lookbackText} · as of ${asOfText ?? "—"}`;

  const warnings = data?.warnings ?? [];
  const status = str(payload?.status) ?? data?.status ?? "ok";
  const isEmpty = !payload || (frontier.length === 0 && availableModeResults.length === 0 && weightCells.length === 0);
  const allowShort = asRecord(payload?.summary)?.allow_short === true;

  const badge = (
    <DataQualityBadge
      payload={payload as Row | undefined}
      metadata={data?.metadata}
      sources={data?.sources}
    />
  );
  const empty = emptyCopy(payload as Row | undefined);

  const body = (
    <PaneGate state={state} error={error} refetch={refetch}>
      {isEmpty ? (
        <PortfolioEmpty badge={badge} title={empty.title} body={empty.body} />
      ) : (
        <div className="portfolio-analytics-view">
          {badge}
          <GoalHandoffBanner points={frontier} />
          <section className="portfolio-analytics-summary">
            <div className="portfolio-analytics-summary__hero">
              <span className="portfolio-analytics-label">
                Efficient frontier · best Sharpe
              </span>
              <strong>{fmtNum(bestSharpe, 2)}</strong>
              <span>
                {payload?.symbols?.length ?? weightCells.length} symbol(s) · {payload?.samples ?? "—"} samples
                {allowShort ? " · short allowed" : " · long-only"}
                {shortHistory ? (
                  <span role="status" data-testid="port-sample-warning" style={{ color: "var(--warn)" }}>
                    {" "}· under {sampleSize?.recommended_minimum ?? 252} bars: estimates are noisy
                  </span>
                ) : null}
                {sampleSize?.effective_scenarios != null ? (
                  <span> · effective scenarios {fmtNum(sampleSize.effective_scenarios, 0)}</span>
                ) : null}
              </span>
            </div>
            <MetricStrip
              metrics={availableModeResults.flatMap((entry) => [
                {
                  key: `${entry.key}_sharpe`,
                  label: `${entry.label} Sharpe`,
                  value: fmtNum(entry.result?.sharpe, 2),
                  tone: toneClass(typeof entry.result?.sharpe === "number" ? entry.result.sharpe : null),
                },
                {
                  key: `${entry.key}_return`,
                  label: `${entry.label} Ret`,
                  value: fmtPct(entry.result?.return, { fromFraction: true, signed: true }),
                  tone: toneClass(typeof entry.result?.return === "number" ? entry.result.return : null),
                },
                {
                  key: `${entry.key}_vol`,
                  label: `${entry.label} Vol`,
                  value: fmtPct(entry.result?.vol, { fromFraction: true }),
                },
              ])}
            />
          </section>

          <WarningStrip warnings={warnings} />

          <div className="portfolio-analytics-grid">
            <div className="u-flex-col u-gap-5">
              {weightBarSeries.length > 0 && weightCells.length > 0 ? (
                <section className="portfolio-visual-panel" aria-label="Weights by method">
                  <BarChart
                    title="Weights by method"
                    subtitle="each bar is one symbol's weight under one method"
                    categories={weightCells.map((cell) => cell.symbol)}
                    series={weightBarSeries}
                    mode="grouped"
                    valueFormat={WEIGHT_FORMAT}
                    showValues="never"
                    height={240}
                    source="yfinance daily closes"
                    asOf={asOfText}
                    exportName="port-opt-weights"
                    emptyText="No weights to plot."
                  />
                </section>
              ) : null}

              <section className="portfolio-table-panel">
                <SectionHead title="Optimizer weights" meta="per-symbol allocation by mode" />
                <DataGrid
                  columns={weightColumns}
                  rows={weightCells}
                  rowKey={(cell) => cell.symbol}
                  density="compact"
                  ariaLabel="PORT_OPT optimizer weight matrix"
                  empty={
                    <span className="portfolio-analytics-muted">
                      FRONTIER mode returns the curve only — switch mode to ALL to fetch optimizer weights.
                    </span>
                  }
                />
              </section>

              <section className="portfolio-table-panel">
                <SectionHead
                  title="Risk contribution"
                  meta="share of each mode's portfolio variance (sums to 100%)"
                />
                <DataGrid
                  columns={riskColumns}
                  rows={weightCells}
                  rowKey={(cell) => cell.symbol}
                  density="compact"
                  ariaLabel="PORT_OPT per-asset risk contribution"
                  empty={
                    <span className="portfolio-analytics-muted">
                      Risk contribution appears once a run returns weights for a mode.
                    </span>
                  }
                />
              </section>

              <section className="portfolio-table-panel">
                <SectionHead title="Mode summary" meta={modeSummaryMeta} />
                <DataGrid
                  columns={MODE_SUMMARY_COLUMNS}
                  rows={availableModeResults.map((entry) => ({
                    mode: entry.label,
                    return: entry.result?.return ?? null,
                    vol: entry.result?.vol ?? null,
                    sharpe: entry.result?.sharpe ?? null,
                  }))}
                  rowKey={(row, idx) => `${String(row.mode ?? idx)}-${idx}`}
                  density="compact"
                  ariaLabel="PORT_OPT mode summary"
                />
              </section>
            </div>

            <aside className="portfolio-analytics-rail">
              {frontier.length > 0 || mode !== "methods" ? (
                <section className="portfolio-visual-panel">
                  <SectionHead title="Efficient frontier" meta={`${frontier.length} point(s)`} />
                  <FrontierChart points={frontier} />
                </section>
              ) : null}

              {payload?.backtest || payload?.allocation ? (
                <MethodsPanel
                  backtest={asRecord(payload?.backtest) ?? undefined}
                  allocation={asRecord(payload?.allocation) ?? undefined}
                  asOf={str(asRecord(payload?.summary)?.as_of)}
                />
              ) : null}

              {payload?.methodology ? (
                <section className="portfolio-method-panel">
                  <h3>Method</h3>
                  <p>{payload.methodology}</p>
                </section>
              ) : null}
            </aside>
          </div>
        </div>
      )}
    </PaneGate>
  );

  return (
    <div className="portfolio-analytics-host">
      <Pane>
        <PaneHeader
          code={code.toUpperCase()}
          title="Portfolio Optimizer"
          subtitle="Frontier, max-Sharpe, min-vol, risk parity, HRP, inverse-vol, max-diversification, min tracking error and min-CVaR weights"
          trailing={
            <FunctionControlGroup>
              <label className="portfolio-control-field portfolio-control-field--wide" htmlFor={`popt-${code}-universe`}>
                <span>Universe</span>
                <input
                  id={`popt-${code}-universe`}
                  value={symbolsInput}
                  onChange={(event) => setSymbolsInput(event.target.value.toUpperCase())}
                  spellCheck={false}
                />
              </label>
              <SegmentedControl
                label="MODE"
                value={mode}
                options={[
                  { value: "all", label: "ALL" },
                  { value: "frontier", label: "FRONTIER" },
                  { value: "methods", label: "METHODS" },
                ]}
                onChange={setMode}
              />
              <SegmentedControl
                label="DECAY"
                value={decay}
                options={DECAY_OPTIONS}
                onChange={setDecay}
              />
              {mode === "methods" ? (
                <>
                  <label className="portfolio-control-field" htmlFor={`popt-${code}-capital`}>
                    <span>Capital</span>
                    <input
                      id={`popt-${code}-capital`}
                      type="number"
                      min={1}
                      step={100}
                      value={capital}
                      onChange={(event) => {
                        const next = Number(event.target.value);
                        if (!Number.isFinite(next) || next <= 0) return;
                        setCapital(next);
                      }}
                      title="Budget for the whole-share allocation (METHODS mode)"
                    />
                  </label>
                  <SegmentedControl
                    label="COV"
                    value={covModel}
                    options={COV_MODEL_OPTIONS}
                    onChange={setCovModel}
                  />
                  <label className="portfolio-control-field" htmlFor={`popt-${code}-benchmark`}>
                    <span>TE vs</span>
                    <input
                      id={`popt-${code}-benchmark`}
                      value={benchmarkInput}
                      onChange={(event) => setBenchmarkInput(event.target.value.toUpperCase())}
                      spellCheck={false}
                      title="Benchmark for the min-tracking-error method (yfinance daily closes)"
                    />
                  </label>
                  <label className="portfolio-control-field" htmlFor={`popt-${code}-cvar`}>
                    <span>CVaR %</span>
                    <input
                      id={`popt-${code}-cvar`}
                      type="number"
                      min={1}
                      max={25}
                      step={1}
                      value={cvarPct}
                      onChange={(event) => {
                        const next = Number(event.target.value);
                        if (!Number.isFinite(next) || next < 1 || next > 25) return;
                        setCvarPct(next);
                      }}
                      title="Tail probability of the min-CVaR objective, in percent of trading days (1 to 25)"
                    />
                  </label>
                  <SegmentedControl
                    label="ALLOC"
                    value={allocSection}
                    options={ALLOCATION_SECTION_OPTIONS}
                    onChange={setAllocSection}
                  />
                </>
              ) : null}
              <label
                className="portfolio-control-field"
                htmlFor={`popt-${code}-rf`}
              >
                <span>RF %</span>
                <input
                  id={`popt-${code}-rf`}
                  type="number"
                  min={0}
                  max={100}
                  step={0.25}
                  value={riskFreePct}
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    if (!Number.isFinite(next)) return;
                    setRiskFreePct(Math.min(Math.max(next, 0), 100));
                  }}
                  title="Annualized risk-free rate used by the Sharpe ratio (percent)"
                />
              </label>
              <button
                type="button"
                className={`btn btn--ghost portfolio-analytics-live${live ? " portfolio-analytics-live--on" : ""}`}
                onClick={() => setLive((value) => !value)}
                aria-pressed={live}
                title={
                  live
                    ? "LIVE: optimise on yfinance daily returns. Turning it off computes no weights."
                    : "MODEL: no weights are computed without live yfinance returns. Turn LIVE on to optimise."
                }
              >
                {live ? "LIVE" : "MODEL"}
              </button>
              <LoadStatePill state={state} status={status} />

            </FunctionControlGroup>
          }
        />
        <PaneBody className="portfolio-analytics-body">{body}</PaneBody>
        <PaneFooter>
          <span>elapsed · {data?.elapsed_ms?.toFixed(0) ?? "—"} ms</span>
          <span>sources · {data?.sources?.join(", ") || "—"}</span>
          <span>symbols · {weightCells.length}</span>
          <span>rf · {riskFreePct.toFixed(2)}%</span>
          {warnings.length ? <span>{warnings.length} warn</span> : null}
        </PaneFooter>
      </Pane>
    </div>
  );
}

const MODE_SUMMARY_COLUMNS: DataGridColumn<Row>[] = [
  {
    key: "mode",
    header: "Mode",
    width: 120,
    render: (row) => str(row.mode) ?? "—",
  },
  {
    key: "return",
    header: "Return (ann.)",
    width: 116,
    align: "right",
    numeric: true,
    render: (row) => (
      <span className={`portfolio-analytics-num ${toneClass(typeof row.return === "number" ? row.return : null) ?? ""}`}>
        {fmtPct(row.return, { fromFraction: true, signed: true })}
      </span>
    ),
  },
  {
    key: "vol",
    header: "Vol (ann.)",
    width: 106,
    align: "right",
    numeric: true,
    render: (row) => (
      <span className="portfolio-analytics-num">{fmtPct(row.vol, { fromFraction: true })}</span>
    ),
  },
  {
    key: "sharpe",
    header: "Sharpe",
    width: 88,
    align: "right",
    numeric: true,
    render: (row) => (
      <span className="portfolio-analytics-num">{fmtNum(row.sharpe, 2)}</span>
    ),
  },
];

function FrontierChart({
  points,
}: {
  points: Array<{ vol: number; ret: number; sharpe: number | null }>;
}) {
  if (points.length < 2) {
    return <span className="portfolio-analytics-muted">No plottable frontier points.</span>;
  }
  const sorted = [...points].sort((a, b) => a.vol - b.vol);
  const minX = Math.min(...sorted.map((point) => point.vol));
  const maxX = Math.max(...sorted.map((point) => point.vol));
  const minY = Math.min(...sorted.map((point) => point.ret));
  const maxY = Math.max(...sorted.map((point) => point.ret));
  const spanX = maxX - minX || 1;
  const spanY = maxY - minY || 1;
  const width = 320;
  const height = 150;
  const toX = (value: number) => 12 + ((value - minX) / spanX) * (width - 24);
  const toY = (value: number) => height - 16 - ((value - minY) / spanY) * (height - 32);
  const path = sorted
    .map((point, index) => `${index === 0 ? "M" : "L"}${toX(point.vol).toFixed(1)},${toY(point.ret).toFixed(1)}`)
    .join(" ");
  return (
    <div className="u-mt-4">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="portfolio-frontier"
        role="img"
        aria-label={`Efficient frontier, ${sorted.length} points, vol ${fmtPct(minX, { fromFraction: true })} to ${fmtPct(maxX, { fromFraction: true })}`}
      >
        <path d={path} />
        {sorted.map((point, index) => (
          <circle
            key={`${point.vol}-${point.ret}-${index}`}
            cx={toX(point.vol)}
            cy={toY(point.ret)}
            r={point.sharpe != null && point.sharpe > 1 ? 3.4 : 2.2}
          />
        ))}
      </svg>
      <div className="portfolio-frontier__axis">
        <span>vol {fmtPct(minX, { fromFraction: true })}</span>
        <span>return {fmtPct(maxY, { fromFraction: true })}</span>
      </div>
    </div>
  );
}

const BACKTEST_COLUMNS: DataGridColumn<BacktestStat>[] = [
  { key: "label", header: "Weights", width: 180, render: (row) => row.label },
  {
    key: "total_return",
    header: "Total return",
    width: 112,
    align: "right",
    numeric: true,
    render: (row) => fmtPct(row.total_return, { fromFraction: true, signed: true }),
  },
  {
    key: "cagr",
    header: "CAGR",
    width: 96,
    align: "right",
    numeric: true,
    render: (row) => fmtPct(row.cagr, { fromFraction: true, signed: true }),
  },
  {
    key: "volatility",
    header: "Vol",
    width: 88,
    align: "right",
    numeric: true,
    render: (row) => fmtPct(row.volatility, { fromFraction: true }),
  },
  {
    key: "sharpe",
    header: "Sharpe",
    width: 84,
    align: "right",
    numeric: true,
    render: (row) => fmtNum(row.sharpe, 2),
  },
  {
    key: "max_drawdown",
    header: "Max DD",
    width: 96,
    align: "right",
    numeric: true,
    render: (row) => fmtPct(row.max_drawdown, { fromFraction: true }),
  },
  {
    key: "initial_turnover",
    header: "Entry turnover",
    width: 120,
    align: "right",
    numeric: true,
    render: (row) => fmtPct(row.initial_turnover, { fromFraction: true }),
  },
];

const ALLOCATION_COLUMNS: DataGridColumn<Row>[] = [
  { key: "symbol", header: "Symbol", width: 92, render: (row) => str(row.symbol) ?? "—" },
  {
    key: "price",
    header: "Price",
    width: 96,
    align: "right",
    numeric: true,
    render: (row) => fmtNum(row.price, 2),
  },
  {
    key: "shares",
    header: "Shares",
    width: 80,
    align: "right",
    numeric: true,
    render: (row) => (num(row.shares) ?? "—").toString(),
  },
  {
    key: "allocated_value",
    header: "Allocated",
    width: 112,
    align: "right",
    numeric: true,
    render: (row) => fmtMoney(row.allocated_value),
  },
  {
    key: "target_value",
    header: "Target",
    width: 112,
    align: "right",
    numeric: true,
    render: (row) => fmtMoney(row.target_value),
  },
  {
    key: "rounding_error",
    header: "Rounding",
    width: 96,
    align: "right",
    numeric: true,
    render: (row) => fmtMoney(row.rounding_error),
  },
];

/**
 * METHODS results: buy-and-hold curves of the current book against every optimal
 * weight set, their statistics, and the whole-share allocation with leftover cash.
 * Every panel states its source and as-of; a missing value shows a dash.
 */
function MethodsPanel({
  backtest,
  allocation,
  asOf,
}: {
  backtest: Row | undefined;
  allocation: Row | undefined;
  asOf: string | null;
}) {
  const curves = asRows(backtest?.curves);
  const series: TsSeries[] = curves.map((curve) => ({
    id: String(curve.id ?? curve.label ?? "curve"),
    label: String(curve.label ?? curve.id ?? "curve"),
    points: asRows(curve.values)
      .map((point) => ({ t: Date.parse(String(point.date)), v: num(point.value) }))
      .filter((point) => Number.isFinite(point.t)),
  }));
  const stats = asRows(backtest?.stats) as unknown as BacktestStat[];
  const allocationOk = allocation?.status === "ok";
  const allocationRows = asRows(allocation?.rows);
  const missingPrice = Array.isArray(allocation?.missing_price)
    ? (allocation?.missing_price as string[])
    : [];
  const sectionLabel =
    MODE_DEFS.find((def) => def.key === allocation?.section)?.label ?? str(allocation?.section) ?? "—";

  return (
    <section className="portfolio-visual-panel" aria-label="Backtest and allocation">
      <SectionHead
        title="Backtest and allocation"
        meta={`source · yfinance daily closes · as of ${asOf ?? "—"}`}
      />
      {backtest?.status === "ok" && series.length > 0 ? (
        <>
          <TimeSeriesChart
            title="Buy-and-hold growth of 100"
            subtitle={str(backtest.method) ?? undefined}
            series={series}
            hidePresets
            hideValueModes
            height={220}
            source="yfinance daily closes"
            asOf={asOf}
            exportName="port-opt-backtest"
            emptyText="No overlapping history for the backtest."
          />
          <DataGrid
            columns={BACKTEST_COLUMNS}
            rows={stats}
            rowKey={(row) => row.id}
            density="compact"
            ariaLabel="Buy-and-hold backtest statistics"
            empty={<span className="portfolio-analytics-muted">No backtest statistics.</span>}
          />
          <p className="portfolio-analytics-muted">
            {str(backtest.current_source) ?? ""}
          </p>
        </>
      ) : (
        <p className="portfolio-analytics-muted">
          The backtest has no overlapping return history for these weights.
        </p>
      )}

      {allocationOk ? (
        <>
          <SectionHead
            title={`Whole-share allocation · ${sectionLabel}`}
            meta={`capital ${fmtMoney(allocation?.capital)} · leftover ${fmtMoney(allocation?.leftover_cash)}`}
          />
          <DataGrid
            columns={ALLOCATION_COLUMNS}
            rows={allocationRows}
            rowKey={(row) => str(row.symbol) ?? ""}
            density="compact"
            ariaLabel="Whole-share allocation"
            empty={<span className="portfolio-analytics-muted">No whole shares fit the budget.</span>}
          />
          {missingPrice.length > 0 ? (
            <p className="portfolio-analytics-muted">
              No latest price for {missingPrice.join(", ")}; those symbols were left out.
            </p>
          ) : null}
        </>
      ) : allocation ? (
        <p className="portfolio-analytics-muted">{str(allocation.reason) ?? "Allocation unavailable."}</p>
      ) : null}
    </section>
  );
}

export default PortfolioOptimizerPane;
