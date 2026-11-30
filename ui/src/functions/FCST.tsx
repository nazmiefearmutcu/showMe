/**
 * FCST — Forecast Lab.
 *
 * Four tabs over one real series, each with its own request:
 *   Forecast  model output (ARIMA / Holt-Winters / baselines), 80% and 95%
 *             bands, a seeded bootstrap fan, and a rolling-origin scorecard.
 *   Decompose classical trend / seasonal / residual with anomaly flags.
 *   Tests     ADF + KPSS verdict, correlogram with suggested order,
 *             Ljung-Box, Jarque-Bera, Granger and distribution fits.
 *   Risk      parametric, historical, Monte Carlo VaR and CVaR side by side,
 *             plus realised returns over nine dated stress windows.
 *
 * Honesty: every number comes from the backend payload. A missing value shows
 * as an em dash. Each non-ok status shows its reason verbatim. Baseline models
 * never display intervals. The source and as-of date are always visible.
 * There is no refresh button: the function is live under the app's policy.
 */
import { useEffect, useId, useState, type CSSProperties, type ReactNode } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
  StatCard,
  Tabs,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { defaultSymbolForFunction } from "@/lib/symbols";
import { formatMissing } from "@/lib/format";
import {
  BarChart,
  TimeSeriesChart,
  formatPct,
  Histogram,
  type BarSeries,
  type TsMarker,
  type TsSeries,
} from "@/viz";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

/* ── payload shapes (all optional: the backend omits what it cannot compute) ── */

interface SeriesMeta {
  label?: string;
  target?: string;
  n?: number;
  first_date?: string;
  last_date?: string;
  as_of?: string;
  source?: string;
  window?: number;
  scope?: string;
}

interface Pt {
  date: string;
  value: number | null;
}

interface ScoreRow {
  model: string;
  status?: string;
  origins?: number;
  mae?: number | null;
  rmse?: number | null;
  mase?: number | null;
  smape?: number | null;
  bias?: number | null;
  coverage80?: number | null;
  beats_baseline?: boolean | null;
  rank?: number;
}

interface ForecastBlock {
  dates?: string[];
  mean?: (number | null)[];
  lo80?: (number | null)[];
  hi80?: (number | null)[];
  lo95?: (number | null)[];
  hi95?: (number | null)[];
  fan?: Record<string, (number | null)[]>;
  fan_seed?: number;
  fan_paths?: number;
}

interface ForecastData {
  status?: string;
  reason?: string;
  series?: SeriesMeta;
  history?: Pt[];
  fitted?: Pt[];
  model?: { requested?: string; chosen?: string; d?: number; season?: number };
  scorecard?: {
    rows?: ScoreRow[];
    horizon?: number;
    origins?: number;
    baseline?: string;
    best_model?: string | null;
  };
  forecast?: ForecastBlock;
  fit?: {
    order?: number[];
    aic?: number;
    sigma?: number;
    n_used?: number;
    calibration?: {
      empirical?: number | null;
      nominal?: number;
      n?: number;
      status?: string;
    };
  };
  model_note?: string;
  notes?: string[];
  assumptions?: Record<string, unknown>;
}

interface DecomposeData {
  status?: string;
  reason?: string;
  series?: SeriesMeta;
  period?: number;
  decomposition?: string;
  dates?: string[];
  observed?: (number | null)[];
  trend?: (number | null)[];
  seasonal?: (number | null)[];
  resid?: (number | null)[];
  anomalies?: {
    method?: string;
    basis?: string;
    threshold?: number;
    count?: number;
    flags?: { date: string; value: number; score: number | null }[];
  };
  caption?: string;
  method?: string;
}

interface TestStat {
  statistic?: number;
  critical?: Record<string, number>;
  p_value?: number | null;
  /** Set when the interpolated p-value sits outside the published table (KPSS). */
  p_truncated?: string | null;
  reject_5pct?: boolean;
  lags?: number;
  n_used?: number;
}

interface TestsData {
  status?: string;
  reason?: string;
  series?: SeriesMeta;
  tests?: {
    stationarity?: { adf?: TestStat; kpss?: TestStat; verdict?: string; error?: string };
    recommended_d?: { d: number | null };
    correlogram?: {
      acf?: (number | null)[];
      pacf?: (number | null)[];
      band?: number;
      acf_band?: (number | null)[];
      band_note?: string;
      n?: number;
      on_differenced_order?: number;
      suggested_order?: { p: number; q: number };
    };
    ljung_box?: {
      statistic?: number;
      p_value?: number;
      lags?: number;
      dof?: number;
      error?: string;
    };
    jarque_bera?: {
      statistic?: number;
      p_value?: number;
      skew?: number;
      excess_kurtosis?: number;
      error?: string;
    };
    return_sample?: (number | null)[];
    return_sample_n?: number;
    return_sample_percentiles?: Record<string, number | null> | null;
    moments?: {
      mean?: number;
      std?: number;
      skew?: number;
      excess_kurtosis?: number;
      percentiles?: Record<string, number>;
      error?: string;
    };
    distribution?: {
      n?: number;
      best_aic?: string;
      best_bic?: string;
      ks_note?: string;
      fits?: {
        name: string;
        aic: number;
        bic: number;
        ks_statistic: number;
        ks_p_value: number;
        rank_aic: number;
        rank_bic: number;
        params: Record<string, number>;
      }[];
      error?: string;
    };
    granger?: {
      status?: string;
      reason?: string;
      statistic?: number;
      p_value?: number;
      lag?: number;
      cause?: string;
      effect?: string;
      reject_5pct?: boolean;
    };
  };
}

interface RiskData {
  status?: string;
  reason?: string;
  series?: SeriesMeta;
  var?: {
    confidence: number;
    horizon: number;
    n: number;
    n_sims: number;
    seed: number;
    mc_model: string;
    mc_nu: number;
    parametric_var: number;
    historical_var: number;
    monte_carlo_var: number;
    historical_cvar: number;
    disagreement_ratio: number;
    disagreement: boolean;
    disagreement_threshold: number;
  };
  windows?: {
    id: string;
    label: string;
    start: string;
    end: string;
    basis: string;
    return: number | null;
    max_drawdown: number | null;
    status: string;
  }[];
  moments?: { skew?: number; excess_kurtosis?: number; std?: number } | null;
  positions?: { symbol: string; value: number; weight: number }[];
  series_basis?: string;
}

/* ── constants ─────────────────────────────────────────────────────── */

type Tab = "forecast" | "decompose" | "tests" | "risk";

const TAB_ITEMS: { id: Tab; label: string }[] = [
  { id: "forecast", label: "Forecast" },
  { id: "decompose", label: "Decompose" },
  { id: "tests", label: "Tests" },
  { id: "risk", label: "Risk" },
];
const TAB_IDS = TAB_ITEMS.map((t) => t.id);

const MODEL_OPTIONS = [
  { value: "auto", label: "Auto" },
  { value: "arima", label: "ARIMA" },
  { value: "holt_winters", label: "Holt-Winters" },
  { value: "naive", label: "Naive" },
  { value: "seasonal_naive", label: "Seasonal naive" },
  { value: "drift", label: "Drift" },
  { value: "linear", label: "Linear (lagged)" },
  { value: "ridge", label: "Ridge (lagged)" },
  { value: "lasso", label: "Lasso (lagged)" },
  { value: "elastic_net", label: "Elastic net (lagged)" },
  { value: "knn", label: "k-nearest neighbours (lagged)" },
] as const;
const MODEL_IDS = MODEL_OPTIONS.map((o) => o.value);

const HORIZON_OPTIONS = [
  { value: 10, label: "10" },
  { value: 30, label: "30" },
  { value: 60, label: "60" },
] as const;
const HORIZON_IDS = HORIZON_OPTIONS.map((o) => o.value);

const PERIOD_OPTIONS = [
  { value: 5, label: "5 (week)" },
  { value: 7, label: "7" },
  { value: 12, label: "12" },
  { value: 21, label: "21 (month)" },
] as const;
const PERIOD_IDS = PERIOD_OPTIONS.map((o) => o.value);

const ANOMALY_OPTIONS = [
  { value: "residual_mad", label: "Residual MAD" },
  { value: "zscore", label: "Z-score" },
  { value: "iqr", label: "IQR" },
  { value: "isolation_forest", label: "Isolation forest" },
] as const;
const ANOMALY_IDS = ANOMALY_OPTIONS.map((o) => o.value);

const CONFIDENCE_OPTIONS = [
  { value: 0.95, label: "95%" },
  { value: 0.99, label: "99%" },
] as const;
const CONFIDENCE_IDS = CONFIDENCE_OPTIONS.map((o) => o.value);

const VAR_HORIZON_OPTIONS = [
  { value: 1, label: "1d" },
  { value: 5, label: "5d" },
  { value: 10, label: "10d" },
  { value: 20, label: "20d" },
] as const;
const VAR_HORIZON_IDS = VAR_HORIZON_OPTIONS.map((o) => o.value);

const SCOPE_OPTIONS = [
  { value: "symbol", label: "Symbol" },
  { value: "portfolio", label: "Portfolio" },
] as const;
const SCOPE_IDS = SCOPE_OPTIONS.map((o) => o.value);

const LAG_OPTIONS = [
  { value: 1, label: "1" },
  { value: 2, label: "2" },
  { value: 5, label: "5" },
] as const;
const LAG_IDS = LAG_OPTIONS.map((o) => o.value);

const MODEL_LABEL: Record<string, string> = {
  arima: "ARIMA",
  holt_winters: "Holt-Winters",
  naive: "Naive",
  seasonal_naive: "Seasonal naive",
  drift: "Drift",
  linear: "Linear (lagged)",
  ridge: "Ridge (lagged)",
  lasso: "Lasso (lagged)",
  elastic_net: "Elastic net (lagged)",
  knn: "k-nearest neighbours (lagged)",
};

/* ── helpers ───────────────────────────────────────────────────────── */

/** Epoch milliseconds for a calendar date string (UTC midnight). */
function ms(date: string): number {
  return Date.parse(`${date}T00:00:00Z`);
}

function fmt(v: number | null | undefined, digits = 4): string {
  return typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : formatMissing;
}

function pct(v: number | null | undefined): string {
  return typeof v === "number" && Number.isFinite(v)
    ? formatPct(v, 2, false)
    : formatMissing;
}

function num(v: number | null | undefined, digits = 2): string {
  return typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : formatMissing;
}

function Caption({ children }: { children: ReactNode }) {
  return <p className="u-text-mute u-fs-12 u-mt-4">{children}</p>;
}

function sourceLine(meta: SeriesMeta | undefined): string | null {
  if (!meta) return null;
  return `${meta.source ?? "source unknown"} · as of ${meta.as_of ?? "—"}`;
}

function NotOk({ status, reason }: { status?: string; reason?: string }) {
  const title =
    status === "provider_unavailable"
      ? "Data unavailable"
      : status === "insufficient_history"
        ? "Not enough history"
        : status === "input_required"
          ? "Input needed"
          : status === "input_error"
            ? "Invalid input"
            : "No result";
  return (
    <Empty
      title={title}
      body={reason ?? "The backend returned no result for this request."}
      icon="∅"
    />
  );
}

/* ── pane ──────────────────────────────────────────────────────────── */

export function FCSTPane({ code, symbol }: FunctionPaneProps) {
  const [tab, setTab] = useState<Tab>("forecast");
  const [model, setModel] = usePersistentOption<string>(
    "showme.fcst.model",
    MODEL_IDS,
    "auto",
  );
  const [horizon, setHorizon] = usePersistentOption<number>(
    "showme.fcst.horizon",
    HORIZON_IDS,
    30,
  );
  const [period, setPeriod] = usePersistentOption<number>(
    "showme.fcst.period",
    PERIOD_IDS,
    5,
  );
  const [anomaly, setAnomaly] = usePersistentOption<string>(
    "showme.fcst.anomaly",
    ANOMALY_IDS,
    "residual_mad",
  );
  const [threshold, setThreshold] = useState<number | null>(null);
  const [confidence, setConfidence] = usePersistentOption<number>(
    "showme.fcst.confidence",
    CONFIDENCE_IDS,
    0.99,
  );
  const [varHorizon, setVarHorizon] = usePersistentOption<number>(
    "showme.fcst.var_horizon",
    VAR_HORIZON_IDS,
    1,
  );
  const [scope, setScope] = usePersistentOption<string>(
    "showme.fcst.scope",
    SCOPE_IDS,
    "symbol",
  );
  const [lag, setLag] = usePersistentOption<number>("showme.fcst.granger_lag", LAG_IDS, 2);
  const [grangerDraft, setGrangerDraft] = useState("");
  const [granger, setGranger] = useState("");

  const effectiveSymbol =
    symbol || defaultSymbolForFunction(code, ["EQUITY", "ETF", "INDEX"]);
  const portfolio = scope === "portfolio";
  const hasTarget = !!effectiveSymbol || portfolio;

  const forecastReq = useFunction<ForecastData>({
    code,
    symbol: effectiveSymbol,
    params: { view: "forecast", model, horizon, season: 5, target: "level" },
    enabled: tab === "forecast" && !!effectiveSymbol,
  });
  const decomposeReq = useFunction<DecomposeData>({
    code,
    symbol: effectiveSymbol,
    params: {
      view: "decompose",
      period,
      anomaly_method: anomaly,
      anomaly_threshold: threshold ?? undefined,
      decompose_method: "stl",
      target: "level",
    },
    enabled: tab === "decompose" && !!effectiveSymbol,
  });
  const testsReq = useFunction<TestsData>({
    code,
    symbol: effectiveSymbol,
    params: { view: "tests", granger_with: granger || undefined, granger_lag: lag },
    enabled: tab === "tests" && !!effectiveSymbol,
  });
  const riskReq = useFunction<RiskData>({
    code,
    symbol: effectiveSymbol,
    params: {
      view: "risk",
      scope,
      confidence,
      horizon_days: varHorizon,
      n_sims: 20000,
      seed: 42,
    },
    enabled: tab === "risk" && hasTarget,
  });
  // The Tests tab draws VaR and ES on the daily-return histogram, so it always asks for the
  // 1-day basis, whatever horizon the risk tab shows.
  const dailyRiskReq = useFunction<RiskData>({
    code,
    symbol: effectiveSymbol,
    params: {
      view: "risk",
      scope,
      confidence,
      horizon_days: 1,
      n_sims: 20000,
      seed: 42,
    },
    enabled: tab === "tests" && hasTarget,
  });

  const activeReq =
    tab === "forecast"
      ? forecastReq
      : tab === "decompose"
        ? decomposeReq
        : tab === "tests"
          ? testsReq
          : riskReq;
  const footerSource = sourceLine(
    (activeReq.data?.data as { series?: SeriesMeta } | undefined)?.series,
  );

  return (
    <Pane>
      <PaneHeader
        code={code}
        title="Forecast Lab"
        subtitle="ARIMA and Holt-Winters against naive baselines, decomposition, tests and VaR on real history"
        trailing={
          <LoadStatePill state={activeReq.state} status={activeReq.data?.data?.status} />
        }
      />
      <div className="u-px-12 u-pt-8">
        <Tabs
          items={TAB_ITEMS}
          active={tab}
          onChange={(id) => {
            if ((TAB_IDS as string[]).includes(id)) setTab(id as Tab);
          }}
          ariaLabel="Forecast Lab views"
        />
      </div>
      <PaneBody>
        {!hasTarget ? (
          <Empty
            title="Pick a symbol"
            body="FCST needs a series: a symbol, a FRED id, or a portfolio for risk."
            icon="⌖"
          />
        ) : tab === "forecast" ? (
          <ForecastTab
            req={forecastReq}
            model={model}
            setModel={setModel}
            horizon={horizon}
            setHorizon={setHorizon}
          />
        ) : tab === "decompose" ? (
          <DecomposeTab
            req={decomposeReq}
            period={period}
            setPeriod={setPeriod}
            anomaly={anomaly}
            setAnomaly={(v) => {
              setAnomaly(v);
              setThreshold(null);
            }}
            threshold={threshold}
            setThreshold={setThreshold}
          />
        ) : tab === "tests" ? (
          <TestsTab
            req={testsReq}
            risk={dailyRiskReq}
            draft={grangerDraft}
            setDraft={setGrangerDraft}
            onApply={() => setGranger(grangerDraft.trim().toUpperCase())}
            lag={lag}
            setLag={setLag}
            granger={granger}
          />
        ) : (
          <RiskTab
            req={riskReq}
            portfolio={portfolio}
            scope={scope}
            setScope={setScope}
            confidence={confidence}
            setConfidence={setConfidence}
            varHorizon={varHorizon}
            setVarHorizon={setVarHorizon}
          />
        )}
      </PaneBody>
      <PaneFooter>
        <span className="u-text-mute u-fs-12">
          {footerSource ?? "Source and as-of appear once data loads."}
        </span>
      </PaneFooter>
    </Pane>
  );
}

/* ── shared loading gate ───────────────────────────────────────────── */

interface Req<T> {
  state: string;
  data?: { data?: T; warnings?: string[] };
  error?: Error | { message?: string };
  refetch: () => void;
}

function gate<T extends { status?: string; reason?: string }>(
  req: Req<T>,
): { node: ReactNode; payload: T | undefined } {
  const payload = req.data?.data;
  if (req.state === "idle" || req.state === "loading") {
    return {
      node: (
        <div className="u-grid-gap-8">
          <Skeleton height={56} />
          <Skeleton height={260} />
        </div>
      ),
      payload: undefined,
    };
  }
  if (req.state === "error") {
    return {
      node: (
        <Empty
          title="Function error"
          body={req.error?.message ?? "—"}
          icon="!"
          action={
            <button className="btn" onClick={req.refetch}>
              Retry
            </button>
          }
        />
      ),
      payload: undefined,
    };
  }
  if (!payload)
    return {
      node: (
        <Empty title="No data" body="The backend returned an empty payload." icon="∅" />
      ),
      payload: undefined,
    };
  if (payload.status !== "ok")
    return {
      node: <NotOk status={payload.status} reason={payload.reason} />,
      payload: undefined,
    };
  return { node: null, payload };
}

/* ── forecast ──────────────────────────────────────────────────────── */

function ForecastTab({
  req,
  model,
  setModel,
  horizon,
  setHorizon,
}: {
  req: Req<ForecastData>;
  model: string;
  setModel: (v: string) => void;
  horizon: number;
  setHorizon: (v: number) => void;
}) {
  const { node, payload } = gate(req);
  const controls = (
    <FunctionControlGroup>
      <SegmentedControl
        label="Model"
        value={model}
        options={MODEL_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
        onChange={setModel}
      />
      <SegmentedControl
        label="Horizon in business days"
        value={horizon}
        options={HORIZON_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
        onChange={setHorizon}
      />
    </FunctionControlGroup>
  );
  if (!payload) {
    return (
      <div className="u-grid-gap-8">
        {controls}
        {node}
      </div>
    );
  }

  const meta = payload.series;
  const chosen = payload.model?.chosen ?? "—";
  const fc = payload.forecast ?? {};
  const fitted = payload.fitted ?? [];
  const history = payload.history ?? [];
  const series: TsSeries[] = [
    {
      id: "actual",
      label: "Actual",
      points: history.map((p) => ({ t: ms(p.date), v: p.value })),
    },
  ];
  if (fitted.length) {
    series.push({
      id: "fitted",
      label: "Fitted",
      dashed: true,
      points: fitted.map((p) => ({ t: ms(p.date), v: p.value })),
    });
  }
  const fDates = fc.dates ?? [];
  if (fDates.length) {
    const at = (arr: (number | null)[] | undefined) =>
      (arr ?? []).map((v, i) => ({ t: ms(fDates[i] ?? ""), v: v ?? null }));
    series.push({
      id: "forecast",
      label: `Forecast (${MODEL_LABEL[chosen] ?? chosen})`,
      points: at(fc.mean),
    });
    if (fc.lo80 && fc.hi80) {
      series.push({
        id: "lo80",
        label: "80% low",
        dashed: true,
        width: 1,
        points: at(fc.lo80),
      });
      series.push({
        id: "hi80",
        label: "80% high",
        dashed: true,
        width: 1,
        points: at(fc.hi80),
      });
    }
    if (fc.lo95 && fc.hi95) {
      series.push({ id: "lo95", label: "95% low", dashed: true, width: 1, hidden: true, points: at(fc.lo95) });
      series.push({ id: "hi95", label: "95% high", dashed: true, width: 1, hidden: true, points: at(fc.hi95) });
    }
    if (fc.fan?.p10 && fc.fan?.p90) {
      // Seeded bootstrap fan: the 10 to 90 and 25 to 75 percent bands are shaded (on by default),
      // with the median line. Each band is the upper edge shaded down to its partner edge.
      series.push({ id: "p10", label: "Fan 10%", dashed: true, width: 1, points: at(fc.fan.p10) });
      series.push({ id: "p90", label: "Fan 90%", dashed: true, width: 1, fillTo: "p10", points: at(fc.fan.p90) });
      if (fc.fan.p25 && fc.fan.p75) {
        series.push({ id: "p25", label: "Fan 25%", dashed: true, width: 1, points: at(fc.fan.p25) });
        series.push({ id: "p75", label: "Fan 75%", dashed: true, width: 1, fillTo: "p25", points: at(fc.fan.p75) });
      }
      if (fc.fan.p50) {
        series.push({ id: "p50", label: "Fan median", width: 1.5, points: at(fc.fan.p50) });
      }
    }
  }
  const cal = payload.fit?.calibration;
  const card = payload.scorecard;
  const scoreRows = (card?.rows ?? [])
    .filter((r) => r.status === "ok")
    .sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99));
  const scoreCols: DataGridColumn<ScoreRow>[] = [
    {
      key: "model",
      header: "Model",
      render: (r) => (
        <span>
          {MODEL_LABEL[r.model] ?? r.model}
          {r.model === card?.best_model ? " · best" : ""}
        </span>
      ),
    },
    {
      key: "origins",
      header: "Origins",
      align: "right",
      numeric: true,
      render: (r) => String(r.origins ?? formatMissing),
    },
    { key: "mae", header: "MAE", align: "right", numeric: true, render: (r) => fmt(r.mae) },
    {
      key: "rmse",
      header: "RMSE",
      align: "right",
      numeric: true,
      render: (r) => fmt(r.rmse),
    },
    {
      key: "mase",
      header: "MASE",
      align: "right",
      numeric: true,
      render: (r) => num(r.mase, 3),
    },
    {
      key: "smape",
      header: "sMAPE %",
      align: "right",
      numeric: true,
      render: (r) => num(r.smape, 2),
    },
    {
      key: "bias",
      header: "Bias",
      align: "right",
      numeric: true,
      render: (r) => fmt(r.bias),
    },
    {
      key: "coverage80",
      header: "Cover 80%",
      align: "right",
      numeric: true,
      render: (r) => (r.coverage80 == null ? formatMissing : pct(r.coverage80)),
    },
    {
      key: "beats",
      header: "vs baseline",
      render: (r) =>
        r.beats_baseline == null ? (
          <span className="u-text-mute">
            {r.model === card?.baseline ? "baseline" : formatMissing}
          </span>
        ) : r.beats_baseline ? (
          <Pill tone="positive">beats</Pill>
        ) : (
          <Pill tone="negative">loses</Pill>
        ),
    },
  ];
  const isBaseline =
    chosen === "naive" || chosen === "seasonal_naive" || chosen === "drift";
  return (
    <div className="u-grid-gap-8">
      {controls}
      <TimeSeriesChart
        series={series}
        height={300}
        note={
          fc.fan
            ? `Fan bands: seeded residual bootstrap, seed ${String(fc.fan_seed ?? formatMissing)}, ${String(
                fc.fan_paths ?? formatMissing,
              )} paths. Bands are the 10 to 90 and 25 to 75 percent quantiles.`
            : undefined
        }
        title={`${meta?.label ?? ""} · ${MODEL_LABEL[chosen] ?? chosen}`}
        subtitle={
          payload.model
            ? `d=${payload.model.d ?? formatMissing} · season ${payload.model.season ?? formatMissing} · ${isBaseline ? "baseline, no interval" : "model output"}`
            : undefined
        }
        source={meta?.source ?? null}
        asOf={meta?.as_of ?? null}
        hidePresets
        hideValueModes
        exportName={`fcst-forecast-${meta?.label ?? "series"}`}
      />
      <div
        className="u-grid-gap-8"
        style={{ gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))" }}
      >
        <StatCard label="Model" value={MODEL_LABEL[chosen] ?? chosen} />
        <StatCard
          label="ARIMA order"
          value={payload.fit?.order ? `(${payload.fit.order.join(", ")})` : formatMissing}
        />
        <StatCard label="AIC" value={num(payload.fit?.aic, 1)} />
        <StatCard
          label="Cover 80% (in sample)"
          value={cal?.empirical == null ? formatMissing : pct(cal.empirical)}
          caption={
            cal?.empirical == null
              ? "not available for this model"
              : `nominal 80% · last ${cal?.n ?? formatMissing} points`
          }
        />
      </div>
      {scoreRows.length > 0 ? (
        <DataGrid<ScoreRow>
          ariaLabel="Forecast backtest scorecard"
          columns={scoreCols}
          rows={scoreRows}
          rowKey={(r) => r.model}
          density="compact"
        />
      ) : (
        <Empty
          title="No backtest"
          body="No model could be scored on this series."
          icon="∅"
        />
      )}
      <Caption>
        Scorecard: rolling-origin out-of-sample errors pooled over{" "}
        {card?.origins ?? formatMissing} origins at {card?.horizon ?? formatMissing} steps;
        baseline {MODEL_LABEL[card?.baseline ?? ""] ?? card?.baseline ?? formatMissing}.
        {payload.model_note ? ` ${payload.model_note}` : ""}
      </Caption>
      {(payload.notes ?? []).map((n) => (
        <Caption key={n}>{n}</Caption>
      ))}
    </div>
  );
}

/* ── decomposition ─────────────────────────────────────────────────── */

/** Same label style as the shared segmented controls (not exported from there). */
const controlLabelStyle: CSSProperties = {
  padding: "0 5px",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.06em",
  whiteSpace: "nowrap",
};

/** Threshold slider ranges per anomaly method; `fallback` is the backend default. */
const THRESHOLD_RANGE: Record<
  string,
  { min: number; max: number; step: number; fallback: number; decimals: number; label: string }
> = {
  residual_mad: { min: 2, max: 6, step: 0.1, fallback: 3.5, decimals: 1, label: "robust z" },
  zscore: { min: 1.5, max: 5, step: 0.1, fallback: 3, decimals: 1, label: "z-score" },
  iqr: { min: 1, max: 4, step: 0.1, fallback: 1.5, decimals: 1, label: "IQR multiplier" },
  isolation_forest: {
    min: 0.5,
    max: 0.8,
    step: 0.01,
    fallback: 0.6,
    decimals: 2,
    label: "isolation score",
  },
};

/** Quiet period after the last slider move before the anomaly view is re-requested. */
const THRESHOLD_DEBOUNCE_MS = 350;

function ThresholdControl({
  method,
  value,
  onChange,
}: {
  method: string;
  value: number | null;
  onChange: (v: number | null) => void;
}) {
  const id = useId();
  const spec = THRESHOLD_RANGE[method] ?? THRESHOLD_RANGE.residual_mad;
  // The slider moves a local draft; the server is asked once the drag settles, so
  // a drag does not run the decomposition once per step.
  const [draft, setDraft] = useState<number | null>(value);
  useEffect(() => {
    setDraft(value);
  }, [value]);
  useEffect(() => {
    if (draft === value) return undefined;
    const timer = window.setTimeout(() => onChange(draft), THRESHOLD_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [draft, value, onChange]);
  const current = draft ?? spec.fallback;
  return (
    <div className="fn-segmented" style={{ alignItems: "center" }}>
      <label htmlFor={id} style={controlLabelStyle}>
        Threshold ({spec.label})
      </label>
      <input
        id={id}
        type="range"
        min={spec.min}
        max={spec.max}
        step={spec.step}
        value={current}
        aria-label="Anomaly threshold"
        onChange={(e) => setDraft(Number(e.target.value))}
        style={{ width: 160 }}
      />
      <output htmlFor={id} aria-live="polite" style={{ fontVariantNumeric: "tabular-nums" }}>
        {current.toFixed(spec.decimals)}
      </output>
      {draft !== null ? (
        <button
          type="button"
          onClick={() => {
            setDraft(null);
            onChange(null);
          }}
          style={{
            background: "transparent",
            border: "1px solid var(--border-subtle)",
            borderRadius: 4,
            color: "var(--text-mute)",
            padding: "2px 8px",
            cursor: "pointer",
          }}
        >
          Default {spec.fallback.toFixed(spec.decimals)}
        </button>
      ) : null}
    </div>
  );
}

function DecomposeTab({
  req,
  period,
  setPeriod,
  anomaly,
  setAnomaly,
  threshold,
  setThreshold,
}: {
  req: Req<DecomposeData>;
  period: number;
  setPeriod: (v: number) => void;
  anomaly: string;
  setAnomaly: (v: string) => void;
  threshold: number | null;
  setThreshold: (v: number | null) => void;
}) {
  const { node, payload } = gate(req);
  const controls = (
    <FunctionControlGroup>
      <SegmentedControl
        label="Seasonal period"
        value={period}
        options={PERIOD_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
        onChange={setPeriod}
      />
      <SegmentedControl
        label="Anomaly method"
        value={anomaly}
        options={ANOMALY_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
        onChange={setAnomaly}
      />
      <ThresholdControl method={anomaly} value={threshold} onChange={setThreshold} />
    </FunctionControlGroup>
  );
  if (!payload) {
    return (
      <div className="u-grid-gap-8">
        {controls}
        {node}
      </div>
    );
  }
  const dates = payload.dates ?? [];
  const at = (arr: (number | null)[] | undefined): { t: number; v: number | null }[] =>
    (arr ?? []).map((v, i) => ({ t: ms(dates[i] ?? ""), v: v ?? null }));
  const flags: TsMarker[] = (payload.anomalies?.flags ?? []).slice(-40).map((f) => ({
    t: ms(f.date),
    label: "!",
    color: "var(--warn)",
  }));
  const meta = payload.series;
  const sourceProps = {
    source: meta?.source ?? null,
    asOf: meta?.as_of ?? null,
    hidePresets: true,
    hideValueModes: true,
  } as const;
  const methodName = payload.decomposition === "classical" ? "classical" : "STL";
  return (
    <div className="u-grid-gap-8">
      {controls}
      <TimeSeriesChart
        testId="fcst-decompose-trend"
        series={[
          { id: "observed", label: "Observed", points: at(payload.observed) },
          { id: "trend", label: "Trend", points: at(payload.trend) },
        ]}
        markers={flags}
        height={240}
        title={`${meta?.label ?? ""} · trend and flagged points (${methodName})`}
        exportName={`fcst-decompose-${meta?.label ?? "series"}`}
        {...sourceProps}
      />
      <TimeSeriesChart
        testId="fcst-decompose-seasonal"
        series={[
          {
            id: "seasonal",
            label: `Seasonal (period ${payload.period ?? formatMissing})`,
            points: at(payload.seasonal),
          },
        ]}
        height={130}
        title="Seasonal"
        {...sourceProps}
      />
      <TimeSeriesChart
        testId="fcst-decompose-residual"
        series={[{ id: "residual", label: "Residual", points: at(payload.resid) }]}
        refLines={[{ value: 0 }]}
        height={130}
        title="Residual"
        {...sourceProps}
      />
      <div
        className="u-grid-gap-8"
        style={{ gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))" }}
      >
        <StatCard
          label="Flagged points"
          value={String(payload.anomalies?.count ?? formatMissing)}
        />
        <StatCard
          label="Threshold"
          value={num(payload.anomalies?.threshold, 2)}
          caption={
            ({
              residual_mad: "residual MAD",
              zscore: "z-score",
              iqr: "IQR",
              isolation_forest: "isolation score",
            } as Record<string, string>)[
              payload.anomalies?.method ?? ""
            ] ?? (payload.anomalies?.method ?? "").replace(/_/g, " ")
          }
        />
      </div>
      <Caption>{payload.method}</Caption>
      <Caption>{payload.caption}</Caption>
    </div>
  );
}

/* ── tests ─────────────────────────────────────────────────────────── */

const LANCZOS_G = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61503916999285, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
  1.5056327351493116e-7,
];

/** log Gamma(z) by the Lanczos approximation (g = 7), accurate to about 1e-13 for z > 0. */
export function logGamma(z: number): number {
  if (z < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * z))) - logGamma(1 - z);
  const x = z - 1;
  let a = LANCZOS_G[0];
  const t = x + 7.5;
  for (let i = 1; i < 9; i++) a += LANCZOS_G[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Student-t density with location mu, scale and nu degrees of freedom; NaN for invalid parameters. */
export function studentTPdf(x: number, mu: number, scale: number, nu: number): number {
  if (!(scale > 0) || !(nu > 0) || !Number.isFinite(x)) return Number.NaN;
  const z = (x - mu) / scale;
  const logp =
    logGamma((nu + 1) / 2) -
    logGamma(nu / 2) -
    0.5 * Math.log(nu * Math.PI) -
    Math.log(scale) -
    ((nu + 1) / 2) * Math.log1p((z * z) / nu);
  return Math.exp(logp);
}

function TestsTab({
  req,
  risk,
  draft,
  setDraft,
  onApply,
  lag,
  setLag,
  granger,
}: {
  req: Req<TestsData>;
  risk: Req<RiskData>;
  draft: string;
  setDraft: (v: string) => void;
  onApply: () => void;
  lag: number;
  setLag: (v: number) => void;
  granger: string;
}) {
  const { node, payload } = gate(req);
  const controls = (
    <FunctionControlGroup>
      <form
        className="u-row-gap-8"
        onSubmit={(e) => {
          e.preventDefault();
          onApply();
        }}
      >
        <label className="u-fs-12">
          Granger cause symbol{" "}
          <input
            className="input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="e.g. SPY"
            aria-label="Granger cause symbol"
            style={{ width: 120 }}
          />
        </label>
        <button className="btn" type="submit">
          Run
        </button>
      </form>
      <SegmentedControl
        label="Granger lag"
        value={lag}
        options={LAG_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
        onChange={setLag}
      />
    </FunctionControlGroup>
  );
  if (!payload) {
    return (
      <div className="u-grid-gap-8">
        {controls}
        {node}
      </div>
    );
  }
  const t = payload.tests ?? {};
  const st = t.stationarity;
  const cg = t.correlogram;
  const acfSeries: BarSeries[] = [];
  const cats = (cg?.acf ?? []).slice(1).map((_, i) => String(i + 1));
  if (cg?.acf) acfSeries.push({ id: "acf", label: "ACF", values: cg.acf.slice(1) });
  if (cg?.pacf)
    acfSeries.push({ id: "pacf", label: "PACF", values: cg.pacf.slice(1), kind: "line" });
  // Bartlett 95% band for the ACF, one value per lag (drawn as a pair of lines).
  const acfBand = cg?.acf_band ?? null;
  // The PACF keeps the white-noise bound (1.96 / sqrt n), drawn per lag next to its own bars.
  if (cg?.band != null && cg.pacf) {
    const pacfBound = cg.pacf.slice(1).map(() => cg.band as number);
    acfSeries.push({ id: "pacf_band_hi", label: "PACF 95% band", values: pacfBound, kind: "line" });
    acfSeries.push({ id: "pacf_band_lo", label: "PACF 95% band (lower)", values: pacfBound.map((v) => -v), kind: "line" });
  }
  if (acfBand) {
    acfSeries.push({
      id: "acf_band_hi",
      label: "ACF 95% band",
      values: acfBand.slice(0),
      kind: "line",
    });
    acfSeries.push({
      id: "acf_band_lo",
      label: "ACF 95% band (lower)",
      values: acfBand.slice(0).map((v) => (v == null ? null : -v)),
      kind: "line",
    });
  }
  const verdictTone =
    st?.verdict === "stationary"
      ? "positive"
      : st?.verdict === "unit_root"
        ? "warn"
        : "neutral";
  const fits = t.distribution?.fits ?? [];
  const fitCols: DataGridColumn<(typeof fits)[number]>[] = [
    { key: "name", header: "Distribution", render: (r) => r.name.replace("_", "-") },
    {
      key: "aic",
      header: "AIC",
      align: "right",
      numeric: true,
      render: (r) => num(r.aic, 1),
    },
    {
      key: "bic",
      header: "BIC",
      align: "right",
      numeric: true,
      render: (r) => num(r.bic, 1),
    },
    {
      key: "ks",
      header: "KS D",
      align: "right",
      numeric: true,
      render: (r) => fmt(r.ks_statistic, 3),
    },
    {
      key: "kspv",
      header: "KS p (approx)",
      align: "right",
      numeric: true,
      render: (r) => fmt(r.ks_p_value, 3),
    },
    {
      key: "rank",
      header: "Rank AIC / BIC",
      render: (r) => `${r.rank_aic} / ${r.rank_bic}`,
    },
  ];
  const mom = t.moments;
  const returnValues = (t.return_sample ?? []).filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v),
  );
  // Markers come from the same capped sample the bars are drawn from (not the full-history moments).
  const pctLines = (["p5", "p25", "p75", "p95"] as const).flatMap((k) => {
    const v = t.return_sample_percentiles?.[k];
    return typeof v === "number" && Number.isFinite(v) ? [{ value: v, label: k }] : [];
  });
  // VaR and ES from the risk panel's payload (same confidence and full-history basis). Both are
  // losses there, so they sit on the return axis at the negative of the loss.
  const riskPayload = risk.data?.data as RiskData | undefined;
  const riskVar = riskPayload?.status === "ok" ? riskPayload.var : undefined;
  const confPct = `${Math.round((riskVar?.confidence ?? 0.95) * 100)}%`;
  const varLines = [
    ...(riskVar && Number.isFinite(riskVar.historical_var)
      ? [{ value: -riskVar.historical_var, label: `VaR ${confPct}`, color: "var(--negative)" }]
      : []),
    ...(riskVar && Number.isFinite(riskVar.historical_cvar)
      ? [{ value: -riskVar.historical_cvar, label: `ES ${confPct}`, color: "var(--warn)" }]
      : []),
  ];
  // Student-t fit from the distribution tests, drawn over the bars at the fitted parameters.
  const tFit = fits.find((f) => f.name === "student_t");
  const densities =
    tFit && tFit.params
      ? [
          {
            id: "student_t",
            label: "Student-t fit",
            pdf: (x: number) =>
              studentTPdf(x, tFit.params.mu, tFit.params.scale, tFit.params.nu),
          },
        ]
      : [];
  return (
    <div className="u-grid-gap-8">
      {controls}
      <div
        className="u-grid-gap-8"
        style={{ gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))" }}
      >
        <StatCard
          label="Verdict"
          value={<Pill tone={verdictTone}>{st?.verdict ?? formatMissing}</Pill>}
          caption="ADF (unit root) + KPSS (level stationarity)"
        />
        <StatCard
          label="ADF τ"
          value={num(st?.adf?.statistic, 2)}
          caption={`p ${fmt(st?.adf?.p_value, 3)} · 5% crit ${num(st?.adf?.critical?.["5%"], 2)}`}
        />
        <StatCard
          label="KPSS η"
          value={fmt(st?.kpss?.statistic, 3)}
          caption={`p ${st?.kpss?.p_truncated ? (st.kpss.p_truncated === "greater_than_0.10" ? ">0.10" : "<0.01") : fmt(st?.kpss?.p_value, 3)} · 5% crit ${num(st?.kpss?.critical?.["5%"], 3)}`}
        />
        <StatCard
          label="Recommended d"
          value={t.recommended_d?.d == null ? formatMissing : String(t.recommended_d.d)}
        />
        <StatCard
          label="Ljung-Box p"
          value={fmt(t.ljung_box?.p_value, 3)}
          caption={`${t.ljung_box?.lags ?? formatMissing} lags`}
        />
        <StatCard
          label="Jarque-Bera p"
          value={fmt(t.jarque_bera?.p_value, 4)}
          caption="returns"
        />
      </div>
      {cg && acfSeries.length > 0 ? (
        <BarChart
          categories={cats}
          series={acfSeries}
          height={220}
          title="Correlogram"
          subtitle={`on the series differenced ${cg.on_differenced_order ?? 0}×; suggested (p, q) = (${cg.suggested_order?.p ?? formatMissing}, ${cg.suggested_order?.q ?? formatMissing}), heuristic`}
          showValues="never"
          source={payload.series?.source ?? null}
          asOf={payload.series?.as_of ?? null}
          exportName="fcst-correlogram"
        />
      ) : null}
      {t.granger?.status === "ok" ? (
        <Caption>
          Granger: does {t.granger.cause} help predict {t.granger.effect}? lag{" "}
          {t.granger.lag}, F {num(t.granger.statistic, 2)}, p {fmt(t.granger.p_value, 4)} —{" "}
          {t.granger.reject_5pct ? "yes at 5%" : "no at 5%"}.
        </Caption>
      ) : (
        <Caption>
          Granger:{" "}
          {t.granger?.reason ??
            (granger ? "not available" : "enter a second symbol above to run it")}
        </Caption>
      )}
      <div className="u-grid-gap-8">
        <h3 className="u-fs-14 u-m-0">Return distribution</h3>
        {returnValues.length > 0 ? (
          <Histogram
            title="Daily return distribution"
            subtitle={`Last ${t.return_sample_n ?? returnValues.length} daily returns: bars, normal overlay and p5 to p95 markers of this sample. Student-t fit and 1-day VaR and ES lines use full history.`}
            values={returnValues}
            normalOverlay
            densities={densities}
            refLines={[...pctLines, ...varLines]}
            height={220}
            source={payload.series?.source ?? undefined}
            asOf={payload.series?.as_of ?? undefined}
            exportName="fcst-return-histogram"
            emptyText="No returns for this series."
          />
        ) : null}
        {mom ? (
          <Caption>
            Mean {fmt(mom.mean, 5)} · std {fmt(mom.std, 5)} · skew {num(mom.skew, 2)} ·
            excess kurtosis {num(mom.excess_kurtosis, 2)} · p5 {pct(mom.percentiles?.p5)} ·
            p95 {pct(mom.percentiles?.p95)}
          </Caption>
        ) : null}
        {fits.length > 0 ? (
          <DataGrid<(typeof fits)[number]>
            ariaLabel="Distribution fits ranked by AIC and BIC"
            columns={fitCols}
            rows={fits}
            rowKey={(r) => r.name}
            density="compact"
          />
        ) : (
          <Caption>
            {t.distribution?.error ??
              "Distribution fits need at least 30 return observations."}
          </Caption>
        )}
        <Caption>{t.distribution?.ks_note ?? ""}</Caption>
      </div>
    </div>
  );
}

/* ── risk ──────────────────────────────────────────────────────────── */

function RiskTab({
  req,
  portfolio,
  scope,
  setScope,
  confidence,
  setConfidence,
  varHorizon,
  setVarHorizon,
}: {
  req: Req<RiskData>;
  portfolio: boolean;
  scope: string;
  setScope: (v: string) => void;
  confidence: number;
  setConfidence: (v: number) => void;
  varHorizon: number;
  setVarHorizon: (v: number) => void;
}) {
  const { node, payload } = gate(req);
  const controls = (
    <FunctionControlGroup>
      <SegmentedControl
        label="Risk scope"
        value={scope}
        options={SCOPE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
        onChange={setScope}
      />
      <SegmentedControl
        label="VaR confidence"
        value={confidence}
        options={CONFIDENCE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
        onChange={setConfidence}
      />
      <SegmentedControl
        label="VaR horizon"
        value={varHorizon}
        options={VAR_HORIZON_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
        onChange={setVarHorizon}
      />
    </FunctionControlGroup>
  );
  if (!payload) {
    return (
      <div className="u-grid-gap-8">
        {controls}
        {node}
      </div>
    );
  }
  const v = payload.var;
  const estimates: BarSeries[] = v
    ? [
        {
          id: "var",
          label: `Loss at ${Math.round(v.confidence * 100)}%`,
          values: [
            v.parametric_var,
            v.historical_var,
            v.monte_carlo_var,
            v.historical_cvar,
          ],
        },
      ]
    : [];
  const windowCols: DataGridColumn<NonNullable<RiskData["windows"]>[number]>[] = [
    {
      key: "label",
      header: "Window",
      render: (w) => <span title={w.basis}>{w.label}</span>,
    },
    { key: "dates", header: "Dates", render: (w) => `${w.start} → ${w.end}` },
    {
      key: "ret",
      header: "Return",
      align: "right",
      numeric: true,
      render: (w) => (w.status === "ok" ? pct(w.return) : "no history"),
    },
    {
      key: "mdd",
      header: "Max drawdown",
      align: "right",
      numeric: true,
      render: (w) => (w.status === "ok" ? pct(w.max_drawdown) : formatMissing),
    },
  ];
  const posCols: DataGridColumn<NonNullable<RiskData["positions"]>[number]>[] = [
    { key: "symbol", header: "Symbol" },
    {
      key: "value",
      header: "Market value",
      align: "right",
      numeric: true,
      render: (p) => num(p.value, 0),
    },
    {
      key: "weight",
      header: "Weight",
      align: "right",
      numeric: true,
      render: (p) => pct(p.weight),
    },
  ];
  return (
    <div className="u-grid-gap-8">
      {controls}
      <div
        className="u-grid-gap-8"
        style={{ gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))" }}
      >
        <StatCard
          label="Parametric VaR"
          value={pct(v?.parametric_var)}
          caption={`${payload.series?.n ?? formatMissing} returns`}
        />
        <StatCard label="Historical VaR" value={pct(v?.historical_var)} />
        <StatCard
          label="Monte Carlo VaR"
          value={pct(v?.monte_carlo_var)}
          caption={`${v?.n_sims ?? formatMissing} paths, seed ${v?.seed ?? formatMissing}`}
        />
        <StatCard
          label="Historical CVaR"
          value={pct(v?.historical_cvar)}
          caption="expected shortfall"
        />
      </div>
      {v ? (
        <Caption>
          {v.disagreement ? (
            <Pill tone="warn">estimators disagree</Pill>
          ) : (
            <Pill tone="positive">estimators agree</Pill>
          )}{" "}
          max/min {num(v.disagreement_ratio, 2)}× (threshold{" "}
          {num(v.disagreement_threshold, 2)}×). Monte Carlo uses Student-t innovations (ν{" "}
          {num(v.mc_nu, 1)}) matched to sample moments.
        </Caption>
      ) : null}
      {estimates.length > 0 ? (
        <BarChart
          categories={["Parametric", "Historical", "Monte Carlo", "CVaR"]}
          series={estimates}
          height={200}
          valueFormat={{ multiplier: 100, suffix: "%", decimals: 2 }}
          showValues="always"
          title={`${v ? v.horizon : formatMissing}-day loss estimates`}
          source={payload.series?.source ?? null}
          asOf={payload.series?.as_of ?? null}
          exportName="fcst-var"
        />
      ) : null}
      {portfolio && payload.positions ? (
        <DataGrid<NonNullable<RiskData["positions"]>[number]>
          ariaLabel="Portfolio positions in the risk estimate"
          columns={posCols}
          rows={payload.positions}
          rowKey={(p) => p.symbol}
          density="compact"
        />
      ) : null}
      <DataGrid<NonNullable<RiskData["windows"]>[number]>
        ariaLabel="Realised returns over dated stress windows"
        columns={windowCols}
        rows={payload.windows ?? []}
        rowKey={(w) => w.id}
        density="compact"
        empty={<span className="u-text-mute">No dated window is available.</span>}
      />
      <Caption>
        Dated windows are realised returns of the{" "}
        {portfolio ? "portfolio index rebuilt from current holdings" : "series"} over each
        window; a window with no close near its edges shows no history instead of zero.
        {payload.series_basis ? ` ${payload.series_basis}.` : ""}
      </Caption>
    </div>
  );
}
