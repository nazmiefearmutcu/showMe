/**
 * QLAB - Quant lab pane.
 *
 * Seven tools behind one segmented switch: Labels (triple barrier, fixed horizon,
 * trend scanning, with the purge length), Factors (safe expression over a
 * universe, processors with before and after statistics, latest ranked scores;
 * a documented factor library to browse and fill; and feature selection by rank
 * IC over an IC horizon with a top-K pick), Rotation (TopK-Dropout equity and
 * turnover), Statistics (trend, bootstrap, tests, data checks, sample size), Book
 * walk (slippage on the live Binance L2 ladder), Quotes (Avellaneda-Stoikov),
 * Signals (ranked universe scores) and Toxicity (VPIN and PIN flow estimates on the
 * latest Binance trades).
 *
 * Payload keys consumed (data.data): status, mode, as_of, source, reason,
 * labels/dates/class_counts/class_share/warnings/purge_bars, scores/before/after/ic,
 * equity/dates/turnover/summary, analysis and result (cfa), walk (book), quotes (avs),
 * vpin/pin/sample/notes (toxicity), rows/scored/backends (signals), missing_symbols,
 * library (factors), ranking/selected/unknown_factors (select), processor_stats.
 * Every panel names its source and as-of. Null is a gap.
 */
import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  DataGrid,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  StatCard,
  StatusDivider,
  StatusSection,
  type DataGridColumn,
} from "@/design-system";
import { BarChart, Heatmap, Segmented, TimeSeriesChart, type TsSeries } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { openFunctionTarget } from "@/lib/palette-actions";
import { FUNCTION_MODE_HANDOFF_EVENT, takeFunctionMode } from "@/lib/function-mode-handoff";
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import type { FunctionPaneProps } from "./registry-types";
import {
  CFA_NOTES,
  DEFAULT_QLAB_FORM,
  FACTOR_VIEWS,
  QLAB_TOOLS,
  buildQlabLibraryParams,
  buildQlabParams,
  buildQlabSelectParams,
  fmtAge,
  fmtBps,
  fmtInterval,
  fmtNum,
  fmtPValue,
  fmtPct,
  holdingsMatrix,
  fmtScore,
  isComputed,
  LABEL_METHODS,
  LABEL_METHODS_WITH_SIGMA,
  labelName,
  statusText,
  topkTurnoverSeries,
  topkWindowRows,
  type HoldingsSnapshot,
  type FactorViewKey,
  type CfaAnalysis,
  type QlabForm,
  type QlabTool,
  type TopkWalkForward,
  type TopkWindowRow,
} from "./QLAB-model";

/** One row of the ranked signal table. A null score is a gap, never zero. */
interface SignalRow {
  symbol: string;
  status: string;
  reason?: string;
  score: number | null;
  rank: number | null;
  direction?: string | null;
  signal?: string | null;
  oos_hit_rate: number | null;
  oos_hit_rate_ci95: [number | null, number | null] | null;
  oos_scored: number | null;
  last_bar: string | null;
  age_seconds: number | null;
  stale: boolean | null;
  backend?: string | null;
  score_method?: string | null;
  links?: { code: string; label: string; symbol: string; mode?: string }[];
}

interface QlabPayload {
  mode?: QlabTool;
  // signals
  rows?: SignalRow[];
  scored?: number;
  universe_size?: number;
  interval?: string;
  signal_horizon?: number;
  backends?: string[];
  score_note?: string;
  status?: string;
  as_of?: string;
  source?: string;
  reason?: string;
  missing_symbols?: string[];
  // labels
  labels?: (number | null)[];
  dates?: string[];
  purge_bars?: number;
  horizon?: number;
  method?: string;
  class_counts?: Record<string, number>;
  class_share?: Record<string, number>;
  warnings?: string[];
  // factor
  scores?: { symbol: string; score: number; rank: number }[];
  ic?: { mean_ic: number | null; ic_ir: number | null; dates: number } | null;
  processor_stats?: ProcessorStat[];
  // factor library
  count?: number;
  families?: string[];
  factors?: LibraryFactor[];
  // feature selection
  ranking?: SelectRow[];
  selected?: string[];
  unknown_factors?: string[];
  ic_horizon?: number;
  top_k?: number;
  // topk
  equity?: (number | null)[];
  turnover?: number[];
  holdings?: HoldingsSnapshot[];
  universe_source?: string;
  index?: string;
  index_members_total?: number;
  index_members_used?: number;
  index_source?: string;
  universe_note?: string;
  index_selection_bias_note?: string;
  index_ranking_cap?: number;
  index_ranking_cap_reason?: string;
  walk_forward?: TopkWalkForward | null;
  alternative?: string;
  summary?: {
    total_return: number | null;
    max_drawdown: number | null;
    avg_turnover: number | null;
    rebalances: number;
    missing_name_periods: number;
  };
  // cfa
  analysis?: string;
  result?: unknown;
  // toxicity
  sample?: {
    trades: number;
    trade_limit: number;
    window_start: string | null;
    window_end: string | null;
    window_seconds: number | null;
    periods_requested: number;
    buckets_requested: number;
  } | null;
  vpin?: {
    value: number;
    buckets_completed: number;
    buckets_requested: number;
    bucket_volume: number;
    trades: number;
    formula: string;
  } | null;
  pin?: {
    value: number;
    alpha: number;
    delta: number;
    epsilon: number;
    mu: number;
    periods: number;
    trades: number;
    formula: string;
    estimator: string;
  } | null;
  notes?: string[];
  disclaimer?: string;
  // book
  walk?: {
    status: string;
    avg_fill: number | null;
    slippage_bps: number | null;
    filled: number;
    unfilled: number;
    levels_used: number;
    best_price?: number;
  } | null;
  // avs
  quotes?: {
    bid: number;
    ask: number;
    reservation_price: number;
    spread_bps: number;
    mid: number;
    k: number;
  } | null;
}

interface ProcessorStep {
  n: number | null;
  mean: number | null;
  std: number | null;
  min: number | null;
  max: number | null;
}

interface ProcessorStat {
  processor: string;
  before: ProcessorStep;
  after: ProcessorStep;
}

interface LibraryFactor {
  name: string;
  family: string;
  expression: string;
  description: string;
  citation: string;
  valid?: boolean;
  reason?: string | null;
}

interface SelectRow {
  name: string;
  expression: string;
  description: string;
  status: string;
  reason: string | null;
  mean_ic: number | null;
  ic_ir: number | null;
  dates: number;
  direction: "positive" | "negative" | null;
  rank: number | null;
  selected: boolean;
}

const INPUT_STYLE = { minWidth: 0, width: "100%" } as const;
const MUTED_TEXT = { fontSize: 12, color: "var(--text-mute)", margin: 0 } as const;
const MONO_TEXT = {
  fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
  fontVariantNumeric: "tabular-nums",
  fontSize: 12,
  wordBreak: "break-all",
} as const;
const PICK_BUTTON = {
  background: "none",
  border: "none",
  padding: "6px 0",
  textAlign: "left",
  color: "var(--text-primary)",
  cursor: "pointer",
  width: "100%",
  display: "flex",
  flexDirection: "column",
  gap: 2,
} as const;
const GRID_STYLE = {
  display: "grid",
  gap: 8,
  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
} as const;
const TABLE_STYLE = {
  width: "100%",
  borderCollapse: "collapse",
  fontVariantNumeric: "tabular-nums",
} as const;
const CELL_RIGHT = {
  textAlign: "right",
  padding: "4px 8px",
  borderBottom: "1px solid var(--border-subtle)",
} as const;
const CELL_LEFT = {
  textAlign: "left",
  padding: "4px 8px",
  borderBottom: "1px solid var(--border-subtle)",
} as const;

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 4,
        fontSize: 12,
        color: "var(--text-mute)",
      }}
    >
      <span>{label}</span>
      {children}
    </label>
  );
}

function numberField(
  label: string,
  value: number,
  onChange: (v: number) => void,
  extra: { min?: number; max?: number; step?: number | "any" } = {},
) {
  return (
    <Field label={label}>
      <input
        type="number"
        aria-label={label}
        style={INPUT_STYLE}
        value={Number.isFinite(value) ? value : ""}
        min={extra.min}
        max={extra.max}
        step={extra.step ?? "any"}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v)) onChange(v);
        }}
      />
    </Field>
  );
}

function textField(
  label: string,
  value: string,
  onChange: (v: string) => void,
  placeholder?: string,
) {
  return (
    <Field label={label}>
      <input
        type="text"
        aria-label={label}
        style={INPUT_STYLE}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

function selectField<T extends string>(
  label: string,
  value: T,
  options: readonly T[],
  onChange: (v: T) => void,
) {
  return (
    <Field label={label}>
      <select
        aria-label={label}
        style={INPUT_STYLE}
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
      >
        {options.map((o) => (
          <option key={o} value={o}>
            {o.replace(/_/g, " ")}
          </option>
        ))}
      </select>
    </Field>
  );
}

function ToolForm({
  tool,
  form,
  setForm,
  factorView,
}: {
  tool: QlabTool;
  form: QlabForm;
  setForm: (f: QlabForm) => void;
  factorView: FactorViewKey;
}) {
  const patch = (p: Partial<QlabForm>) => setForm({ ...form, ...p });
  switch (tool) {
    case "signals":
      return (
        <div style={GRID_STYLE}>
          {textField(
            "Universe",
            form.universe,
            (v) => patch({ universe: v }),
            "AAPL, MSFT, BTCUSDT",
          )}
          {selectField(
            "Index constituents",
            form.index,
            ["none", "SPX", "NDX", "DJIA"] as const,
            (v) => patch({ index: v }),
          )}
          {numberField("Index universe size", form.universeSize, (v) => patch({ universeSize: v }), {
            min: 5,
            max: 15,
            step: 1,
          })}
          {numberField("Label horizon (bars)", form.signalHorizon, (v) => patch({ signalHorizon: v }), {
            min: 1,
            max: 60,
            step: 1,
          })}
        </div>
      );
    case "labels":
      return (
        <div style={GRID_STYLE}>
          {textField("Symbol", form.symbol, (v) => patch({ symbol: v }), "AAPL or BTCUSDT")}
          {selectField(
            "Label method",
            form.labelMethod,
            LABEL_METHODS,
            (v) => patch({ labelMethod: v }),
          )}
          {numberField(
            LABEL_METHODS_WITH_SIGMA.includes(form.labelMethod)
              ? "Window (bars)"
              : "Horizon (bars)",
            form.horizon,
            (v) => patch({ horizon: v }),
            { min: LABEL_METHODS_WITH_SIGMA.includes(form.labelMethod) ? 2 : 1, max: 250, step: 1 },
          )}
          {LABEL_METHODS_WITH_SIGMA.includes(form.labelMethod)
            ? numberField("Sigma threshold", form.kSigma, (v) => patch({ kSigma: v }), {
                min: 0.1,
                max: 10,
                step: 0.1,
              })
            : null}
        </div>
      );
    case "factor":
      if (factorView === "library") {
        return (
          <p style={MUTED_TEXT}>
            Click a documented factor to fill it into the expression and score it on the Evaluate view.
          </p>
        );
      }
      if (factorView === "select") {
        return (
          <div style={GRID_STYLE}>
            {textField(
              "Universe",
              form.universe,
              (v) => patch({ universe: v }),
              "AAPL, MSFT, NVDA",
            )}
            {textField(
              "Factors",
              form.selectFactors,
              (v) => patch({ selectFactors: v }),
              "library, or mom_20, rev_5",
            )}
            {textField(
              "Extra expression",
              form.selectExpression,
              (v) => patch({ selectExpression: v }),
              "optional, scored as custom",
            )}
            {numberField("IC horizon (bars)", form.icHorizon, (v) => patch({ icHorizon: v }), {
              min: 1,
              max: 250,
              step: 1,
            })}
            {numberField("Top K", form.topK, (v) => patch({ topK: v }), { min: 1, max: 50, step: 1 })}
            {textField(
              "Processors",
              form.processors,
              (v) => patch({ processors: v }),
              "zscore, winsorize",
            )}
          </div>
        );
      }
      return (
        <div style={GRID_STYLE}>
          {textField(
            "Universe",
            form.universe,
            (v) => patch({ universe: v }),
            "AAPL, MSFT, NVDA",
          )}
          {textField("Expression", form.expression, (v) => patch({ expression: v }))}
          {textField(
            "Processors",
            form.processors,
            (v) => patch({ processors: v }),
            "zscore, winsorize",
          )}
        </div>
      );
    case "topk":
      return (
        <div style={GRID_STYLE}>
          {textField(
            "Universe",
            form.universe,
            (v) => patch({ universe: v }),
            "AAPL, MSFT, NVDA, GOOG",
          )}
          {selectField(
            "Index constituents",
            form.index,
            ["none", "SPX", "NDX", "DJIA"] as const,
            (v) => patch({ index: v }),
          )}
          {numberField("Index universe size", form.universeSize, (v) => patch({ universeSize: v }), {
            min: 5,
            max: 30,
            step: 1,
          })}
          {textField("Score expression", form.expression, (v) => patch({ expression: v }))}
          {numberField("Top K", form.k, (v) => patch({ k: v }), {
            min: 1,
            max: 15,
            step: 1,
          })}
          {numberField("Max drops", form.nDrop, (v) => patch({ nDrop: v }), {
            min: 0,
            max: 15,
            step: 1,
          })}
          {numberField(
            "Rebalance (bars)",
            form.rebalanceEvery,
            (v) => patch({ rebalanceEvery: v }),
            { min: 1, max: 250, step: 1 },
          )}
          {numberField("Walk-forward windows", form.wfWindows, (v) => patch({ wfWindows: v }), {
            min: 1,
            max: 12,
            step: 1,
          })}
        </div>
      );
    case "cfa":
      return (
        <div style={GRID_STYLE}>
          {textField("Symbol", form.symbol, (v) => patch({ symbol: v }), "AAPL")}
          {selectField(
            "Analysis",
            form.analysis,
            ["trend", "bootstrap", "t_test", "permutation", "data_validation", "sample_size"] as CfaAnalysis[],
            (v) => patch({ analysis: v }),
          )}
          {form.analysis === "bootstrap"
            ? selectField("Statistic", form.statistic, ["mean", "median"] as const, (v) =>
                patch({ statistic: v }),
              )
            : null}
          {form.analysis === "data_validation"
            ? numberField("Minimum sample", form.minN, (v) => patch({ minN: v }), {
                min: 3,
                max: 100000,
                step: 1,
              })
            : null}
          {numberField("Sigma (sample size)", form.sigma, (v) => patch({ sigma: v }), {
            min: 0,
            step: "any",
          })}
          {numberField("Margin of error", form.margin, (v) => patch({ margin: v }), {
            min: 0,
            step: "any",
          })}
          {numberField("Confidence", form.confidence, (v) => patch({ confidence: v }), {
            min: 0.5,
            max: 0.999,
            step: 0.005,
          })}
        </div>
      );
    case "toxicity":
      return (
        <div style={GRID_STYLE}>
          {textField("Symbol", form.symbol, (v) => patch({ symbol: v }), "BTCUSDT")}
          {numberField("Trades", form.tradeLimit, (v) => patch({ tradeLimit: v }), {
            min: 50,
            max: 1000,
            step: 1,
          })}
          {numberField("PIN periods", form.periods, (v) => patch({ periods: v }), {
            min: 5,
            max: 100,
            step: 1,
          })}
          {numberField("VPIN buckets", form.buckets, (v) => patch({ buckets: v }), {
            min: 2,
            max: 200,
            step: 1,
          })}
        </div>
      );
    case "book":
      return (
        <div style={GRID_STYLE}>
          {textField("Symbol", form.symbol, (v) => patch({ symbol: v }), "BTCUSDT")}
          {selectField("Side", form.side, ["buy", "sell"] as const, (v) =>
            patch({ side: v }),
          )}
          {numberField("Size (base units)", form.size, (v) => patch({ size: v }), {
            min: 0,
            step: "any",
          })}
        </div>
      );
    case "avs":
      return (
        <div style={GRID_STYLE}>
          {numberField("Mid price", form.mid, (v) => patch({ mid: v }), {
            min: 0,
            step: "any",
          })}
          {numberField("Inventory", form.inventory, (v) => patch({ inventory: v }), {
            step: "any",
          })}
          {numberField("Risk aversion (gamma)", form.gamma, (v) => patch({ gamma: v }), {
            min: 0.000001,
            step: "any",
          })}
          {numberField("Volatility (sigma)", form.sigma, (v) => patch({ sigma: v }), {
            min: 0,
            step: "any",
          })}
          {numberField("Time left", form.timeLeft, (v) => patch({ timeLeft: v }), {
            min: 0,
            step: "any",
          })}
        </div>
      );
  }
}

function Unavailable({ payload }: { payload: QlabPayload | undefined }) {
  return (
    <Empty
      title={statusText(payload?.status)}
      body={
        [payload?.reason, payload?.alternative].filter(Boolean).join(" ") ||
        "Nothing was computed for these inputs. No values are shown."
      }
    />
  );
}

function LabelsView({ payload }: { payload: QlabPayload }) {
  const series: TsSeries[] = useMemo(() => {
    const points = (payload.dates ?? []).map((d, i) => ({
      t: Date.parse(d),
      v: payload.labels?.[i] ?? null,
    }));
    return [{ id: "label", label: "Label", points, kind: "step" }];
  }, [payload.dates, payload.labels]);
  const classRows = Object.entries(payload.class_share ?? {});
  return (
    <>
      <div style={GRID_STYLE}>
        <StatCard label="Method" value={payload.method ? payload.method.replace(/_/g, " ") : "—"} />
        <StatCard
          label="Purge (bars)"
          value={payload.purge_bars ?? "—"}
          caption="Rows before a test block to drop"
        />
        <StatCard
          label="Labelled bars"
          value={(payload.labels ?? []).filter((v) => v !== null).length}
        />
      </div>
      {payload.warnings?.map((w) => (
        <p key={w} style={{ color: "var(--warn)", fontSize: 12, margin: "8px 0" }}>
          {w}
        </p>
      ))}
      {series[0].points.length > 0 ? (
        <TimeSeriesChart
          series={series}
          height={180}
          source={payload.source ?? null}
          asOf={payload.as_of ?? null}
          hidePresets
          hideValueModes
        />
      ) : null}
      <table style={TABLE_STYLE} aria-label="Class balance">
        <thead>
          <tr>
            <th style={CELL_LEFT}>Class</th>
            <th style={CELL_RIGHT}>Share</th>
            <th style={CELL_RIGHT}>Count</th>
          </tr>
        </thead>
        <tbody>
          {classRows.map(([k, share]) => (
            <tr key={k}>
              <td style={CELL_LEFT}>{labelName(k)}</td>
              <td style={CELL_RIGHT}>{fmtPct(share, 1)}</td>
              <td style={CELL_RIGHT}>{payload.class_counts?.[k] ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function FactorView({ payload }: { payload: QlabPayload }) {
  return (
    <>
      <div style={GRID_STYLE}>
        <StatCard
          label="Rank IC (mean)"
          value={fmtNum(payload.ic?.mean_ic, 3)}
          caption={
            payload.ic ? `${payload.ic.dates} dates` : "Set an IC horizon to compute"
          }
        />
        <StatCard label="IC IR" value={fmtNum(payload.ic?.ic_ir, 2)} />
        <StatCard
          label="Missing symbols"
          value={
            payload.missing_symbols?.length ? payload.missing_symbols.join(", ") : "none"
          }
        />
      </div>
      <table style={TABLE_STYLE} aria-label="Latest factor scores">
        <thead>
          <tr>
            <th style={CELL_RIGHT}>Rank</th>
            <th style={CELL_LEFT}>Symbol</th>
            <th style={CELL_RIGHT}>Score</th>
          </tr>
        </thead>
        <tbody>
          {(payload.scores ?? []).map((row) => (
            <tr key={row.symbol}>
              <td style={CELL_RIGHT}>{row.rank}</td>
              <td style={CELL_LEFT}>{row.symbol}</td>
              <td style={CELL_RIGHT}>{fmtNum(row.score, 4)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {payload.processor_stats?.length ? <ProcessorStatsTable steps={payload.processor_stats} /> : null}
    </>
  );
}

function stepCells(step: ProcessorStep) {
  return (
    <>
      <td style={CELL_RIGHT}>{step.n ?? "—"}</td>
      <td style={CELL_RIGHT}>{fmtNum(step.mean, 4)}</td>
      <td style={CELL_RIGHT}>{fmtNum(step.std, 4)}</td>
      <td style={CELL_RIGHT}>{fmtNum(step.min, 4)}</td>
      <td style={CELL_RIGHT}>{fmtNum(step.max, 4)}</td>
    </>
  );
}

/** Before and after statistics of each processor, one row per side (n is the finite count). */
function ProcessorStatsTable({ steps }: { steps: ProcessorStat[] }) {
  return (
    <table style={TABLE_STYLE} aria-label="Processor statistics">
      <thead>
        <tr>
          <th style={CELL_LEFT}>Processor</th>
          <th style={CELL_LEFT}>Side</th>
          <th style={CELL_RIGHT}>n</th>
          <th style={CELL_RIGHT}>Mean</th>
          <th style={CELL_RIGHT}>Std</th>
          <th style={CELL_RIGHT}>Min</th>
          <th style={CELL_RIGHT}>Max</th>
        </tr>
      </thead>
      <tbody>
        {steps.map((step, index) => (
          <Fragment key={`${step.processor}-${index}`}>
            <tr>
              <td style={CELL_LEFT} rowSpan={2}>{step.processor}</td>
              <td style={CELL_LEFT}>before</td>
              {stepCells(step.before)}
            </tr>
            <tr>
              <td style={CELL_LEFT}>after</td>
              {stepCells(step.after)}
            </tr>
          </Fragment>
        ))}
      </tbody>
    </table>
  );
}

/** Factor library browser: every documented formula with its family, description and citation. */
function LibraryView({ payload, onUse }: { payload: QlabPayload; onUse: (factor: LibraryFactor) => void }) {
  const factors = payload.factors ?? [];
  return (
    <>
      <p style={MUTED_TEXT}>
        {payload.count ?? factors.length} documented factors across {(payload.families ?? []).join(", ") || "—"}.
        Each formula is checked against the expression whitelist before it is offered.
      </p>
      <ul aria-label="Factor library" style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {factors.map((factor) => (
          <li key={factor.name} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
            <button
              type="button"
              style={PICK_BUTTON}
              aria-label={`Use ${factor.name}`}
              disabled={factor.valid === false}
              onClick={() => onUse(factor)}
            >
              <span style={{ fontSize: 13, color: "var(--text-primary)" }}>
                <strong>{factor.name}</strong>{" "}
                <span style={{ color: "var(--text-mute)", fontSize: 12 }}>{factor.family}</span>
              </span>
              <span style={MONO_TEXT}>{factor.expression}</span>
              <span style={MUTED_TEXT}>{factor.description}</span>
              <span style={{ ...MUTED_TEXT, fontStyle: "italic" }}>{factor.citation}</span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Feature selection: factors ranked by |mean rank IC| over the IC horizon, with the top-K picked. */
function SelectView({ payload }: { payload: QlabPayload }) {
  const rows = payload.ranking ?? [];
  const selected = payload.selected ?? [];
  return (
    <>
      <div style={GRID_STYLE}>
        <StatCard
          label="Factors scored"
          value={String(rows.length)}
          caption={`IC horizon ${payload.ic_horizon ?? "—"} bars`}
        />
        <StatCard
          label="Selected"
          value={String(selected.length)}
          caption={selected.length ? selected.join(", ") : `top ${payload.top_k ?? "—"} by |IC|`}
        />
        <StatCard
          label="Missing symbols"
          value={payload.missing_symbols?.length ? payload.missing_symbols.join(", ") : "none"}
        />
      </div>
      {payload.unknown_factors?.length ? (
        <p style={{ ...MUTED_TEXT, color: "var(--warn)" }}>
          Unknown factor names: {payload.unknown_factors.join(", ")}
        </p>
      ) : null}
      <table style={TABLE_STYLE} aria-label="Feature selection by IC">
        <thead>
          <tr>
            <th style={CELL_RIGHT}>Rank</th>
            <th style={CELL_LEFT}>Factor</th>
            <th style={CELL_RIGHT}>Mean rank IC</th>
            <th style={CELL_RIGHT}>IC IR</th>
            <th style={CELL_RIGHT}>Dates</th>
            <th style={CELL_LEFT}>Direction</th>
            <th style={CELL_LEFT}>Selected</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.name} title={row.reason ?? row.description}>
              <td style={CELL_RIGHT}>{row.rank ?? "—"}</td>
              <td style={CELL_LEFT}>{row.name}</td>
              <td style={CELL_RIGHT}>{fmtNum(row.mean_ic, 3)}</td>
              <td style={CELL_RIGHT}>{fmtNum(row.ic_ir, 2)}</td>
              <td style={CELL_RIGHT}>{row.status === "ok" ? row.dates : "—"}</td>
              <td style={CELL_LEFT}>{row.direction ?? (row.reason ? labelName(row.status) : "—")}</td>
              <td style={CELL_LEFT}>{row.selected ? "yes" : "no"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p style={MUTED_TEXT}>
        Ranked by the absolute mean rank IC; a negative direction means the factor works when read the other way.
        Factors with no measurable IC are listed last and not ranked.
      </p>
    </>
  );
}

type TopkDetail = "equity" | "windows";

const TOPK_DETAIL_OPTIONS = [
  { id: "equity" as const, label: "Equity and holdings" },
  { id: "windows" as const, label: "Walk-forward and turnover" },
];

function TopkView({ payload }: { payload: QlabPayload }) {
  const [detail, setDetail] = useState<TopkDetail>("equity");
  const series: TsSeries[] = useMemo(() => {
    const points = (payload.dates ?? []).map((d, i) => ({
      t: Date.parse(d),
      v: payload.equity?.[i] ?? null,
    }));
    return [{ id: "equity", label: "Equity (start 1.0)", points, kind: "line" }];
  }, [payload.dates, payload.equity]);
  const s = payload.summary;
  return (
    <>
      <div style={GRID_STYLE}>
        <StatCard label="Total return" value={fmtPct(s?.total_return, 2)} />
        <StatCard label="Max drawdown" value={fmtPct(s?.max_drawdown, 2)} />
        <StatCard
          label="Avg turnover"
          value={fmtPct(s?.avg_turnover, 1)}
          caption="per rebalance"
        />
        <StatCard
          label="Priced-name gaps"
          value={s?.missing_name_periods ?? "—"}
          caption="holdings without a price"
        />
      </div>
      <Segmented
        options={TOPK_DETAIL_OPTIONS}
        value={detail}
        onChange={setDetail}
        ariaLabel="Rotation detail"
      />
      {detail === "equity" ? (
        <>
          <TimeSeriesChart
            series={series}
            height={200}
            source={payload.source ?? "yfinance"}
            asOf={payload.as_of ?? null}
            hidePresets
            hideValueModes
          />
          <TopkHoldings payload={payload} />
        </>
      ) : (
        <TopkWindows payload={payload} />
      )}
    </>
  );
}

/**
 * Walk-forward windows (sequential out-of-sample slices of the rotation path) and the
 * turnover per rebalance. Gaps stay gaps: an unmeasured window shows a dash and its reason.
 */
function TopkWindows({ payload }: { payload: QlabPayload }) {
  const rows = useMemo(() => topkWindowRows(payload.walk_forward?.windows), [payload.walk_forward]);
  const turnover = useMemo(
    () => topkTurnoverSeries(payload.dates, payload.turnover),
    [payload.dates, payload.turnover],
  );
  const columns = useMemo<DataGridColumn<TopkWindowRow>[]>(
    () => [
      { key: "window", header: "Window", width: 80, render: (r) => r.window },
      { key: "period", header: "Period", width: 220, render: (r) => r.period },
      {
        key: "oosReturn",
        header: "OOS return",
        numeric: true,
        width: 110,
        render: (r) => (
          <span title={r.reason ?? undefined}>
            {fmtPct(r.oosReturn, 2)}
            {r.reason ? (
              <span style={{ display: "block", fontSize: 11, color: "var(--text-mute)" }}>{r.reason}</span>
            ) : null}
          </span>
        ),
      },
      {
        key: "maxDrawdown",
        header: "Max drawdown",
        numeric: true,
        width: 120,
        render: (r) => fmtPct(r.maxDrawdown, 2),
      },
      {
        key: "sharpe",
        header: "Sharpe",
        numeric: true,
        width: 90,
        render: (r) => fmtNum(r.sharpe, 2),
      },
      {
        key: "avgTurnover",
        header: "Avg turnover",
        numeric: true,
        width: 120,
        render: (r) => fmtPct(r.avgTurnover, 1),
      },
    ],
    [],
  );
  const wf = payload.walk_forward;
  const windowCount = rows.length;
  return (
    <>
      <p data-testid="qlab-topk-wf-note" style={MUTED_TEXT}>
        {windowCount} walk-forward windows. {wf?.note ?? ""} Source: {payload.source ?? "yfinance"}, as of{" "}
        {payload.as_of ?? "—"}.
      </p>
      {windowCount > 0 ? (
        <DataGrid
          columns={columns}
          rows={rows}
          rowKey={(r) => r.key}
          density="compact"
          ariaLabel="Walk-forward windows"
          keyboardNavigable
        />
      ) : (
        <Empty title="No walk-forward windows" body="The rotation did not produce enough rebalances to split." />
      )}
      {turnover.categories.length > 0 ? (
        <BarChart
          title="Turnover per rebalance"
          subtitle="Share of the K positions replaced at each rebalance; the first build is 100%"
          categories={turnover.categories}
          series={[{ id: "turnover", label: "Turnover", values: turnover.values }]}
          valueFormat={{ suffix: "%", decimals: 0 }}
          showValues="never"
          height={180}
          source={payload.source ?? "yfinance"}
          asOf={payload.as_of ?? null}
          exportName="qlab-topk-turnover"
          testId="qlab-topk-turnover"
        />
      ) : null}
    </>
  );
}

/**
 * Holdings over time from the backend's own rebalance log: one row per name held at
 * any rebalance, one column per rebalance, cell = equal weight held (0 = not held).
 */
function TopkHoldings({ payload }: { payload: QlabPayload }) {
  const matrix = useMemo(() => holdingsMatrix(payload.holdings), [payload.holdings]);
  const isIndex = typeof payload.universe_source === "string" && payload.universe_source.startsWith("index");
  return (
    <>
      {isIndex ? (
        <div data-testid="qlab-topk-universe" style={{ fontSize: 12, color: "var(--text-mute)" }}>
          <p style={{ margin: 0 }}>
            Universe: {payload.index} index, {payload.index_members_used ?? "?"} of{" "}
            {payload.index_members_total ?? "?"} members. {payload.universe_note ?? ""}
          </p>
          {payload.index_ranking_cap_reason ? (
            <p data-testid="qlab-topk-cap" style={{ margin: "4px 0 0" }}>
              {payload.index_ranking_cap_reason}
            </p>
          ) : null}
          {payload.index_selection_bias_note ? (
            <p data-testid="qlab-topk-bias" style={{ margin: "4px 0 0" }}>
              {payload.index_selection_bias_note}
            </p>
          ) : null}
        </div>
      ) : null}
      {matrix.symbols.length > 0 ? (
        <Heatmap
          rows={matrix.symbols}
          cols={matrix.dates}
          values={matrix.values}
          scale="sequential"
          domain={{ min: 0, max: 1 }}
          cellLabels="never"
          colorLegend
          title="Holdings over time"
          subtitle="Equal weight held at each rebalance; 0 means not held"
          height={Math.min(360, 40 + matrix.symbols.length * 22)}
          source={payload.index_source ?? payload.source ?? "yfinance"}
          asOf={payload.as_of ?? undefined}
          exportName="qlab-topk-holdings"
          testId="qlab-topk-holdings"
        />
      ) : null}
    </>
  );
}

const COUNT_KEYS = new Set([
  "n",
  "dof",
  "n_boot",
  "n_perm",
  "dates",
  "n_total",
  "n_finite",
  "n_missing",
  "n_non_finite",
  "n_duplicate_dates",
  "min_n",
  "trades",
  "buckets_completed",
  "buckets_requested",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function statValue(key: string, value: unknown): string {
  if (key.includes("p_value")) return fmtPValue(value);
  if (typeof value === "number") {
    if (COUNT_KEYS.has(key) && Number.isInteger(value)) return String(value);
    return fmtNum(value, 6);
  }
  if (value === null || value === undefined) return "—";
  return String(value);
}

function StatsTable({ caption, rows }: { caption: string; rows: [string, unknown][] }) {
  return (
    <table style={TABLE_STYLE} aria-label={caption}>
      <caption style={{ textAlign: "left", fontSize: 12, color: "var(--text-mute)", padding: "4px 0" }}>
        {caption}
      </caption>
      <tbody>
        {rows.map(([k, v]) => (
          <tr key={k}>
            <td style={CELL_LEFT}>{k.replace(/_/g, " ")}</td>
            <td style={CELL_RIGHT}>{statValue(k, v)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function AnalysisNote({ analysis }: { analysis: string | undefined }) {
  const note = analysis ? CFA_NOTES[analysis] : undefined;
  if (!note) return null;
  return (
    <div style={{ fontSize: 12, color: "var(--text-mute)", lineHeight: 1.5 }} aria-label="How to read this analysis">
      <p style={{ margin: "0 0 4px" }}>{note.nullHypothesis}</p>
      <p style={{ margin: "0 0 4px" }}>Test: {note.test}</p>
      <p style={{ margin: 0 }}>Reading: {note.reading}</p>
    </div>
  );
}

/** Flat results (t-test, bootstrap, permutation, sample size) form one table; the trend
 *  result nests a model per section (linear, quadratic), each rendered as its own table. */
function StatsView({ payload }: { payload: QlabPayload }) {
  const result = payload.result;
  if (!isRecord(result)) return <Unavailable payload={payload} />;
  const flat = Object.entries(result).filter(
    ([k, v]) => !isRecord(v) && !Array.isArray(v) && k !== "statistic",
  ) as [string, unknown][];
  const nested = Object.entries(result).filter(([, v]) => isRecord(v)) as [string, Record<string, unknown>][];
  const warnings = Array.isArray(result.warnings) ? (result.warnings as unknown[]).map(String) : [];
  const statistic = typeof result.statistic === "string" ? result.statistic : null;
  return (
    <>
      <AnalysisNote analysis={payload.analysis} />
      {statistic ? (
        <p style={{ fontSize: 12, color: "var(--text-mute)", margin: 0 }}>Resampled statistic: {statistic}</p>
      ) : null}
      {warnings.length > 0 ? (
        <ul aria-label="Data warnings" style={{ margin: 0, paddingLeft: 18, color: "var(--warn)", fontSize: 12 }}>
          {warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      ) : null}
      {flat.length > 0 ? <StatsTable caption="Statistics" rows={flat} /> : null}
      {nested.map(([name, model]) => (
        <StatsTable
          key={name}
          caption={`${name.replace(/_/g, " ")} trend`}
          rows={Object.entries(model)}
        />
      ))}
    </>
  );
}

function BookView({ payload }: { payload: QlabPayload }) {
  const w = payload.walk;
  return (
    <div style={GRID_STYLE}>
      <StatCard
        label="Average fill"
        value={fmtNum(w?.avg_fill, 4)}
        caption={w?.best_price != null ? `touch ${fmtNum(w.best_price, 4)}` : undefined}
      />
      <StatCard label="Slippage" value={fmtBps(w?.slippage_bps, 1)} caption="vs touch" />
      <StatCard
        label="Filled"
        value={fmtNum(w?.filled, 6)}
        caption={
          w ? `${w.levels_used} levels, ${fmtNum(w.unfilled, 6)} unfilled` : undefined
        }
      />
      <StatusSection label="depth" value={statusText(w?.status)} />
    </div>
  );
}

function SignalsView({ payload }: { payload: QlabPayload }) {
  const rows = payload.rows ?? [];
  const staleCount = rows.filter((r) => r.stale === true).length;
  return (
    <>
      <div style={GRID_STYLE}>
        <StatCard
          label="Scored"
          value={`${payload.scored ?? 0} of ${payload.universe_size ?? rows.length}`}
          caption="symbols with a model score"
        />
        <StatCard
          label="Stale"
          value={staleCount}
          caption="newest bar older than one interval"
        />
        <StatCard
          label="Label horizon"
          value={payload.signal_horizon != null ? `${payload.signal_horizon} bar(s)` : "—"}
          caption={`bar ${payload.interval ?? "1d"}`}
        />
      </div>
      <table style={TABLE_STYLE} aria-label="Ranked signals">
        <thead>
          <tr>
            <th style={CELL_RIGHT}>Rank</th>
            <th style={CELL_LEFT}>Symbol</th>
            <th style={CELL_RIGHT}>Score</th>
            <th style={CELL_RIGHT}>OOS hit rate</th>
            <th style={CELL_LEFT}>Last bar</th>
            <th style={CELL_LEFT}>Freshness</th>
            <th style={CELL_LEFT}>Links</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.symbol}>
              <td style={CELL_RIGHT}>{row.rank ?? "—"}</td>
              <td style={CELL_LEFT}>
                {row.symbol}
                {row.score === null && row.reason ? (
                  <div style={{ fontSize: 11, color: "var(--text-mute)" }}>{row.reason}</div>
                ) : null}
              </td>
              <td style={CELL_RIGHT} title={row.score_method ?? undefined}>
                {fmtScore(row.score)}
              </td>
              <td style={CELL_RIGHT}>
                <div>{fmtPct(row.oos_hit_rate, 1)}</div>
                <div style={{ fontSize: 11, color: "var(--text-mute)" }}>
                  {fmtInterval(row.oos_hit_rate_ci95)}
                  {row.oos_scored != null ? `, n ${row.oos_scored}` : ""}
                </div>
              </td>
              <td style={CELL_LEFT}>{row.last_bar ? row.last_bar.slice(0, 10) : "—"}</td>
              <td style={CELL_LEFT}>
                {row.stale === null ? (
                  "—"
                ) : (
                  <Pill tone={row.stale ? "warn" : "positive"} variant="soft" withDot={false}>
                    {row.stale ? `Stale, ${fmtAge(row.age_seconds)} old` : "Fresh"}
                  </Pill>
                )}
              </td>
              <td style={CELL_LEFT}>
                {(row.links ?? []).map((link) => (
                  <button
                    key={`${link.code}-${link.mode ?? ""}`}
                    type="button"
                    onClick={() => openFunctionTarget(link.code, row.symbol, link.mode)}
                    style={{
                      background: "none",
                      border: "none",
                      padding: "0 6px 0 0",
                      color: "var(--accent)",
                      cursor: "pointer",
                      fontSize: 12,
                    }}
                  >
                    {link.label}
                  </button>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p style={{ fontSize: 12, color: "var(--text-mute)", margin: 0 }}>
        Score is the latest-bar model output in [-1, 1]; a dash means no score, not zero. The hit
        rate is measured on the model's test split with a 95% Wilson interval. Ranking is by score,
        highest first.
      </p>
      {payload.backends && payload.backends.length > 0 ? (
        <p style={{ fontSize: 12, color: "var(--text-mute)", margin: 0 }}>
          Model backend: {payload.backends.join(", ")}.
          {payload.score_note ? ` ${payload.score_note}` : ""}
        </p>
      ) : null}
    </>
  );
}

function ToxicityView({ payload }: { payload: QlabPayload }) {
  const v = payload.vpin;
  const p = payload.pin;
  const sample = payload.sample;
  return (
    <>
      <div style={GRID_STYLE}>
        <StatCard
          label="VPIN"
          value={fmtNum(v?.value, 3)}
          caption={v ? `${v.buckets_completed} of ${v.buckets_requested} volume buckets` : "Not estimated for this window"}
        />
        <StatCard
          label="PIN"
          value={fmtPct(p?.value, 1)}
          caption={p ? `${p.periods} periods, ${p.trades} trades` : "Not estimated for this window"}
        />
        <StatCard
          label="Trades in window"
          value={sample ? sample.trades : "—"}
          caption={
            sample?.window_seconds != null
              ? `${fmtNum(sample.window_seconds / 60, 1)} minutes of the latest prints`
              : undefined
          }
        />
      </div>
      <table style={TABLE_STYLE} aria-label="Toxicity estimates">
        <tbody>
          <tr>
            <td style={CELL_LEFT}>VPIN formula</td>
            <td style={CELL_LEFT}>{v?.formula ?? "—"}</td>
          </tr>
          <tr>
            <td style={CELL_LEFT}>PIN formula</td>
            <td style={CELL_LEFT}>{p?.formula ?? "—"}</td>
          </tr>
          <tr>
            <td style={CELL_LEFT}>PIN estimate</td>
            <td style={CELL_LEFT}>{p ? p.estimator : "—"}</td>
          </tr>
          <tr>
            <td style={CELL_LEFT}>Window</td>
            <td style={CELL_LEFT}>
              {sample?.window_start && sample.window_end ? `${sample.window_start} to ${sample.window_end}` : "—"}
            </td>
          </tr>
        </tbody>
      </table>
      {payload.notes?.map((n) => (
        <p key={n} style={{ color: "var(--warn)", fontSize: 12, margin: "4px 0" }}>
          {n}
        </p>
      ))}
      <p style={{ fontSize: 12, color: "var(--text-mute)", marginTop: 8 }}>
        Model of flow, not trading advice. VPIN and PIN describe the recent trade tape under the model; they are
        not a signal to trade. Source: Binance public aggregate trades.
      </p>
    </>
  );
}

function QuotesView({ payload }: { payload: QlabPayload }) {
  const q = payload.quotes;
  return (
    <>
      <div style={GRID_STYLE}>
        <StatCard label="Bid" value={fmtNum(q?.bid, 4)} />
        <StatCard label="Ask" value={fmtNum(q?.ask, 4)} />
        <StatCard label="Reservation" value={fmtNum(q?.reservation_price, 4)} />
        <StatCard
          label="Spread"
          value={fmtBps(q?.spread_bps, 1)}
          caption={`k = ${fmtNum(q?.k, 2)} (assumption)`}
        />
      </div>
      <p style={{ fontSize: 12, color: "var(--text-mute)", marginTop: 8 }}>
        Model output from the inputs above, not trading advice. Arrival intensity k is an
        assumption.
      </p>
    </>
  );
}

export function QLABPane({ symbol }: FunctionPaneProps) {
  const [tool, setTool] = useState<QlabTool>("labels");
  const [factorView, setFactorView] = useState<FactorViewKey>("evaluate");
  const [form, setForm] = useState<QlabForm>({
    ...DEFAULT_QLAB_FORM,
    symbol: symbol ?? "",
  });
  // A signal-table link (for example "Factor IC") opens this pane on a specific tool and symbol.
  // The hand-off is taken on mount and whenever one is queued while the pane is already open.
  useEffect(() => {
    const apply = () => {
      const pending = takeFunctionMode("QLAB");
      if (!pending || !QLAB_TOOLS.some((t) => t.id === pending.mode)) return;
      setTool(pending.mode as QlabTool);
      if (pending.symbol) setForm((current) => ({ ...current, symbol: pending.symbol ?? current.symbol }));
    };
    apply();
    window.addEventListener(FUNCTION_MODE_HANDOFF_EVENT, apply);
    return () => window.removeEventListener(FUNCTION_MODE_HANDOFF_EVENT, apply);
  }, []);
  const params = useMemo(() => {
    if (tool !== "factor") return buildQlabParams(tool, form);
    if (factorView === "library") return buildQlabLibraryParams();
    if (factorView === "select") return buildQlabSelectParams(form);
    return buildQlabParams(tool, form);
  }, [tool, form, factorView]);
  const { state, data } = useFunction<QlabPayload>({ code: "QLAB", params, enabled: true });
  const payload = data?.data as QlabPayload | undefined;
  const meta = QLAB_TOOLS.find((t) => t.id === tool);
  // A book walk that exceeds displayed depth still prices the filled part; show it with its named state.
  const computed =
    isComputed(payload?.status) ||
    (tool === "book" && payload?.status === "exceeds_displayed_depth");

  let body: ReactNode;
  if (!payload) {
    body =
      state === "error" ? (
        <Empty
          title="Could not run this tool"
          body="The request failed, so no values are shown. The status above names the state."
        />
      ) : (
        <Empty title="Loading" body="Running the selected tool." />
      );
  } else if (!computed) {
    body = <Unavailable payload={payload} />;
  } else if (tool === "labels") {
    body = <LabelsView payload={payload} />;
  } else if (tool === "factor" && factorView === "library") {
    body = (
      <LibraryView
        payload={payload}
        onUse={(factor) => {
          setForm((current) => ({ ...current, expression: factor.expression }));
          setFactorView("evaluate");
        }}
      />
    );
  } else if (tool === "factor" && factorView === "select") {
    body = <SelectView payload={payload} />;
  } else if (tool === "factor") {
    body = <FactorView payload={payload} />;
  } else if (tool === "topk") {
    body = <TopkView payload={payload} />;
  } else if (tool === "cfa") {
    body = <StatsView payload={payload} />;
  } else if (tool === "book") {
    body = <BookView payload={payload} />;
  } else if (tool === "signals") {
    body = <SignalsView payload={payload} />;
  } else if (tool === "toxicity") {
    body = <ToxicityView payload={payload} />;
  } else {
    body = <QuotesView payload={payload} />;
  }

  return (
    <Pane>
      <PaneHeader
        code="QLAB"
        title="Quant lab"
        subtitle={meta?.note}
        trailing={
          <FunctionControlGroup>
            <Segmented
              ariaLabel="Quant tool"
              options={QLAB_TOOLS.map((t) => ({ id: t.id, label: t.label }))}
              value={tool}
              onChange={(v) => setTool(v)}
            />
            <LoadStatePill state={state} status={payload?.status} />
          </FunctionControlGroup>
        }
      />
      <PaneBody>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {tool === "factor" ? (
            <Segmented
              ariaLabel="Factor view"
              options={FACTOR_VIEWS.map((view) => ({ id: view.id, label: view.label }))}
              value={factorView}
              onChange={(v) => setFactorView(v)}
            />
          ) : null}
          <ToolForm tool={tool} form={form} setForm={setForm} factorView={factorView} />
          {body}
        </div>
      </PaneBody>
      <PaneFooter>
        <StatusSection label="source" value={payload?.source ?? "—"} />
        <StatusDivider />
        <StatusSection label="as of" value={payload?.as_of ?? "—"} />
        <StatusDivider />
        <Pill tone="muted" variant="soft" withDot={false}>
          {statusText(payload?.status)}
        </Pill>
      </PaneFooter>
    </Pane>
  );
}
