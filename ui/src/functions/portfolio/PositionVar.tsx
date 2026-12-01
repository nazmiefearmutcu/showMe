/**
 * PVAR — Position-level VaR / MCR (specialized portfolio pane, wave-2 lane L8).
 *
 * Purpose-built risk screen for `portfolio/pvar.py`: headline VaR / ES at a
 * chosen confidence + horizon, the Euler component-contribution ladder, the
 * empirical P&L loss histogram (`series[]`), and the per-position component
 * table. All figures come from the payload; LIVE vs MODEL selects real
 * yfinance return history vs the labelled template series (`live_risk`).
 */
import { useMemo, useState } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "../function-controls";
import type { FunctionPaneProps } from "../registry-types";
import {
  asRows,
  BarRow,
  DataQualityBadge,
  emptyCopy,
  fmtMoney,
  fmtNum,
  fmtPct,
  MetricStrip,
  PaneGate,
  PortfolioEmpty,
  SectionHead,
  sortByField,
  str,
  WarningStrip,
  type Row,
} from "./shared";

interface PvarPayload {
  status?: string;
  reason?: string;
  var?: number | null;
  expected_shortfall?: number | null;
  var_pct?: number | null;
  expected_shortfall_pct?: number | null;
  parametric_var_dollar?: number | null;
  historical_var_dollar?: number | null;
  monte_carlo_var_dollar?: number | null;
  monte_carlo_seed?: number | null;
  monte_carlo_n_sims?: number | null;
  monte_carlo_error?: string | null;
  var_estimates?: Partial<Record<FourWayKey, number | null>> | null;
  estimator_n?: number | null;
  disagreement?: boolean | null;
  disagreement_ratio?: number | null;
  disagreement_threshold?: number | null;
  portfolio_total_notional?: number | null;
  portfolio_annualized_vol?: number | null;
  positions_analyzed?: number;
  positions_eligible?: number;
  coverage_pct?: number | null;
  excluded_symbols?: string[];
  samples?: number;
  confidence_level?: number;
  method?: string;
  horizon?: string;
  rows?: Row[];
  series?: Row[];
  methodology?: string;
  [key: string]: unknown;
}

/**
 * Book coverage label: analysed / eligible positions and the share of the full
 * eligible book behind the headline VaR. Missing coverage renders an honest
 * dash rather than implying full coverage.
 */
function coverageLabel(payload: PvarPayload | undefined): string {
  const pct = typeof payload?.coverage_pct === "number" ? payload.coverage_pct : null;
  if (pct == null) return "—";
  const analysed = payload?.positions_analyzed;
  const eligible = payload?.positions_eligible;
  const share = fmtPct(pct, { fromFraction: true, digits: 1 });
  if (typeof analysed === "number" && typeof eligible === "number") {
    return `${share} (${analysed}/${eligible})`;
  }
  return share;
}

/**
 * VaR exception read derived from the REAL payload: `series[]` is the
 * empirical P&L histogram (bin center `pnl`, observation count `density`) the
 * backend builds from the same realized portfolio P&L that VaR is estimated
 * from, and `var` is a positive loss. A period breaches when its realized
 * P&L falls beyond −VaR. Bin counts are exact for every bin fully outside the
 * threshold; a bin straddling the line makes the count a lower bound
 * (`straddle`), never an invented number.
 */
export interface VarExceptionRead {
  breaches: number;
  periods: number;
  straddle: boolean;
  breachBins: number[];
}

export function deriveVarExceptions(
  series: Array<{ pnl: number; density: number }>,
  varDollar: number | null | undefined,
): VarExceptionRead | null {
  if (varDollar == null || !Number.isFinite(varDollar) || series.length < 2) return null;
  const ordered = [...series].sort((a, b) => a.pnl - b.pnl);
  const diffs: number[] = [];
  for (let i = 1; i < ordered.length; i += 1) {
    const gap = ordered[i].pnl - ordered[i - 1].pnl;
    if (gap > 1e-12) diffs.push(gap);
  }
  // `np.histogram` (backend) uses uniform bins, so the smallest positive
  // center gap is the bin width and each bin spans [pnl − w/2, pnl + w/2).
  const width = diffs.length ? Math.min(...diffs) : 0;
  const lossLine = -varDollar;
  const tol = 1e-9 * Math.max(1, Math.abs(lossLine));
  const half = width / 2;
  let breaches = 0;
  let periods = 0;
  let straddle = false;
  const breachBins: number[] = [];
  series.forEach((bar, index) => {
    const density = Number.isFinite(bar.density) && bar.density > 0 ? bar.density : 0;
    periods += density;
    if (!density) return;
    if (width <= 0) {
      if (bar.pnl <= lossLine + tol) {
        breaches += density;
        breachBins.push(index);
      }
      return;
    }
    const upper = bar.pnl + half;
    const lower = bar.pnl - half;
    if (upper <= lossLine + tol) {
      // Every observation in the bin is at/beyond the line (>= VaR loss).
      breaches += density;
      breachBins.push(index);
    } else if (lower < lossLine - tol) {
      // The line cuts through this bin: the exact excess is unknowable from
      // the histogram, so the count stays a lower bound.
      straddle = true;
    }
    // else: bin sits entirely inside the line (no breach).
  });
  if (periods <= 0) return null;
  return { breaches, periods, straddle, breachBins };
}

const COMPONENT_COLUMNS: DataGridColumn<Row>[] = [
  {
    key: "symbol",
    header: "Symbol",
    width: 104,
    render: (row) => <span className="portfolio-analytics-num">{str(row.symbol) ?? "—"}</span>,
  },
  {
    key: "weight",
    header: "Weight",
    width: 84,
    align: "right",
    numeric: true,
    render: (row) => <span className="portfolio-analytics-num">{fmtPct(row.weight_pct ?? row.weight)}</span>,
  },
  {
    key: "annualized_vol",
    header: "Ann Vol",
    width: 84,
    align: "right",
    numeric: true,
    render: (row) => (
      <span className="portfolio-analytics-num">
        {fmtPct(row.annualized_vol, { fromFraction: true })}
      </span>
    ),
  },
  {
    key: "component_pct_of_portfolio_risk",
    header: "% of Risk",
    width: 88,
    align: "right",
    numeric: true,
    render: (row) => (
      <span className="portfolio-analytics-num">
        {fmtPct(row.component_pct_of_portfolio_risk)}
      </span>
    ),
  },
  {
    key: "component_var",
    header: "Component VaR",
    width: 118,
    align: "right",
    numeric: true,
    render: (row) => <span className="portfolio-analytics-num">{fmtMoney(row.component_var)}</span>,
  },
  {
    key: "marginal_var",
    header: "Marginal VaR",
    width: 112,
    align: "right",
    numeric: true,
    render: (row) => <span className="portfolio-analytics-num">{fmtMoney(row.marginal_var)}</span>,
  },
  {
    key: "notional_usd",
    header: "Notional",
    width: 112,
    align: "right",
    numeric: true,
    render: (row) => <span className="portfolio-analytics-num">{fmtMoney(row.notional_usd)}</span>,
  },
];

type FourWayKey = "parametric" | "historical" | "monte_carlo" | "cornish_fisher";

/** The four estimates shown side by side, in the order the backend computes them. */
const FOUR_WAY_ESTIMATES: ReadonlyArray<{
  key: FourWayKey;
  label: string;
  title: (payload: PvarPayload | undefined) => string;
}> = [
  {
    key: "parametric",
    label: "Parametric VaR",
    title: () => "Variance-covariance (Gaussian) VaR over the requested horizon",
  },
  {
    key: "historical",
    label: "Historical VaR",
    title: () => "Empirical loss quantile of the realised portfolio P&L",
  },
  {
    key: "monte_carlo",
    label: "Monte Carlo VaR",
    title: (payload) =>
      payload?.monte_carlo_seed != null && payload?.monte_carlo_n_sims != null
        ? `Seeded Student-t simulation matched to the sample moments (seed ${payload.monte_carlo_seed}, ${payload.monte_carlo_n_sims.toLocaleString("en-US")} draws)`
        : "Seeded Student-t simulation matched to the sample moments; needs at least 60 P&L observations",
  },
  {
    key: "cornish_fisher",
    label: "Cornish-Fisher VaR",
    title: () => "Skew- and kurtosis-adjusted VaR; its expected shortfall is the historical tail",
  },
];

export function PositionVarPane({ code }: FunctionPaneProps) {
  // PVAR#2-RQ: mirrors the backend default (pvar_seed method="historical").
  const [method, setMethod] = useState<"parametric" | "historical" | "monte_carlo">("historical");
  // Initial value mirrors the backend default (pvar_seed confidence_level 0.99).
  const [confidence, setConfidence] = useState<0.95 | 0.99>(0.99);
  const [live, setLive] = useState(true);

  const params = useMemo(
    () => ({ confidence, method, max_positions: 12, live_risk: live }),
    [confidence, method, live],
  );
  const { state, data, error, refetch } = useFunction<PvarPayload>({ code, params });
  const payload = data?.data;
  const rows = useMemo(
    () => sortByField(asRows(payload?.rows), "component_pct_of_portfolio_risk"),
    [payload],
  );
  const histogram = useMemo(
    () =>
      asRows(payload?.series)
        .map((row) => ({
          pnl: typeof row.pnl === "number" && Number.isFinite(row.pnl) ? row.pnl : null,
          density: typeof row.density === "number" && Number.isFinite(row.density) ? row.density : null,
        }))
        .filter((row): row is { pnl: number; density: number } => row.pnl != null && row.density != null),
    [payload],
  );
  const warnings = data?.warnings ?? [];
  const status = str(payload?.status) ?? data?.status ?? "ok";
  const isEmpty = !payload || rows.length === 0;

  const varDollar = typeof payload?.var === "number" ? payload.var : null;
  const esDollar = typeof payload?.expected_shortfall === "number" ? payload.expected_shortfall : null;
  const confidenceLabel =
    typeof payload?.confidence_level === "number" ? `${Math.round(payload.confidence_level * 100)}%` : "—";
  const horizon = str(payload?.horizon) ?? "—";
  const estimates = payload?.var_estimates ?? null;
  const disagreement = typeof payload?.disagreement === "boolean" ? payload.disagreement : null;
  const disagreementRatio =
    typeof payload?.disagreement_ratio === "number" ? payload.disagreement_ratio : null;
  const disagreementThreshold =
    typeof payload?.disagreement_threshold === "number" ? payload.disagreement_threshold : null;
  const disagreementTitle =
    disagreementRatio != null
      ? "Widest / narrowest estimate " +
        disagreementRatio.toFixed(2) +
        "x, above the " +
        String(disagreementThreshold ?? "—") +
        "x threshold"
      : "The estimates straddle zero: one says loss, another says gain";
  const monteCarloError = str(payload?.monte_carlo_error);

  const exceptions = useMemo(
    () => deriveVarExceptions(histogram, varDollar),
    [histogram, varDollar],
  );
  const expectedBreaches = useMemo(() => {
    const level = payload?.confidence_level;
    if (!exceptions || typeof level !== "number" || !Number.isFinite(level)) return null;
    return Math.max(0, Math.round((1 - level) * exceptions.periods));
  }, [exceptions, payload]);

  const riskMax = useMemo(
    () =>
      Math.max(
        ...rows.map((row) => (typeof row.component_pct_of_portfolio_risk === "number" ? row.component_pct_of_portfolio_risk : 0)),
        1e-9,
      ),
    [rows],
  );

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
          <section className="portfolio-analytics-summary">
            <div className="portfolio-analytics-summary__hero">
              <span className="portfolio-analytics-label">
                VaR {confidenceLabel} · {horizon} ({str(payload?.method) ?? method})
              </span>
              <strong>{fmtMoney(varDollar)}</strong>
              <span>
                {fmtPct(payload?.var_pct, { fromFraction: true })} of {fmtMoney(payload?.portfolio_total_notional)} notional
              </span>
            </div>
            <MetricStrip
              metrics={[
                { key: "es", label: "Expected shortfall", value: fmtMoney(esDollar) },
                {
                  key: "es_pct",
                  label: "ES",
                  value: fmtPct(payload?.expected_shortfall_pct, { fromFraction: true }),
                },
                {
                  key: "vol",
                  label: "Portfolio vol (ann.)",
                  value: fmtPct(payload?.portfolio_annualized_vol, { fromFraction: true }),
                },
                {
                  key: "positions",
                  label: "Positions / samples",
                  value: `${payload?.positions_analyzed ?? rows.length} / ${payload?.samples ?? "—"}`,
                  title: "Positions analyzed / return observations used",
                },
                {
                  key: "coverage",
                  label: "Book coverage",
                  value: coverageLabel(payload),
                  title: "Share of the full eligible book analysed by this VaR (PVAR#1)",
                },
              ]}
            />
          </section>

          <section className="portfolio-analytics-summary" aria-label="Four VaR estimates">
            <SectionHead
              title="Four VaR estimates"
              meta={`${confidenceLabel} confidence · n = ${payload?.estimator_n ?? "—"} P&L observations`}
            />
            {disagreement === true ? (
              <span title={disagreementTitle}>
                <Pill tone="warn">estimators disagree</Pill>
              </span>
            ) : disagreement === false ? (
              <Pill tone="muted">estimators agree</Pill>
            ) : (
              <Pill tone="muted">agreement not assessed (fewer than two estimates)</Pill>
            )}
            <div className="portfolio-analytics-summary__metrics">
              {FOUR_WAY_ESTIMATES.map((est) => {
                const value = estimates?.[est.key];
                return (
                  <div key={est.key} className="portfolio-analytics-metric" title={est.title(payload)}>
                    <span>{est.label}</span>
                    <strong>{fmtMoney(value)}</strong>
                  </div>
                );
              })}
            </div>
            {monteCarloError ? (
              <p className="portfolio-analytics-muted" style={{ margin: "6px 0 0" }}>
                {monteCarloError}
              </p>
            ) : null}
          </section>

          <WarningStrip warnings={warnings} />

          <div className="portfolio-analytics-grid">
            <section className="portfolio-table-panel">
              <SectionHead title="Component VaR" meta={`${rows.length} position(s) · Euler decomposition`} />
              <DataGrid
                columns={COMPONENT_COLUMNS}
                rows={rows}
                rowKey={(row, idx) => `${String(row.symbol ?? idx)}-${idx}`}
                density="compact"
                ariaLabel="PVAR component contribution table"
              />
            </section>

            <aside className="portfolio-analytics-rail">
              <section className="portfolio-visual-panel">
                <SectionHead title="Risk contribution" meta="% of portfolio risk" />
                <div className="portfolio-ladder u-mt-4">
                  {rows.slice(0, 8).map((row) => {
                    const pct = typeof row.component_pct_of_portfolio_risk === "number" ? row.component_pct_of_portfolio_risk : 0;
                    return (
                      <BarRow
                        key={`${String(row.symbol)}-rc`}
                        label={str(row.symbol) ?? "—"}
                        value={pct}
                        max={riskMax}
                        text={`${fmtPct(pct)} · ${fmtMoney(row.component_var)}`}
                      />
                    );
                  })}
                </div>
              </section>

              <section className="portfolio-visual-panel">
                <SectionHead
                  title="P&L distribution"
                  meta={exceptions ? "empirical histogram · VaR exceptions marked" : "empirical loss histogram"}
                />
                <LossHistogram
                  bars={histogram}
                  varLine={varDollar}
                  breachBins={exceptions?.breachBins ?? []}
                />
                {exceptions ? (
                  <p
                    className="portfolio-analytics-muted"
                    data-testid="pvar-exceptions"
                    style={{ margin: "6px 0 0" }}
                    title="Bin-count exceedances of the VaR threshold (−VaR) over the realized P&L periods; expected count = (1 − confidence) × periods."
                  >
                    {`${exceptions.straddle ? "≥ " : ""}${exceptions.breaches} of ${exceptions.periods} periods beyond the ${confidenceLabel} VaR line`}
                    {expectedBreaches != null ? ` · expected ≈ ${expectedBreaches}` : ""}
                    {exceptions.straddle ? " · boundary bin spans the line" : ""}
                  </p>
                ) : null}
              </section>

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
          title="Position VaR"
          subtitle="Marginal and component contribution to portfolio risk"
          trailing={
            <FunctionControlGroup>
              <SegmentedControl
                label="METHOD"
                value={method}
                options={[
                  { value: "parametric", label: "parametric" },
                  { value: "historical", label: "historical" },
                  { value: "monte_carlo", label: "monte carlo" },
                ]}
                onChange={setMethod}
              />
              <SegmentedControl
                label="CONF"
                value={confidence}
                options={[
                  { value: 0.95, label: "95%" },
                  { value: 0.99, label: "99%" },
                ]}
                onChange={setConfidence}
              />
              <button
                type="button"
                className={`btn btn--ghost portfolio-analytics-live${live ? " portfolio-analytics-live--on" : ""}`}
                onClick={() => setLive((value) => !value)}
                aria-pressed={live}
                title="Toggle live yfinance return history vs the labelled template series"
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
          <span>positions · {rows.length}</span>
          {warnings.length ? <span>{warnings.length} warn</span> : null}
        </PaneFooter>
      </Pane>
    </div>
  );
}

function LossHistogram({
  bars,
  varLine,
  breachBins = [],
}: {
  bars: Array<{ pnl: number; density: number }>;
  varLine?: number | null;
  breachBins?: number[];
}) {
  if (bars.length < 2) {
    return <span className="portfolio-analytics-muted">No distribution series returned.</span>;
  }
  const width = 320;
  const height = 120;
  const padX = 10;
  const padY = 10;
  const pnlMin = Math.min(...bars.map((bar) => bar.pnl));
  const pnlMax = Math.max(...bars.map((bar) => bar.pnl));
  const maxDensity = Math.max(...bars.map((bar) => bar.density), 1);
  const span = pnlMax - pnlMin || 1;
  const barWidth = Math.max(1, (width - padX * 2) / bars.length - 1);
  const zeroX = padX + ((0 - pnlMin) / span) * (width - padX * 2);
  const breachSet = new Set(breachBins);
  const lineValue = typeof varLine === "number" && Number.isFinite(varLine) && varLine > 0 ? -varLine : null;
  const lineX = lineValue != null ? padX + ((lineValue - pnlMin) / span) * (width - padX * 2) : null;
  const showVarLine = lineX != null && lineX >= padX && lineX <= width - padX;
  return (
    <div className="u-mt-4">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="portfolio-frontier"
        role="img"
        aria-label={
          `Loss distribution histogram, ${bars.length} bins, P&L range ${fmtNum(pnlMin, 0)} to ${fmtNum(pnlMax, 0)}` +
          (showVarLine && lineValue != null ? `, VaR line at ${fmtNum(lineValue, 0)}` : "")
        }
        style={{ height: 150 }}
      >
        {bars.map((bar, index) => {
          const x = padX + (index / bars.length) * (width - padX * 2);
          const barHeight = (bar.density / maxDensity) * (height - padY * 2);
          const breached = breachSet.has(index);
          return (
            <rect
              key={`${bar.pnl}-${index}`}
              x={x}
              y={height - padY - barHeight}
              width={barWidth}
              height={barHeight}
              style={{
                fill: bar.pnl < 0 ? "var(--negative)" : "var(--positive)",
                opacity: breached ? 0.95 : 0.75,
                stroke: breached ? "var(--negative)" : "none",
                strokeWidth: breached ? 1.2 : 0,
              }}
            />
          );
        })}
        {zeroX >= padX && zeroX <= width - padX ? (
          <line
            x1={zeroX}
            y1={padY}
            x2={zeroX}
            y2={height - padY}
            stroke="var(--text-mute)"
            strokeWidth={1}
            strokeDasharray="3 3"
          />
        ) : null}
        {showVarLine && lineX != null ? (
          <line
            x1={lineX}
            y1={padY}
            x2={lineX}
            y2={height - padY}
            stroke="var(--negative)"
            strokeWidth={1.4}
            strokeDasharray="5 3"
          />
        ) : null}
      </svg>
      <div className="portfolio-frontier__axis">
        <span>{fmtMoney(pnlMin, true)}</span>
        <span>
          {showVarLine && lineValue != null
            ? `zero · VaR ${fmtMoney(lineValue, true)}`
            : "zero line · dashed"}
        </span>
        <span>{fmtMoney(pnlMax, true)}</span>
      </div>
    </div>
  );
}

export default PositionVarPane;
