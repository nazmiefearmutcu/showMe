/**
 * QLAB view model: tool catalogue, parameter building and honest formatting.
 *
 * Nothing here invents a number. A null or missing value formats as an em dash,
 * and a status that is not "ok" is shown as its named state, never as zero.
 */

export type QlabTool = "labels" | "factor" | "topk" | "cfa" | "book" | "avs" | "toxicity";

export type CfaAnalysis =
  | "trend"
  | "bootstrap"
  | "t_test"
  | "permutation"
  | "data_validation"
  | "sample_size";

export const QLAB_TOOLS: ReadonlyArray<{ id: QlabTool; label: string; note: string }> = [
  { id: "labels", label: "Labels", note: "Supervised targets with purge length" },
  { id: "factor", label: "Factors", note: "Expression scores over a universe" },
  { id: "topk", label: "Rotation", note: "TopK-Dropout equity and turnover" },
  { id: "cfa", label: "Statistics", note: "Trend, bootstrap, tests, sample size" },
  { id: "book", label: "Book walk", note: "Slippage on the live Binance ladder" },
  { id: "avs", label: "Quotes", note: "Avellaneda-Stoikov market-making model" },
  { id: "toxicity", label: "Toxicity", note: "VPIN and PIN flow estimates (crypto)" },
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
  analysis: CfaAnalysis;
  statistic: "mean" | "median";
  minN: number;
  tradeLimit: number;
  periods: number;
  buckets: number;
  side: "buy" | "sell";
  size: number;
  mid: number;
  inventory: number;
  gamma: number;
  sigma: number;
  timeLeft: number;
  margin: number;
  confidence: number;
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
  statistic: "mean",
  minN: 30,
  tradeLimit: 1000,
  periods: 12,
  buckets: 20,
  side: "buy",
  size: 1,
  mid: 100,
  inventory: 0,
  gamma: 0.1,
  sigma: 0.02,
  timeLeft: 1,
  margin: 0.01,
  confidence: 0.95,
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
        statistic: form.statistic,
        min_n: form.minN,
        sigma: form.sigma,
        margin: form.margin,
        confidence: form.confidence,
      };
    case "toxicity":
      return {
        mode: "toxicity",
        symbol: form.symbol.trim().toUpperCase(),
        trade_limit: form.tradeLimit,
        periods: form.periods,
        buckets: form.buckets,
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

/**
 * Plain-language reading of each Statistics analysis: the null hypothesis it tests (or
 * "none" for estimates), the test used, and how to read the p-value or interval.
 */
export interface CfaNote {
  nullHypothesis: string;
  test: string;
  reading: string;
}

export const CFA_NOTES: Record<string, CfaNote> = {
  trend: {
    nullHypothesis: "H0: the log price has no linear trend (slope = 0). The quadratic model tests a zero curvature term.",
    test: "OLS of log price on time with a two-sided t-test on the slope (n - 2 degrees of freedom).",
    reading: "p below 0.05 rejects a zero slope at the 5 percent level; the sign of the slope gives its direction.",
  },
  bootstrap: {
    nullHypothesis: "No hypothesis is tested. This is an interval estimate of the chosen statistic of returns.",
    test: "Percentile bootstrap: resample the returns with replacement 2000 times (fixed seed) and take the 2.5th and 97.5th percentiles.",
    reading: "The 95 percent interval is the range of the statistic across resamples. If it excludes zero, the return is unlikely to be zero under resampling.",
  },
  t_test: {
    nullHypothesis: "H0: the mean daily return is zero.",
    test: "Two-sided one-sample t-test on simple daily returns (n - 1 degrees of freedom).",
    reading: "p below 0.05 rejects a zero mean return at the 5 percent level. It assumes independent returns.",
  },
  permutation: {
    nullHypothesis: "H0: the returns are symmetric about zero, so each sign is equally likely.",
    test: "Sign-flip permutation of the mean with 2000 random sign patterns (fixed seed), two-sided.",
    reading: "p is the share of sign patterns whose mean is at least as extreme as the observed mean. No distribution is assumed.",
  },
  data_validation: {
    nullHypothesis: "No hypothesis is tested. The checks come before any inference.",
    test: "Counts of missing and infinite values, duplicate and unsorted dates, and a short-sample check.",
    reading: "Any warning means a statistic above may rest on fewer or irregular observations. Nothing is imputed.",
  },
  sample_size: {
    nullHypothesis: "No hypothesis is tested. This sizes a study.",
    test: "Closed form n = (z * sigma / margin)^2, rounded up, for estimating a mean within the margin of error.",
    reading: "sigma is the standard deviation you supply; a larger sigma or a tighter margin needs more observations.",
  },
};

/** Map label values to readable names for the class-share table. */
export function labelName(value: string): string {
  if (value === "1") return "Up (+1)";
  if (value === "-1") return "Down (-1)";
  if (value === "0") return "Flat (0)";
  return value;
}
