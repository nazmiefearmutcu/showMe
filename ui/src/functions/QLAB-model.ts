/**
 * QLAB view model: tool catalogue, parameter building and honest formatting.
 *
 * Nothing here invents a number. A null or missing value formats as an em dash,
 * and a status that is not "ok" is shown as its named state, never as zero.
 */

export type QlabTool = "labels" | "factor" | "topk" | "cfa" | "book" | "avs";

export const QLAB_TOOLS: ReadonlyArray<{ id: QlabTool; label: string; note: string }> = [
  { id: "labels", label: "Labels", note: "Supervised targets with purge length" },
  { id: "factor", label: "Factors", note: "Expression scores over a universe" },
  { id: "topk", label: "Rotation", note: "TopK-Dropout equity and turnover" },
  { id: "cfa", label: "Statistics", note: "Trend, bootstrap, tests, sample size" },
  { id: "book", label: "Book walk", note: "Slippage on the live Binance ladder" },
  { id: "avs", label: "Quotes", note: "Avellaneda-Stoikov market-making model" },
];

export interface QlabForm {
  symbol: string;
  universe: string;
  expression: string;
  processors: string;
  labelMethod: "triple_barrier" | "fixed_horizon" | "trend_scanning";
  horizon: number;
  k: number;
  nDrop: number;
  rebalanceEvery: number;
  analysis: "trend" | "bootstrap_mean" | "t_test" | "permutation" | "sample_size";
  side: "buy" | "sell";
  size: number;
  mid: number;
  inventory: number;
  gamma: number;
  sigma: number;
  timeLeft: number;
  margin: number;
  confidence: number;
  /** Factors sub-view: forward bars for the rank IC used to rank the factors. */
  icHorizon: number;
  /** Factors sub-view: how many of the ranked factors to select. */
  topK: number;
  /** Factors sub-view: 'library' (all documented factors) or comma-separated library names. */
  selectFactors: string;
  /** Factors sub-view: an optional user expression scored as the custom factor. Empty = none. */
  selectExpression: string;
}

export const DEFAULT_QLAB_FORM: QlabForm = {
  symbol: "",
  universe: "",
  expression: "ts_mean(close, 20) / close",
  processors: "",
  labelMethod: "triple_barrier",
  horizon: 10,
  k: 5,
  nDrop: 1,
  rebalanceEvery: 5,
  analysis: "trend",
  side: "buy",
  size: 1,
  mid: 100,
  inventory: 0,
  gamma: 0.1,
  sigma: 0.02,
  timeLeft: 1,
  margin: 0.01,
  confidence: 0.95,
  icHorizon: 5,
  topK: 5,
  selectFactors: "library",
  selectExpression: "",
};

/** Factors sub-views: evaluate one expression, browse the documented library, or select by IC. */
export type FactorViewKey = "evaluate" | "library" | "select";

export const FACTOR_VIEWS: ReadonlyArray<{ id: FactorViewKey; label: string }> = [
  { id: "evaluate", label: "Evaluate" },
  { id: "library", label: "Library" },
  { id: "select", label: "Select" },
];

/** Library browser: the backend lists every documented factor (no provider call). */
export function buildQlabLibraryParams(): Record<string, unknown> {
  return { mode: "library" };
}

/** Feature selection: score the chosen library factors (plus an optional expression) by rank IC. */
export function buildQlabSelectParams(form: QlabForm): Record<string, unknown> {
  const params: Record<string, unknown> = {
    mode: "select",
    universe: form.universe,
    factors: form.selectFactors.trim() || "library",
    ic_horizon: form.icHorizon,
    top_k: form.topK,
    processors: form.processors,
  };
  const custom = form.selectExpression.trim();
  if (custom) params.expression = custom;
  return params;
}

/** Build the backend params for one tool from the form. Only the keys that tool reads are sent. */
export function buildQlabParams(tool: QlabTool, form: QlabForm): Record<string, unknown> {
  switch (tool) {
    case "labels":
      return {
        mode: "labels",
        symbol: form.symbol.trim().toUpperCase(),
        label_method: form.labelMethod,
        horizon: form.horizon,
      };
    case "factor":
      return {
        mode: "factor",
        universe: form.universe,
        expression: form.expression,
        processors: form.processors,
      };
    case "topk":
      return {
        mode: "topk",
        universe: form.universe,
        expression: form.expression,
        k: form.k,
        n_drop: form.nDrop,
        rebalance_every: form.rebalanceEvery,
      };
    case "cfa":
      return {
        mode: "cfa",
        symbol: form.symbol.trim().toUpperCase(),
        analysis: form.analysis,
        sigma: form.sigma,
        margin: form.margin,
        confidence: form.confidence,
      };
    case "book":
      return {
        mode: "book",
        symbol: form.symbol.trim().toUpperCase(),
        side: form.side,
        size: form.size,
      };
    case "avs":
      return {
        mode: "avs",
        mid: form.mid,
        inventory: form.inventory,
        gamma: form.gamma,
        sigma: form.sigma,
        time_left: form.timeLeft,
      };
  }
}

export function fmtNum(value: unknown, digits = 4): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return value.toFixed(digits);
}

export function fmtPct(value: unknown, digits = 2): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(digits)}%`;
}

export function fmtBps(value: unknown, digits = 1): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${value.toFixed(digits)} bps`;
}

export function fmtPValue(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (value < 0.0001) return "< 0.0001";
  return value.toFixed(4);
}

/** Human text for a backend status. Anything unknown is shown verbatim, never mapped to a success state. */
export function statusText(status: unknown): string {
  switch (status) {
    case "ok":
      return "Computed";
    case "full":
      return "Filled";
    case "needs_input":
      return "Input needed";
    case "invalid_input":
      return "Invalid input";
    case "provider_unavailable":
      return "Provider unavailable: nothing computed";
    case "no_data":
      return "No data for this symbol or range";
    case "empty":
      return "No results in this range";
    case "insufficient_universe":
      return "Universe too small: need more priced symbols";
    case "exceeds_displayed_depth":
      return "Size exceeds displayed depth; only the filled part is priced";
    case "no_depth":
      return "No displayed depth on this side";
    default:
      return typeof status === "string" && status
        ? status.replace(/_/g, " ")
        : "Unknown state";
  }
}

export function isComputed(status: unknown): boolean {
  return status === "ok" || status === "full";
}

/** Map label values to readable names for the class-share table. */
export function labelName(value: string): string {
  if (value === "1") return "Up (+1)";
  if (value === "-1") return "Down (-1)";
  if (value === "0") return "Flat (0)";
  return value;
}
