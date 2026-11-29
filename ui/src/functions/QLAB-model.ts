/**
 * QLAB view model: tool catalogue, parameter building and honest formatting.
 *
 * Nothing here invents a number. A null or missing value formats as an em dash,
 * and a status that is not "ok" is shown as its named state, never as zero.
 */

export type QlabTool = "labels" | "factor" | "topk" | "cfa" | "book" | "avs" | "signals";

export const QLAB_TOOLS: ReadonlyArray<{ id: QlabTool; label: string; note: string }> = [
  { id: "labels", label: "Labels", note: "Supervised targets with purge length" },
  { id: "factor", label: "Factors", note: "Expression scores over a universe" },
  { id: "topk", label: "Rotation", note: "TopK-Dropout equity and turnover" },
  { id: "cfa", label: "Statistics", note: "Trend, bootstrap, tests, sample size" },
  { id: "book", label: "Book walk", note: "Slippage on the live Binance ladder" },
  { id: "avs", label: "Quotes", note: "Avellaneda-Stoikov market-making model" },
  { id: "signals", label: "Signals", note: "Ranked universe: model score, hit rate, freshness" },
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
  signalHorizon: number;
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
  signalHorizon: 1,
};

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
    case "signals":
      return {
        mode: "signals",
        universe: form.universe,
        signal_horizon: form.signalHorizon,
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
    case "model_unavailable":
      return "Model gave no score: nothing shown";
    case "insufficient_history":
      return "Not enough history to score this symbol";
    case "model_error":
      return "The model failed for this symbol: no score";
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

/** A signed model score in [-1, 1] with three decimals and an explicit sign. Null is a dash. */
export function fmtScore(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${value.toFixed(3)}`;
}

/** A 95% interval as "[low, high]" with percentages. Missing bounds show a dash. */
export function fmtInterval(value: unknown): string {
  if (!Array.isArray(value) || value.length !== 2) return "—";
  const [lo, hi] = value;
  if (typeof lo !== "number" || typeof hi !== "number") return "—";
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return "—";
  return `[${(lo * 100).toFixed(1)}%, ${(hi * 100).toFixed(1)}%]`;
}

/** Age of the newest bar as a compact duration such as "3d 4h" or "12h". Null is a dash. */
export function fmtAge(seconds: unknown): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "—";
  const hours = Math.floor(seconds / 3600);
  const days = Math.floor(hours / 24);
  if (days >= 1) return `${days}d ${hours % 24}h`;
  if (hours >= 1) return `${hours}h`;
  return `${Math.max(1, Math.floor(seconds / 60))}m`;
}

