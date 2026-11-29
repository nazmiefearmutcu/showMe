/**
 * FACT — Factor Lab.
 *
 * Tests whether a cross-sectional factor ranks future returns. Four tabs
 * share one request (the backend computes everything in a single call):
 *
 *   Factors   per-factor IC / ICIR / t / p table and the current snapshot
 *   IC        per-date information coefficient, Pearson and rank, with a zero line
 *   Quantiles mean forward return per signal bucket and the top-minus-bottom spread
 *   Exposure  OLS of the target's returns on regressor ETFs, Newey-West t-stats
 *
 * Honesty: a missing value is shown as an em dash, never as zero. Value and
 * size are a single fundamentals snapshot (look-ahead biased) and quality is
 * reported as unavailable, both stated next to the numbers. The backend
 * decides the status; the pane only renders it.
 */
import { useMemo, useState } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Pane,
  PaneBody,
  PaneHeader,
  Tabs,
  Empty,
} from "@/design-system";
import { BarChart, TimeSeriesChart, type BarSeries, type TsSeries } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption, usePersistentString } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

const FACTOR_OPTIONS = ["momentum", "low_vol", "value", "size"] as const;
type FactorKey = (typeof FACTOR_OPTIONS)[number];
const HORIZON_OPTIONS = [21, 63] as const;
type HorizonDays = (typeof HORIZON_OPTIONS)[number];
const DEFAULT_UNIVERSE = [
  "AAPL",
  "MSFT",
  "NVDA",
  "AMZN",
  "GOOGL",
  "META",
  "JPM",
  "XOM",
  "JNJ",
  "PG",
  "KO",
  "WMT",
  "HD",
  "BAC",
  "UNH",
  "V",
  "MA",
  "PFE",
  "CSCO",
  "ORCL",
].join(", ");
const MIN_NAMES = 5;

type TabId = "factors" | "ic" | "quantiles" | "exposure";
const TABS: Array<{ id: TabId; label: string }> = [
  { id: "factors", label: "Factors" },
  { id: "ic", label: "IC" },
  { id: "quantiles", label: "Quantiles" },
  { id: "exposure", label: "Exposure" },
];

export interface FactStat {
  n: number | null;
  mean: number | null;
  std: number | null;
  icir: number | null;
  t_stat: number | null;
  p_value: number | null;
  positive_rate: number | null;
}

export interface FactorRow {
  key: string;
  label: string;
  available: boolean;
  reason: string | null;
  static: boolean;
  ic: FactStat | null;
  rank_ic: FactStat | null;
  names_median: number | null;
}

export interface SnapshotRow {
  symbol: string;
  momentum: number | null;
  low_vol: number | null;
  value: number | null;
  size: number | null;
}

export interface QuantileBucket {
  bucket: string;
  label: string;
  mean_return: number | null;
  periods: number;
  avg_names: number | null;
}

export interface QuantilesPayload {
  status?: string;
  reason?: string;
  buckets?: number;
  periods?: number;
  bucket_rows?: QuantileBucket[];
  spread?: FactStat;
  monotonicity?: number | null;
  names_per_period?: { min: number; median: number; max: number } | null;
}

export interface ExposureCoefficient {
  name: string;
  coef: number | null;
  se: number | null;
  t_stat: number | null;
  p_value: number | null;
  ci_low: number | null;
  ci_high: number | null;
}

export interface ExposurePayload {
  status?: string;
  reason?: string;
  target?: string;
  n?: number;
  dof?: number;
  cov_type?: string;
  hac_lags?: number;
  r2?: number | null;
  adj_r2?: number | null;
  coefficients?: ExposureCoefficient[];
  residuals?: Array<{ date: string | null; value: number | null }>;
}

export interface IcPoint {
  date: string | null;
  ic: number | null;
  rank_ic: number | null;
  n: number;
}

export interface FactPayload {
  status?: string;
  reason?: string;
  as_of?: string | null;
  symbols?: string[];
  dropped_symbols?: string[];
  factor?: string;
  factor_label?: string;
  horizon_days?: number;
  buckets?: number;
  samples?: number;
  factors?: FactorRow[];
  ic_series?: IcPoint[];
  quantiles?: QuantilesPayload;
  exposure?: ExposurePayload;
  snapshot?: SnapshotRow[];
  [key: string]: unknown;
}

const DASH = "—";

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function fmt(value: number | null, digits = 3): string {
  return value == null ? DASH : value.toFixed(digits);
}

function fmtPct(value: number | null, digits = 2): string {
  return value == null ? DASH : `${(value * 100).toFixed(digits)}%`;
}

function fmtP(value: number | null): string {
  if (value == null) return DASH;
  return value < 0.001 ? "<0.001" : value.toFixed(3);
}

/**
 * Regression coefficients and standard errors span orders of magnitude (a daily
 * intercept is about 1e-4). Fixed three decimals would print such a value as
 * "0.000", which reads as zero, so small magnitudes switch to scientific notation.
 */
export function fmtCoef(value: number | null): string {
  if (value == null) return DASH;
  const abs = Math.abs(value);
  if (abs !== 0 && abs < 0.01) return value.toExponential(2);
  return value.toFixed(3);
}

/** Samples in the trailing IC mean. Non-overlapping samples, so 12 is about a year at a 21-day horizon. */
export const IC_ROLLING_WINDOW = 12;

/**
 * Trailing mean over the last `window` finite values. A position with fewer
 * than half the window observed is a gap (null), never a mean of one or two
 * values presented as a trend.
 */
export function rollingMean(
  values: Array<number | null>,
  window: number,
): Array<number | null> {
  const minimum = Math.ceil(window / 2);
  return values.map((_, i) => {
    const seen = values
      .slice(Math.max(0, i - window + 1), i + 1)
      .filter((v): v is number => v != null && Number.isFinite(v));
    if (seen.length < minimum) return null;
    return seen.reduce((sum, v) => sum + v, 0) / seen.length;
  });
}

function parseUniverse(text: string): string[] {
  const seen = new Set<string>();
  for (const raw of text.split(/[,\s;]+/)) {
    const sym = raw.trim().toUpperCase();
    if (sym) seen.add(sym);
  }
  return [...seen];
}

function asArray<T>(value: T[] | undefined | null): T[] {
  return Array.isArray(value) ? value : [];
}

function StatCell({
  stat,
  field,
}: {
  stat: FactStat | null;
  field: "mean" | "icir" | "t_stat" | "p_value" | "positive_rate";
}) {
  if (!stat) return <span>{DASH}</span>;
  const value = stat[field];
  if (field === "p_value") return <span>{fmtP(value)}</span>;
  if (field === "positive_rate") return <span>{fmtPct(value, 0)}</span>;
  return <span>{fmt(value)}</span>;
}

export function FactorLabPane({ code }: FunctionPaneProps) {
  const [universeText, setUniverseText] = usePersistentString(
    "showme.fact.universe",
    DEFAULT_UNIVERSE,
  );
  const [factor, setFactor] = usePersistentOption<FactorKey>(
    "showme.fact.factor",
    FACTOR_OPTIONS,
    "momentum",
  );
  const [horizon, setHorizon] = usePersistentOption<HorizonDays>(
    "showme.fact.horizon",
    HORIZON_OPTIONS,
    21,
  );
  const [tab, setTab] = useState<TabId>("factors");

  const symbols = useMemo(() => parseUniverse(universeText), [universeText]);
  const params = useMemo(
    () => ({ symbols, factor, horizon, buckets: 5, days: 1460 }),
    [symbols, factor, horizon],
  );
  const { state, data, error, refetch } = useFunction<FactPayload>({ code, params });
  const payload = data?.data;
  const status = typeof payload?.status === "string" ? payload.status : null;
  const warnings = asArray<string>(data?.warnings as string[] | undefined);
  const asOf = typeof payload?.as_of === "string" ? payload.as_of : null;
  const source = "yfinance daily closes";

  const factors = asArray<FactorRow>(payload?.factors);
  const snapshot = asArray<SnapshotRow>(payload?.snapshot);
  const icSeries = asArray<IcPoint>(payload?.ic_series);
  const quantiles = payload?.quantiles;
  const exposure = payload?.exposure;
  const hasResult = status === "ok" || status === "partial";

  const tsSeries: TsSeries[] = useMemo(() => {
    const times = icSeries.map((p) => (p.date ? Date.parse(p.date) : NaN));
    const pearson = icSeries.map((p) => num(p.ic));
    const rank = icSeries.map((p) => num(p.rank_ic));
    const build = (values: Array<number | null>) =>
      times
        .map((t, i) => ({ t, v: values[i] ?? null }))
        .filter((pt) => Number.isFinite(pt.t));
    return [
      { id: "ic", label: "Pearson IC", points: build(pearson) },
      { id: "rank_ic", label: "Rank IC", points: build(rank), dashed: true },
      {
        id: "ic_rolling",
        label: `Rolling mean (${IC_ROLLING_WINDOW})`,
        points: build(rollingMean(pearson, IC_ROLLING_WINDOW)),
      },
    ];
  }, [icSeries]);

  const bucketRows = asArray<QuantileBucket>(quantiles?.bucket_rows);
  const bucketSeries: BarSeries[] = useMemo(
    () => [
      {
        id: "mean_return",
        label: "Mean forward return",
        values: bucketRows.map((r) => num(r.mean_return)),
      },
    ],
    [bucketRows],
  );

  const exposureRows = asArray<ExposureCoefficient>(exposure?.coefficients).filter(
    (c) => c.name !== "const",
  );
  const exposureSeries: BarSeries[] = useMemo(
    () => [
      {
        id: "coef",
        label: "OLS coefficient",
        values: exposureRows.map((c) => num(c.coef)),
      },
    ],
    [exposureRows],
  );

  const residualSeries: TsSeries[] = useMemo(
    () => [
      {
        id: "residual",
        label: "Residual",
        points: asArray<{ date: string | null; value: number | null }>(exposure?.residuals)
          .map((p) => ({ t: p.date ? Date.parse(p.date) : NaN, v: num(p.value) }))
          .filter((pt) => Number.isFinite(pt.t)),
      },
    ],
    [exposure],
  );

  const factorColumns: DataGridColumn<FactorRow>[] = [
    { key: "label", header: "Factor", width: "22%", render: (r) => r.label },
    {
      key: "avail",
      header: "Status",
      width: "24%",
      render: (r) =>
        r.available ? (
          r.static ? "snapshot" : "live"
        ) : (
          <span style={{ whiteSpace: "normal", lineHeight: 1.3 }}>{r.reason ?? "unavailable"}</span>
        ),
    },
    {
      key: "ic_mean",
      header: "IC mean",
      align: "right",
      numeric: true,
      render: (r) => <StatCell stat={r.ic} field="mean" />,
    },
    {
      key: "icir",
      header: "ICIR",
      align: "right",
      numeric: true,
      render: (r) => <StatCell stat={r.ic} field="icir" />,
    },
    {
      key: "t",
      header: "t-stat",
      align: "right",
      numeric: true,
      render: (r) => <StatCell stat={r.ic} field="t_stat" />,
    },
    {
      key: "p",
      header: "p-value",
      align: "right",
      numeric: true,
      render: (r) => <StatCell stat={r.ic} field="p_value" />,
    },
    {
      key: "rank",
      header: "Rank IC",
      align: "right",
      numeric: true,
      render: (r) => <StatCell stat={r.rank_ic} field="mean" />,
    },
    {
      key: "pos",
      header: "IC > 0",
      align: "right",
      numeric: true,
      render: (r) => <StatCell stat={r.ic} field="positive_rate" />,
    },
    {
      key: "n",
      header: "Dates",
      align: "right",
      numeric: true,
      render: (r) => r.ic?.n ?? DASH,
    },
    {
      key: "names",
      header: "Names (median)",
      align: "right",
      numeric: true,
      render: (r) => fmt(r.names_median, 0),
    },
  ];

  const snapshotColumns: DataGridColumn<SnapshotRow>[] = [
    { key: "symbol", header: "Symbol", render: (r) => r.symbol },
    {
      key: "momentum",
      header: "Momentum",
      align: "right",
      numeric: true,
      render: (r) => fmtPct(num(r.momentum)),
    },
    {
      key: "low_vol",
      header: "Low-vol score",
      align: "right",
      numeric: true,
      render: (r) => fmt(num(r.low_vol)),
    },
    {
      key: "value",
      header: "Book-to-market",
      align: "right",
      numeric: true,
      render: (r) => fmt(num(r.value)),
    },
    {
      key: "size",
      header: "Size score",
      align: "right",
      numeric: true,
      render: (r) => fmt(num(r.size)),
    },
  ];

  const bucketColumns: DataGridColumn<QuantileBucket>[] = [
    { key: "bucket", header: "Bucket", render: (r) => `${r.bucket} (${r.label})` },
    {
      key: "mean",
      header: "Mean fwd return",
      align: "right",
      numeric: true,
      render: (r) => fmtPct(num(r.mean_return)),
    },
    {
      key: "periods",
      header: "Periods",
      align: "right",
      numeric: true,
      render: (r) => r.periods,
    },
    {
      key: "avg",
      header: "Avg names",
      align: "right",
      numeric: true,
      render: (r) => fmt(num(r.avg_names), 1),
    },
  ];

  const coefColumns: DataGridColumn<ExposureCoefficient>[] = [
    { key: "name", header: "Regressor", render: (r) => r.name },
    {
      key: "coef",
      header: "Coef.",
      align: "right",
      numeric: true,
      render: (r) => fmtCoef(num(r.coef)),
    },
    {
      key: "se",
      header: "Std. err.",
      align: "right",
      numeric: true,
      render: (r) => fmtCoef(num(r.se)),
    },
    {
      key: "t",
      header: "t-stat",
      align: "right",
      numeric: true,
      render: (r) => fmt(num(r.t_stat), 2),
    },
    {
      key: "p",
      header: "p-value",
      align: "right",
      numeric: true,
      render: (r) => fmtP(num(r.p_value)),
    },
    {
      key: "ci",
      header: "95% CI",
      align: "right",
      render: (r) =>
        num(r.ci_low) == null || num(r.ci_high) == null
          ? DASH
          : `${fmtCoef(num(r.ci_low))} to ${fmtCoef(num(r.ci_high))}`,
    },
  ];

  const selectedFactor = factors.find((f) => f.key === factor);
  const noteText =
    `Source: ${source}. As of ${asOf ?? DASH}. Samples every ${horizon} trading days (non-overlapping). ` +
    "Value and size use one current fundamentals snapshot (look-ahead biased); quality is not estimated.";

  return (
    <Pane>
      <PaneHeader
        code={code.toUpperCase()}
        title="Factor Lab"
        subtitle="Cross-sectional factor IC, quantile spread and OLS exposure"
      />
      <PaneBody>
        <FunctionControlGroup>
          <label
            className="fn-field"
            style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 260 }}
          >
            <span style={{ color: "var(--text-mute)", fontSize: 12 }}>
              Universe (at least five symbols)
            </span>
            <input
              aria-label="Universe symbols"
              type="text"
              value={universeText}
              onChange={(event) => setUniverseText(event.target.value)}
              spellCheck={false}
              style={{ fontVariantNumeric: "tabular-nums" }}
            />
          </label>
          <SegmentedControl
            label="Factor"
            value={factor}
            options={FACTOR_OPTIONS.map((key) => ({
              value: key,
              label: key.replace("_", " "),
            }))}
            onChange={setFactor}
          />
          <SegmentedControl
            label="Horizon"
            value={horizon}
            options={HORIZON_OPTIONS.map((days) => ({ value: days, label: `${days}d` }))}
            onChange={setHorizon}
          />
          <LoadStatePill state={state} status={status} />
        </FunctionControlGroup>

        {state === "error" ? (
          <Empty
            title="Factor Lab could not be computed"
            body={error?.message ?? "The request failed. Try again in a moment."}
            icon="!"
            action={
              <button type="button" className="btn" onClick={refetch}>
                Retry
              </button>
            }
          />
        ) : null}

        {state !== "error" && status === "input_error" ? (
          <Empty
            title="Check the inputs"
            body={payload?.reason ?? `Enter at least ${MIN_NAMES} symbols.`}
            icon="?"
          />
        ) : null}

        {state !== "error" && status === "provider_unavailable" ? (
          <Empty
            title="Price data unavailable"
            body={payload?.reason ?? "No factor values were computed."}
            icon="!"
          />
        ) : null}

        {warnings.length > 0 ? (
          <ul
            aria-label="Warnings"
            style={{
              margin: "8px 0",
              paddingLeft: 18,
              color: "var(--text-mute)",
              fontSize: 12,
            }}
          >
            {warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        ) : null}

        {(state === "loading" || state === "idle") && !payload ? (
          <p
            role="status"
            aria-busy="true"
            style={{ color: "var(--text-mute)", fontSize: 12 }}
          >
            Computing factor metrics from daily closes.
          </p>
        ) : null}

        {hasResult ? (
          <>
            <Tabs
              ariaLabel="Factor Lab views"
              variant="underline"
              items={TABS.map((t) => ({ id: t.id, label: t.label }))}
              active={tab}
              onChange={(id) => setTab(id as TabId)}
            />

            {tab === "factors" ? (
              <section aria-label="Factor summary" style={{ display: "grid", gap: 16 }}>
                <DataGrid
                  ariaLabel="Factor information coefficients"
                  columns={factorColumns}
                  rows={factors}
                  rowKey={(r) => r.key}
                  empty={DASH}
                />
                <DataGrid
                  ariaLabel="Current factor snapshot"
                  columns={snapshotColumns}
                  rows={snapshot}
                  rowKey={(r) => r.symbol}
                  empty="No snapshot"
                />
              </section>
            ) : null}

            {tab === "ic" ? (
              <TimeSeriesChart
                title={`${payload?.factor_label ?? factor} information coefficient`}
                subtitle={`Per sampled date, ${horizon}-day forward return`}
                series={tsSeries}
                refLines={[{ value: 0, label: "0" }]}
                hidePresets
                hideValueModes
                height={300}
                source={source}
                asOf={asOf}
                note={
                  selectedFactor?.available
                    ? undefined
                    : (selectedFactor?.reason ?? undefined)
                }
                exportName="fact-ic"
                emptyText={selectedFactor?.reason ?? "No IC series for this factor."}
              />
            ) : null}

            {tab === "quantiles" ? (
              quantiles?.status === "unavailable" ? (
                <Empty
                  title="Quantiles unavailable"
                  body={quantiles.reason ?? DASH}
                  icon="!"
                />
              ) : (
                <section style={{ display: "grid", gap: 16 }}>
                  <BarChart
                    title={`${payload?.factor_label ?? factor}: mean forward return by bucket`}
                    subtitle={`Spread (top minus bottom): ${fmtPct(num(quantiles?.spread?.mean ?? null))}; monotonicity ${fmt(num(quantiles?.monotonicity ?? null), 2)}`}
                    categories={bucketRows.map((r) => r.bucket)}
                    series={bucketSeries}
                    valueFormat={{ suffix: "%", multiplier: 100, decimals: 2 }}
                    height={260}
                    source={source}
                    asOf={asOf}
                    exportName="fact-quantiles"
                    emptyText="No bucket returns for this factor."
                  />
                  <DataGrid
                    ariaLabel="Quantile bucket summary"
                    columns={bucketColumns}
                    rows={bucketRows}
                    rowKey={(r) => r.bucket}
                    empty={DASH}
                  />
                  <p style={{ color: "var(--text-mute)", fontSize: 12, margin: 0 }}>
                    Spread p-value {fmtP(num(quantiles?.spread?.p_value ?? null))} over{" "}
                    {quantiles?.spread?.n ?? DASH} dates. Bucket 1 holds the lowest signal.
                  </p>
                </section>
              )
            ) : null}

            {tab === "exposure" ? (
              exposure?.status === "ok" ? (
                <section style={{ display: "grid", gap: 16 }}>
                  <BarChart
                    title={`${exposure.target ?? DASH} exposure to regressor ETFs`}
                    subtitle={`R² ${fmt(num(exposure.r2 ?? null), 3)}, adjusted R² ${fmt(num(exposure.adj_r2 ?? null), 3)}, n = ${exposure.n ?? DASH}`}
                    categories={exposureRows.map((c) => c.name)}
                    series={exposureSeries}
                    height={240}
                    source={source}
                    asOf={asOf}
                    exportName="fact-exposure"
                  />
                  <DataGrid
                    ariaLabel="OLS coefficient table"
                    columns={coefColumns}
                    rows={exposureRows}
                    rowKey={(r) => r.name}
                    empty={DASH}
                  />
                  <TimeSeriesChart
                    title="Regression residuals"
                    subtitle="Target daily return minus the fitted regressor return"
                    series={residualSeries}
                    refLines={[{ value: 0, label: "0" }]}
                    hidePresets
                    hideValueModes
                    height={200}
                    source={source}
                    asOf={asOf}
                    exportName="fact-residuals"
                    emptyText="No residuals for this regression."
                  />
                  <p style={{ color: "var(--text-mute)", fontSize: 12, margin: 0 }}>
                    Standard errors:{" "}
                    {exposure.cov_type === "newey_west"
                      ? `Newey-West, ${exposure.hac_lags} lags`
                      : "classical"}
                    . p-values use the Student-t distribution with {exposure.dof ?? DASH}{" "}
                    degrees of freedom.
                  </p>
                </section>
              ) : (
                <Empty
                  title="Exposure unavailable"
                  body={exposure?.reason ?? DASH}
                  icon="!"
                />
              )
            ) : null}
          </>
        ) : null}
      </PaneBody>
      <footer style={{ color: "var(--text-mute)", fontSize: 12, padding: "8px 16px" }}>
        {noteText}
      </footer>
    </Pane>
  );
}

export default FactorLabPane;
