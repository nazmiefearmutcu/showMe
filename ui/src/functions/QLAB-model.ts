/**
 * QLAB view model: tool catalogue, parameter building and honest formatting.
 *
 * Nothing here invents a number. A null or missing value formats as an em dash,
 * and a status that is not "ok" is shown as its named state, never as zero.
 */

export type QlabTool = "labels" | "factor" | "topk" | "cfa" | "book" | "avs" | "signals" | "toxicity";

export type LabelMethod =
  | "triple_barrier"
  | "fixed_horizon"
  | "trend_scanning"
  | "mean_reversion"
  | "bollinger";

/** Label families in the labels-tool picker, in display order. */
export const LABEL_METHODS: ReadonlyArray<LabelMethod> = [
  "triple_barrier",
  "fixed_horizon",
  "trend_scanning",
  "mean_reversion",
  "bollinger",
];

/** Families whose label reads a sigma threshold (k_sigma). */
export const LABEL_METHODS_WITH_SIGMA: ReadonlyArray<LabelMethod> = ["mean_reversion", "bollinger"];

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
  { id: "signals", label: "Signals", note: "Ranked universe: model score, hit rate, freshness" },
  { id: "toxicity", label: "Toxicity", note: "VPIN and PIN flow estimates (crypto)" },
];

export interface QlabForm {
  symbol: string;
  universe: string;
  /** TopK only: "none" rotates over Universe; an index code rotates over its bundled constituents. */
  index: "none" | "SPX" | "NDX" | "DJIA";
  universeSize: number;
  expression: string;
  processors: string;
  labelMethod: LabelMethod;
  kSigma: number;
  horizon: number;
  k: number;
  nDrop: number;
  rebalanceEvery: number;
  wfWindows: number;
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
  /** Factors sub-view: forward bars for the rank IC used to rank the factors. */
  icHorizon: number;
  /** Factors sub-view: how many of the ranked factors to select. */
  topK: number;
  /** Factors sub-view: 'library' (all documented factors) or comma-separated library names. */
  selectFactors: string;
  /** Factors sub-view: an optional user expression scored as the custom factor. Empty = none. */
  selectExpression: string;
  signalHorizon: number;
}

export const DEFAULT_QLAB_FORM: QlabForm = {
  symbol: "",
  universe: "",
  index: "none",
  universeSize: 15,
  expression: "ts_mean(close, 20) / close",
  processors: "",
  labelMethod: "triple_barrier",
  kSigma: 2,
  horizon: 10,
  k: 5,
  nDrop: 1,
  rebalanceEvery: 5,
  wfWindows: 4,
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
  icHorizon: 5,
  topK: 5,
  selectFactors: "library",
  selectExpression: "",
  signalHorizon: 1,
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
        // Only the threshold families read k_sigma; other methods never send it.
        ...(LABEL_METHODS_WITH_SIGMA.includes(form.labelMethod) ? { k_sigma: form.kSigma } : {}),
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
        index: form.index,
        universe_size: form.universeSize,
        k: form.k,
        n_drop: form.nDrop,
        rebalance_every: form.rebalanceEvery,
        wf_windows: form.wfWindows,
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
    case "signals":
      return {
        mode: "signals",
        universe: form.universe,
        index: form.index,
        universe_size: form.universeSize,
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

/** One TopK rebalance: the names held after it and the turnover that produced them. */
export interface HoldingsSnapshot {
  date: string;
  holdings: string[];
  turnover?: number | null;
}

export interface HoldingsMatrix {
  /** Row labels, most frequently held first. */
  symbols: string[];
  /** Column labels: one per rebalance, in order. */
  dates: string[];
  /** values[row][col] = equal weight held (1 / holdings count), 0 when not held. */
  values: (number | null)[][];
}

/**
 * Holdings over time as an equal-weight matrix for the heatmap. A zero is a real
 * "not held" state. A snapshot with no holdings is a null column, never a zero.
 */
export function holdingsMatrix(snapshots: HoldingsSnapshot[] | undefined): HoldingsMatrix {
  const list = (snapshots ?? []).filter(
    (s): s is HoldingsSnapshot => !!s && typeof s.date === "string" && Array.isArray(s.holdings),
  );
  if (list.length === 0) return { symbols: [], dates: [], values: [] };
  const frequency = new Map<string, number>();
  for (const snap of list) {
    for (const sym of new Set(snap.holdings)) frequency.set(sym, (frequency.get(sym) ?? 0) + 1);
  }
  const symbols = [...frequency.keys()].sort(
    (a, b) => (frequency.get(b) ?? 0) - (frequency.get(a) ?? 0) || a.localeCompare(b),
  );
  const dates = list.map((snap) => snap.date);
  const values = symbols.map((sym) =>
    list.map((snap) => {
      const held = new Set(snap.holdings);
      if (held.size === 0) return null;
      return held.has(sym) ? 1 / held.size : 0;
    }),
  );
  return { symbols, dates, values };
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


/** One sequential out-of-sample window of the TopK rotation (backend walk_forward.windows). */
export interface TopkWindow {
  window: number;
  start: string | null;
  end: string | null;
  rebalances: number;
  measured: boolean;
  oos_return: number | null;
  max_drawdown: number | null;
  sharpe: number | null;
  avg_turnover: number | null;
  reason: string | null;
}

export interface TopkWalkForward {
  method?: string;
  fitted_parameters?: string[];
  n_windows?: number;
  windows?: TopkWindow[];
  note?: string;
}

export interface TopkWindowRow {
  key: string;
  window: number;
  period: string;
  oosReturn: number | null;
  maxDrawdown: number | null;
  sharpe: number | null;
  avgTurnover: number | null;
  reason: string | null;
  measured: boolean;
}

/**
 * Display rows for the walk-forward table. A window that could not be measured keeps its
 * null values and carries its reason; nothing is zero-filled.
 */
export function topkWindowRows(windows: TopkWindow[] | undefined): TopkWindowRow[] {
  if (!Array.isArray(windows)) return [];
  return windows.map((w) => {
    const measured = w.measured === true;
    const from = dayPart(w.start) ?? "—";
    const to = dayPart(w.end) ?? "—";
    return {
      key: `w-${w.window}`,
      window: w.window,
      period: `${from} to ${to}`,
      oosReturn: measured ? finiteOrNull(w.oos_return) : null,
      maxDrawdown: measured ? finiteOrNull(w.max_drawdown) : null,
      sharpe: measured ? finiteOrNull(w.sharpe) : null,
      avgTurnover: finiteOrNull(w.avg_turnover),
      reason: measured ? null : (w.reason ?? "not measured"),
      measured,
    };
  });
}

/** Turnover per rebalance as percent, for the turnover bar chart; null stays null. */
export function topkTurnoverSeries(
  dates: string[] | undefined,
  turnover: (number | null)[] | undefined,
): { categories: string[]; values: (number | null)[] } {
  const d = Array.isArray(dates) ? dates : [];
  const t = Array.isArray(turnover) ? turnover : [];
  const n = Math.min(d.length, t.length);
  const categories: string[] = [];
  const values: (number | null)[] = [];
  for (let i = 0; i < n; i += 1) {
    categories.push(d[i]);
    values.push(finiteOrNull(t[i]) === null ? null : (t[i] as number) * 100);
  }
  return { categories, values };
}

/** The calendar day of a stamp such as "2024-01-01 00:00:00"; other text is kept whole. */
function dayPart(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = /^\d{4}-\d{2}-\d{2}/.exec(value);
  return match ? match[0] : value;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
