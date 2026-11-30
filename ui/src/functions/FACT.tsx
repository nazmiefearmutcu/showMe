/**
 * FACT — Factor Lab.
 *
 * Tests whether a cross-sectional factor ranks future returns. The tabs share
 * one backend request (the backend computes everything in a single call):
 *
 *   Factors   per-factor IC / ICIR / t / p table and the current snapshot
 *   IC        per-date information coefficient, Pearson and rank, with a zero line
 *   Quantiles mean forward return per signal bucket and the top-minus-bottom spread
 *   Exposure  OLS of the target's returns on regressor ETFs, Newey-West t-stats
 *   Custom    one user expression (safe grammar) scored like the built-in factors
 *   Mining    LLM-proposed expressions, screened on a train window and re-tested out of sample
 *
 * Honesty: a missing value is shown as an em dash, never as zero. Value and
 * size are a single fundamentals snapshot (look-ahead biased) and quality is
 * reported as unavailable, both stated next to the numbers. Mining is a user
 * action: it calls a model the user configured, so it never runs on a timer.
 * The backend decides the status; the pane only renders it.
 */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneHeader,
  StatCard,
  Tabs,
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
const MINING_CANDIDATES = 6;
const MINING_TOP_K = 3;
const MINING_DAYS = 1460;
// Research rounds: each later round is shown the previous round's results and asked for different expressions.
const MINING_ROUND_OPTIONS = [1, 2, 3] as const;

/** One round of the autonomous mining loop, as the backend logs it. */
export interface MiningRoundLog {
  round: number;
  status: string;
  reason?: string | null;
  model?: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  proposed: number;
  accepted: number;
}

/** Grammar hint shown under the custom-factor input. Kept in step with the backend grammar. */
export const CUSTOM_GRAMMAR_HINT =
  "Fields: open, high, low, close, volume, returns. Functions: rank, zscore, delay, delta, ts_mean, " +
  "ts_std, ts_min, ts_max, ts_rank, corr(x, y, n), log, abs, sign. Windows are whole numbers from 1 to 252. " +
  "Example: -delta(close, 5) / ts_std(returns, 20).";

type TabId = "factors" | "ic" | "quantiles" | "exposure" | "custom" | "mining";
const TABS: Array<{ id: TabId; label: string }> = [
  { id: "factors", label: "Factors" },
  { id: "ic", label: "IC" },
  { id: "quantiles", label: "Quantiles" },
  { id: "exposure", label: "Exposure" },
  { id: "custom", label: "Custom" },
  { id: "mining", label: "Mining" },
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

export interface CustomFactorPayload {
  status?: string;
  reason?: string | null;
  expression?: string;
  fields?: string[];
  horizon_days?: number;
  samples?: number;
  ic?: FactStat | null;
  rank_ic?: FactStat | null;
  names_median?: number | null;
  quantiles?: QuantilesPayload;
  ic_series?: IcPoint[];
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
  custom?: CustomFactorPayload | null;
  [key: string]: unknown;
}

export interface MiningStat {
  samples: number;
  ic: FactStat;
  rank_ic: FactStat;
  names_median: number | null;
}

export interface MiningCandidate {
  expression: string;
  rationale: string;
  parse_status: "ok" | "invalid";
  parse_error: string | null;
  fields: string[];
  eval_error: string | null;
  train: MiningStat | null;
  test: MiningStat | null;
  decay: number | null;
  selected: boolean;
}

export interface MiningPayload {
  status?: string;
  reason?: string | null;
  as_of?: string | null;
  data_mode?: string;
  llm?: {
    provider: string | null;
    model: string | null;
    tokens_in: number | null;
    tokens_out: number | null;
  };
  windows?: {
    train_start: string | null;
    train_end: string | null;
    test_start: string | null;
    test_end: string | null;
    train_samples: number;
    test_samples: number;
    embargo_days: number;
  } | null;
  candidates?: MiningCandidate[];
  selected?: string[];
  summary?: { universe: number; proposed: number; parsed: number; evaluated: number; selected: number };
  next_actions?: string[];
  rounds?: MiningRoundLog[];
  rounds_requested?: number | null;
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

/**
 * One line that says whether a candidate parsed and evaluated. A parse failure
 * or a missing field is stated, never shown as a number.
 */
export function describeCandidate(candidate: MiningCandidate): string {
  if (candidate.parse_status !== "ok") {
    return `Not parsed: ${candidate.parse_error ?? "invalid expression"}`;
  }
  if (candidate.eval_error) {
    return `Not evaluated: ${candidate.eval_error}`;
  }
  return "Parsed and evaluated";
}

/** Held-out minus train IC, or a gap when either side is missing. */
export function decayOf(candidate: MiningCandidate): number | null {
  const train = num(candidate.train?.ic?.mean ?? null);
  const test = num(candidate.test?.ic?.mean ?? null);
  if (train == null || test == null) return null;
  return test - train;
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

function CustomFactorTab({
  committed,
  draft,
  onDraftChange,
  onCommit,
  payload,
  asOf,
  source,
  horizon,
}: {
  committed: string;
  draft: string;
  onDraftChange: (text: string) => void;
  onCommit: () => void;
  payload: FactPayload | undefined;
  asOf: string | null;
  source: string;
  horizon: HorizonDays;
}) {
  const custom = payload?.custom ?? null;
  const icSeries = asArray<IcPoint>(custom?.ic_series);
  const tsSeries: TsSeries[] = useMemo(() => {
    const times = icSeries.map((p) => (p.date ? Date.parse(p.date) : NaN));
    const build = (values: Array<number | null>) =>
      times
        .map((t, i) => ({ t, v: values[i] ?? null }))
        .filter((pt) => Number.isFinite(pt.t));
    return [
      { id: "custom_ic", label: "Pearson IC", points: build(icSeries.map((p) => num(p.ic))) },
      { id: "custom_rank", label: "Rank IC", points: build(icSeries.map((p) => num(p.rank_ic))), dashed: true },
    ];
  }, [icSeries]);

  const bucketRows = asArray<QuantileBucket>(custom?.quantiles?.bucket_rows);
  const bucketSeries: BarSeries[] = useMemo(
    () => [
      {
        id: "custom_mean",
        label: "Mean forward return",
        values: bucketRows.map((r) => num(r.mean_return)),
      },
    ],
    [bucketRows],
  );

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onCommit();
  };

  return (
    <section aria-label="Custom factor" style={{ display: "grid", gap: 16 }}>
      <form onSubmit={onSubmit} style={{ display: "flex", gap: 8, alignItems: "flex-end", flexWrap: "wrap" }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, flex: "1 1 320px" }}>
          <span style={{ color: "var(--text-mute)", fontSize: 12 }}>Expression</span>
          <input
            aria-label="Custom factor expression"
            type="text"
            value={draft}
            onChange={(event) => onDraftChange(event.target.value)}
            spellCheck={false}
            placeholder="-delta(close, 5) / ts_std(returns, 20)"
            style={{ fontFamily: "var(--font-mono, monospace)", fontVariantNumeric: "tabular-nums" }}
          />
        </label>
        <button type="submit" className="btn" disabled={draft.trim() === committed}>
          Evaluate
        </button>
      </form>
      <p style={{ color: "var(--text-mute)", fontSize: 12, margin: 0 }}>{CUSTOM_GRAMMAR_HINT}</p>

      {!payload ? (
        <Empty
          title="No factor data yet"
          body="Factor Lab has not returned a result for this universe. The custom factor is scored with the same universe and dates."
          icon="?"
        />
      ) : null}

      {payload && !committed ? (
        <Empty
          title="No custom factor"
          body="Enter an expression and choose Evaluate. It is scored on the same universe and sampled dates as the built-in factors."
          icon="?"
        />
      ) : null}

      {payload && committed && custom?.status === "invalid" ? (
        <Empty title="Expression not accepted" body={custom.reason ?? "The expression could not be parsed."} icon="!" />
      ) : null}

      {payload && committed && custom?.status === "unavailable" ? (
        <Empty title="Expression could not be evaluated" body={custom.reason ?? DASH} icon="!" />
      ) : null}

      {payload && committed && custom?.status === "ok" ? (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 12 }}>
            <StatCard label="IC mean" value={fmt(num(custom.ic?.mean ?? null))} caption={`${custom.ic?.n ?? DASH} dates`} />
            <StatCard label="ICIR" value={fmt(num(custom.ic?.icir ?? null))} />
            <StatCard label="t-stat" value={fmt(num(custom.ic?.t_stat ?? null), 2)} caption={`p ${fmtP(num(custom.ic?.p_value ?? null))}`} />
            <StatCard label="Rank IC" value={fmt(num(custom.rank_ic?.mean ?? null))} />
            <StatCard label="Spread" value={fmtPct(num(custom.quantiles?.spread?.mean ?? null))} caption="top minus bottom bucket" />
            <StatCard label="Names (median)" value={fmt(num(custom.names_median ?? null), 0)} />
          </div>
          <TimeSeriesChart
            title="Custom factor information coefficient"
            subtitle={`Per sampled date, ${horizon}-day forward return`}
            series={tsSeries}
            refLines={[{ value: 0, label: "0" }]}
            hidePresets
            hideValueModes
            height={260}
            source={source}
            asOf={asOf}
            exportName="fact-custom-ic"
            emptyText="No IC series for this expression."
          />
          {custom.quantiles?.status === "ok" ? (
            <BarChart
              title="Custom factor: mean forward return by bucket"
              subtitle={`Monotonicity ${fmt(num(custom.quantiles.monotonicity ?? null), 2)}`}
              categories={bucketRows.map((r) => r.bucket)}
              series={bucketSeries}
              valueFormat={{ suffix: "%", multiplier: 100, decimals: 2 }}
              height={220}
              source={source}
              asOf={asOf}
              exportName="fact-custom-quantiles"
              emptyText="No bucket returns for this expression."
            />
          ) : null}
          <p style={{ color: "var(--text-mute)", fontSize: 12, margin: 0 }}>
            Fields read: {asArray<string>(custom.fields).join(", ") || DASH}. Samples: {custom.samples ?? DASH}.
            Higher values are read as a stronger expected forward return.
          </p>
        </>
      ) : null}
    </section>
  );
}

/** Gate names the backend reports, as the plain labels the pane shows. */
const GATE_LABEL_BY_NAME: Record<string, string> = {
  parse: "expression does not parse",
  evaluation: "expression does not evaluate on this universe",
  sample_size: "too few held-out dates",
  null_baseline: "does not beat the shuffled-date null",
  fold_consistency: "held-out folds disagree on sign",
  train_oos_sign: "train and held-out IC differ in sign",
  holdout_sample_size: "holdout: too few dates",
  holdout_null_baseline: "holdout: does not beat the shuffled-date null",
  holdout_fold_consistency: "holdout: folds disagree on sign",
  holdout_train_oos_sign: "holdout: train and holdout IC differ in sign",
};

/** Accepted and rejected candidates carry the gate results the backend computed. */
export interface GatedMiningCandidate extends MiningCandidate {
  gates?: Array<{ name: string; label: string; passed: boolean; value: unknown; threshold: unknown }>;
  failed_gates?: string[];
  reason?: string | null;
}

export interface MiningCostEstimate {
  provider: string;
  model: string;
  input_tokens_est: number;
  output_tokens_max: number;
  price_known: boolean;
  estimated_usd: number | null;
  price_vintage: string | null;
  basis?: string;
}

/** Cost before a run, stated in dollars only when the model's price is in the reference table. */
export function formatCostEstimate(estimate: MiningCostEstimate | null | undefined): string {
  if (!estimate) return DASH;
  if (!estimate.price_known || estimate.estimated_usd == null) {
    return `not priced (about ${estimate.input_tokens_est} input tokens and up to ${estimate.output_tokens_max} output)`;
  }
  const usd = estimate.estimated_usd;
  const text = usd < 0.01 ? usd.toFixed(4) : usd.toFixed(3);
  return `up to about $${text} (${estimate.input_tokens_est} input tokens, up to ${estimate.output_tokens_max} output)`;
}

/** The failed gates of a rejected candidate, as one readable line. */
/** The untouched holdout the model never sees: its window, folds and purge, or a dash when no run reported one. */
export function describeHoldout(holdout: unknown): string {
  if (!holdout || typeof holdout !== "object") return DASH;
  const h = holdout as {
    start?: string | null;
    end?: string | null;
    folds?: number | null;
    purge_days?: number | null;
    samples?: number | null;
    feedback_sees_holdout?: boolean | null;
  };
  if (!h.start || !h.end) return DASH;
  const folds = typeof h.folds === "number" ? `${h.folds} purged folds` : "purged folds";
  const purge = typeof h.purge_days === "number" ? `, ${h.purge_days}-day purge` : "";
  const never = h.feedback_sees_holdout === false ? "; never shown to the model" : "";
  return `${h.start} to ${h.end}, ${folds}${purge}${never}`;
}

export function describeFailedGates(names: string[] | undefined | null): string {
  const list = Array.isArray(names) ? names : [];
  if (list.length === 0) return DASH;
  return list.map((name) => GATE_LABEL_BY_NAME[name] ?? name).join("; ");
}

/** "3 of 4 gates" for an accepted or rejected candidate that was gated, a gap otherwise. */
export function gatesPassedText(candidate: GatedMiningCandidate): string {
  if (!Array.isArray(candidate.gates) || candidate.gates.length === 0) return DASH;
  const passed = candidate.gates.filter((gate) => gate.passed).length;
  return `${passed} of ${candidate.gates.length} passed`;
}

function FactMiningPanel({ symbols, horizon }: { symbols: string[]; horizon: HorizonDays }) {
  const [rounds, setRounds] = usePersistentOption("fact.mining.rounds", MINING_ROUND_OPTIONS, 1);
  const baseParams = useMemo(
    () => ({
      universe: symbols,
      horizon,
      candidates: MINING_CANDIDATES,
      top_k: MINING_TOP_K,
      days: MINING_DAYS,
      rounds,
    }),
    [symbols, horizon, rounds],
  );
  const baseKey = JSON.stringify(baseParams);
  // A run is tied to the inputs it was asked for. Editing the universe or horizon
  // does not start a paid model call; the user asks again.
  const [runKey, setRunKey] = useState<string | null>(null);
  // The cost is confirmed separately: the first request only returns the estimate.
  const [confirmedKey, setConfirmedKey] = useState<string | null>(null);
  useEffect(() => {
    setRunKey((current) => (current === baseKey ? current : null));
    setConfirmedKey((current) => (current === baseKey ? current : null));
  }, [baseKey]);
  const enabled = runKey !== null && runKey === baseKey;
  const confirmed = confirmedKey !== null && confirmedKey === baseKey;
  const params = useMemo(() => ({ ...baseParams, confirm_cost: confirmed }), [baseParams, confirmed]);
  const { state, data, error, refetch } = useFunction<MiningPayload>({
    code: "FACM",
    params,
    enabled,
    autoRefreshMs: false,
  });
  // Results belong to the inputs they were requested for. A disabled hook keeps its
  // last data, so after an edit the old run is hidden rather than shown under new inputs.
  const resultsCurrent = enabled;
  const payload = resultsCurrent ? data?.data : undefined;
  const staleRun = !resultsCurrent && data?.data !== undefined;
  const status = typeof payload?.status === "string" ? payload.status : null;
  const candidates = asArray<GatedMiningCandidate>(payload?.candidates as GatedMiningCandidate[] | undefined);
  const rejected = asArray<GatedMiningCandidate>(payload?.rejected as GatedMiningCandidate[] | undefined);
  const selected = asArray<string>(payload?.selected);
  const roundLog = asArray<MiningRoundLog>(payload?.rounds as MiningRoundLog[] | undefined);
  const asOf = typeof payload?.as_of === "string" ? payload.as_of : null;
  const llmModel = payload?.llm?.model ?? null;
  const costEstimate = (payload?.cost_estimate ?? null) as MiningCostEstimate | null;
  const nullDraws = (payload?.null_baseline as { draws_used?: number | null } | null | undefined)?.draws_used ?? null;

  const onRun = () => {
    if (!enabled) {
      setRunKey(baseKey);
      return;
    }
    if (confirmed) {
      // Another paid run needs a new estimate and a new confirmation.
      setConfirmedKey(null);
      return;
    }
    refetch();
  };
  const onConfirm = () => setConfirmedKey(baseKey);
  const busy = state === "loading" || state === "refreshing";

  const roundColumns: DataGridColumn<MiningRoundLog>[] = [
    { key: "round", header: "Round", align: "right", numeric: true, render: (r) => String(r.round) },
    { key: "status", header: "Status", render: (r) => r.status.replace(/_/g, " ") },
    { key: "proposed", header: "Proposed", align: "right", numeric: true, render: (r) => String(r.proposed) },
    { key: "accepted", header: "Passed gates", align: "right", numeric: true, render: (r) => String(r.accepted) },
    {
      key: "tokens_in",
      header: "Tokens in",
      align: "right",
      numeric: true,
      render: (r) => (r.tokens_in == null ? DASH : r.tokens_in.toLocaleString()),
    },
    {
      key: "tokens_out",
      header: "Tokens out",
      align: "right",
      numeric: true,
      render: (r) => (r.tokens_out == null ? DASH : r.tokens_out.toLocaleString()),
    },
  ];

  const candidateColumns: DataGridColumn<GatedMiningCandidate>[] = [
    {
      key: "expr",
      header: "Expression",
      render: (r) => <code style={{ whiteSpace: "normal", wordBreak: "break-all" }}>{r.expression || DASH}</code>,
    },
    {
      key: "parse",
      header: "Parse",
      render: (r) => <span style={{ whiteSpace: "normal", lineHeight: 1.3 }}>{describeCandidate(r)}</span>,
    },
    {
      key: "train",
      header: "Train IC",
      align: "right",
      numeric: true,
      render: (r) => fmt(num(r.train?.ic?.mean ?? null)),
    },
    {
      key: "test",
      header: "Held-out IC",
      align: "right",
      numeric: true,
      render: (r) => fmt(num(r.test?.ic?.mean ?? null)),
    },
    {
      key: "decay",
      header: "Decay",
      align: "right",
      numeric: true,
      render: (r) => fmt(decayOf(r)),
    },
    {
      key: "gates",
      header: "Gates",
      render: (r) => gatesPassedText(r),
    },
    {
      key: "selected",
      header: "Carried forward",
      render: (r) => (r.selected ? "yes" : DASH),
    },
    {
      key: "why",
      header: "Model rationale",
      render: (r) => <span style={{ whiteSpace: "normal", lineHeight: 1.3 }}>{r.rationale || DASH}</span>,
    },
  ];

  const rejectedColumns: DataGridColumn<GatedMiningCandidate>[] = [
    {
      key: "expr",
      header: "Expression",
      render: (r) => <code style={{ whiteSpace: "normal", wordBreak: "break-all" }}>{r.expression || DASH}</code>,
    },
    {
      key: "why",
      header: "Rejected because",
      render: (r) => (
        <span style={{ whiteSpace: "normal", lineHeight: 1.3 }}>
          {r.failed_gates && r.failed_gates.length > 0
            ? describeFailedGates(r.failed_gates)
            : (r.reason ?? describeCandidate(r))}
        </span>
      ),
    },
    {
      key: "train",
      header: "Train IC",
      align: "right",
      numeric: true,
      render: (r) => fmt(num(r.train?.ic?.mean ?? null)),
    },
    {
      key: "test",
      header: "Held-out IC",
      align: "right",
      numeric: true,
      render: (r) => fmt(num(r.test?.ic?.mean ?? null)),
    },
  ];

  const selectedRows = candidates.filter((c) => c.selected && c.train && c.test);
  const chartSeries: BarSeries[] = [
    { id: "train", label: "Train IC", values: selectedRows.map((c) => num(c.train?.ic?.mean ?? null)) },
    { id: "test", label: "Held-out IC", values: selectedRows.map((c) => num(c.test?.ic?.mean ?? null)) },
  ];
  const showResults =
    state !== "error" &&
    (status === "ok" || status === "no_candidate_passed" || status === "no_valid_candidates");

  return (
    <section aria-label="Factor mining" style={{ display: "grid", gap: 16 }}>
      <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
        <SegmentedControl
          label="Research rounds"
          value={rounds}
          options={MINING_ROUND_OPTIONS.map((n) => ({
            value: n,
            label: String(n),
            title: n === 1 ? "One proposal round" : `Up to ${n} rounds; each later round sees the previous results`,
          }))}
          onChange={setRounds}
          disabled={busy}
        />
        {/* Disabled while a run is in flight: a second click would queue a second paid model call. */}
        <button type="button" className="btn" onClick={onRun} disabled={busy}>
          {resultsCurrent && payload ? "Mine factors again" : "Mine factors"}
        </button>
        <p style={{ color: "var(--text-mute)", fontSize: 12, margin: 0, maxWidth: 680 }}>
          Each run sends one request to the LLM provider set in Preferences. The first step only prices that request;
          nothing is sent until you confirm the estimated cost. The model proposes {MINING_CANDIDATES} candidate
          expressions; they are scored on purged, embargoed folds, and a candidate is listed only if it also passes
          every gate on an untouched holdout that the model never sees. Nothing runs on a timer.
        </p>
      </div>

      {state === "loading" ? (
        <p role="status" aria-busy="true" style={{ color: "var(--text-mute)", fontSize: 12, margin: 0 }}>
          Working on the request: asking the model for candidates or scoring them on the price history.
        </p>
      ) : null}

      {staleRun ? (
        <p role="status" style={{ color: "var(--text-mute)", fontSize: 12, margin: 0 }}>
          The universe or horizon changed since the last run, so its results are hidden. Choose Mine factors to run
          on the current inputs.
        </p>
      ) : null}

      {state === "error" ? (
        <Empty
          title="Factor mining could not run"
          body={error?.message ?? "The request failed. Try again in a moment."}
          icon="!"
        />
      ) : null}

      {state !== "error" && status === "cost_confirmation_required" ? (
        <section
          aria-label="Cost estimate before the run"
          style={{ display: "grid", gap: 8, border: "1px solid var(--border-subtle)", borderRadius: 6, padding: 12 }}
        >
          <h4 style={{ margin: 0, fontSize: 13 }}>Estimated cost before any request</h4>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-mute)" }} data-testid="facm-cost-estimate">
            Model {costEstimate?.provider ?? DASH}:{costEstimate?.model ?? DASH}: {formatCostEstimate(costEstimate)}.
            {costEstimate?.price_vintage ? ` Prices: ${costEstimate.price_vintage}.` : ""}
          </p>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-mute)" }}>
            No market data or prompt has been sent yet. Confirming sends one model request and then scores the
            candidates on the price history.
          </p>
          <div>
            <button type="button" className="btn" onClick={onConfirm} disabled={busy}>
              Confirm and run
            </button>
          </div>
        </section>
      ) : null}

      {state !== "error" && status === "llm_not_configured" ? (
        <Empty
          title="No LLM configured"
          body={payload?.reason ?? "Choose an Anthropic or OpenAI provider and save its key in Preferences."}
          icon="?"
        />
      ) : null}

      {state !== "error" && status === "llm_error" ? (
        <Empty
          title="The model did not return usable candidates"
          body={payload?.reason ?? "No candidate list was returned."}
          icon="!"
        />
      ) : null}

      {state !== "error" && status === "insufficient_history" ? (
        <Empty title="Not enough history" body={payload?.reason ?? DASH} icon="!" />
      ) : null}

      {state !== "error" && status === "provider_unavailable" ? (
        <Empty title="Price data unavailable" body={payload?.reason ?? DASH} icon="!" />
      ) : null}

      {state !== "error" && status === "input_error" ? (
        <Empty title="Check the inputs" body={payload?.reason ?? DASH} icon="?" />
      ) : null}

      {showResults ? (
        <>
          {status === "no_valid_candidates" ? (
            <Empty title="No candidate was usable" body={payload?.reason ?? DASH} icon="!" />
          ) : null}
          {status === "no_candidate_passed" ? (
            <Empty title="No candidate passed the held-out gates" body={payload?.reason ?? DASH} icon="!" />
          ) : null}
          {status === "ok" && selectedRows.length > 0 ? (
            <BarChart
              title="Carried-forward candidates: train and held-out IC"
              subtitle="Mean per-date cross-sectional IC on each window, for accepted candidates"
              categories={selectedRows.map((c) => c.expression)}
              series={chartSeries}
              valueFormat={{ decimals: 3 }}
              height={240}
              source="yfinance daily bars and the configured LLM"
              asOf={asOf}
              exportName="facm-candidates"
              emptyText="No carried-forward candidate."
            />
          ) : null}
          {roundLog.length > 0 ? (
            <DataGrid
              ariaLabel="Research rounds"
              columns={roundColumns}
              rows={roundLog}
              rowKey={(r) => `round-${r.round}`}
              empty="No round ran."
            />
          ) : null}
          {candidates.length > 0 ? (
            <DataGrid
              ariaLabel="Mined factor candidates"
              columns={candidateColumns}
              rows={candidates}
              rowKey={(r) => `${r.expression}|${r.parse_error ?? ""}|${r.rationale}`}
              empty="No candidate passed every gate."
            />
          ) : null}
          {rejected.length > 0 ? (
            <details>
              <summary style={{ cursor: "pointer", fontSize: 12, color: "var(--text-mute)" }}>
                Rejected candidates ({rejected.length}): each names the gate it failed
              </summary>
              <DataGrid
                ariaLabel="Rejected factor candidates"
                columns={rejectedColumns}
                rows={rejected}
                rowKey={(r) => `${r.expression}|${r.parse_error ?? ""}|${r.reason ?? ""}`}
                empty="No rejected candidates."
              />
            </details>
          ) : null}
          <p style={{ color: "var(--text-mute)", fontSize: 12, margin: 0 }}>
            Source: yfinance daily bars and {llmModel ?? "the configured model"}. As of {asOf ?? DASH}. Modeled:
            expressions proposed by the model and scored on this universe. Rounds run{" "}
            {roundLog.length || DASH} of {payload?.rounds_requested ?? DASH}. Tokens in{" "}
            {payload?.llm?.tokens_in ?? DASH}, out {payload?.llm?.tokens_out ?? DASH}. Carried forward:{" "}
            {selected.join("; ") || DASH}. Accepted only if it passes the development gates and then the same
            gates on the untouched holdout ({describeHoldout(payload?.holdout)}); the holdout IC must beat the
            shuffled-date null (95th percentile over {nullDraws ?? DASH} draws). This is an estimate for research,
            not a trading recommendation.
          </p>
        </>
      ) : null}
    </section>
  );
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
  const [expression, setExpression] = usePersistentString("showme.fact.expression", "");
  const [expressionDraft, setExpressionDraft] = useState(expression);
  const [tab, setTab] = useState<TabId>("factors");

  const symbols = useMemo(() => parseUniverse(universeText), [universeText]);
  const params = useMemo(
    () => ({ symbols, factor, horizon, buckets: 5, days: 1460, expression: expression.trim() }),
    [symbols, factor, horizon, expression],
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
        // 95 percent confidence whiskers from the HAC standard errors (coef plus or minus 1.96 se).
        interval: {
          low: exposureRows.map((c) => num(c.ci_low)),
          high: exposureRows.map((c) => num(c.ci_high)),
        },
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

  const commitExpression = () => setExpression(expressionDraft.trim());

  return (
    <Pane>
      <PaneHeader
        code={code.toUpperCase()}
        title="Factor Lab"
        subtitle="Cross-sectional factor IC, quantile spread, OLS exposure, custom factors and mining"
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

        <Tabs
          ariaLabel="Factor Lab views"
          variant="underline"
          items={TABS.map((t) => ({ id: t.id, label: t.label }))}
          active={tab}
          onChange={(id) => setTab(id as TabId)}
        />

        {tab === "factors" && hasResult ? (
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

        {tab === "ic" && hasResult ? (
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

        {tab === "quantiles" && hasResult ? (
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

        {tab === "exposure" && hasResult ? (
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

        {tab === "custom" ? (
          <CustomFactorTab
            committed={expression.trim()}
            draft={expressionDraft}
            onDraftChange={setExpressionDraft}
            onCommit={commitExpression}
            payload={hasResult ? payload : undefined}
            asOf={asOf}
            source={source}
            horizon={horizon}
          />
        ) : null}

        {tab === "mining" ? <FactMiningPanel symbols={symbols} horizon={horizon} /> : null}
      </PaneBody>
      <footer style={{ color: "var(--text-mute)", fontSize: 12, padding: "8px 16px" }}>
        {noteText}
      </footer>
    </Pane>
  );
}

export default FactorLabPane;
