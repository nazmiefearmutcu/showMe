/**
 * Pure view-model helpers for the PORT risk ribbon, the income card and the
 * per-holding sparkline cell. The backend owns every number; these helpers only
 * decide how a value reads. A null value is always shown as a dash with its
 * reason, never as zero.
 */

export interface RiskMetric {
  value: number | null;
  n?: number;
  reason?: string | null;
  value_amount?: number | null;
  [key: string]: unknown;
}

export interface PortRisk {
  as_of?: string;
  window_days?: number;
  benchmark?: string;
  source?: string;
  coverage_pct?: number | null;
  covered_symbols?: string[];
  missing_symbols?: string[];
  n_obs?: number;
  from?: string | null;
  to?: string | null;
  metrics?: Record<string, RiskMetric | undefined>;
  history_errors?: Record<string, string>;
}

export interface SparkBlock {
  values: number[] | null;
  from?: string | null;
  to?: string | null;
  n?: number;
  reason?: string | null;
}

export interface IncomeMonth {
  month: string;
  income: number;
}

export interface PortIncome {
  as_of?: string;
  basis?: string;
  income_ttm?: number | null;
  yield_on_cost_pct?: number | null;
  yield_on_market_pct?: number | null;
  monthly?: IncomeMonth[];
  missing_symbols?: string[];
  reason?: string | null;
}

export type ChipTone = "neutral" | "positive" | "negative";

export interface RiskChip {
  key: string;
  label: string;
  /** Display text; "n/a" when the value is missing. */
  text: string;
  /** Tooltip: what the figure measures, then the window and sample size, or the reason it is missing. */
  title: string;
  tone: ChipTone;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function ratioPct(value: number | null, digits: number): string {
  return value == null ? "n/a" : `${(value * 100).toFixed(digits)}%`;
}

function windowNote(risk: PortRisk, metric: RiskMetric | undefined): string {
  const days = risk.window_days ?? 365;
  const span = risk.from && risk.to ? `${risk.from} to ${risk.to}` : `${days} days`;
  const n = metric?.n ?? risk.n_obs ?? 0;
  return `window ${span}, n=${n}`;
}

function describeMissing(metric: RiskMetric | undefined, fallback: string): string {
  return metric?.reason ?? fallback;
}

/**
 * Chips for the KPI ribbon, in reading order. Each chip names its window and
 * sample size in the tooltip, and says why a value is missing.
 */
export function riskChips(risk: PortRisk | null | undefined): RiskChip[] {
  const m = risk?.metrics ?? {};
  const benchmark = risk?.benchmark ?? "SPY";
  const coverage =
    risk?.coverage_pct != null && Number.isFinite(risk.coverage_pct)
      ? `${risk.coverage_pct.toFixed(0)}% of the book has a one-year history`
      : "no holding has a one-year history yet";
  const absent = (what: string) => (risk ? what : "risk figures were not returned by PORT");

  const sharpe = finite(m.sharpe?.value);
  const beta = finite(m.beta?.value);
  const mdd = finite(m.max_drawdown?.value);
  const vol = finite(m.vol_30d?.value);
  const var1 = finite(m.var_1d_95?.value);
  const varAmount = finite(m.var_1d_95?.value_amount);
  const effN = finite(m.effective_n?.value);
  const hhi = finite(m.hhi?.value);

  return [
    {
      key: "sharpe",
      label: "Sharpe",
      text: sharpe == null ? "n/a" : sharpe.toFixed(2),
      title:
        `Annualised Sharpe of the covered book, risk-free rate 0%. ${windowNote(risk ?? {}, m.sharpe)}. ` +
        (sharpe == null ? describeMissing(m.sharpe, absent("no history")) : coverage + "."),
      tone: sharpe == null ? "neutral" : sharpe >= 0 ? "positive" : "negative",
    },
    {
      key: "beta",
      label: `Beta (${benchmark})`,
      text: beta == null ? "n/a" : beta.toFixed(2),
      title:
        `Covered book's daily-return beta to ${benchmark}. ` +
        (beta == null
          ? describeMissing(m.beta, absent("no benchmark history"))
          : windowNote(risk ?? {}, m.beta) + "."),
      tone: "neutral",
    },
    {
      key: "max_drawdown",
      label: "Max drawdown",
      text: mdd == null ? "n/a" : ratioPct(mdd, 1),
      title:
        "Deepest fall from a prior peak in the one-year back-cast of current weights. " +
        (mdd == null
          ? describeMissing(m.max_drawdown, absent("no history"))
          : windowNote(risk ?? {}, m.max_drawdown) + "."),
      tone: mdd == null ? "neutral" : "negative",
    },
    {
      key: "vol_30d",
      label: "Vol 30d",
      text: vol == null ? "n/a" : ratioPct(vol, 1),
      title:
        "Annualised volatility of the last 30 trading days of the back-cast. " +
        (vol == null
          ? describeMissing(m.vol_30d, absent("no history"))
          : windowNote(risk ?? {}, m.vol_30d) + "."),
      tone: "neutral",
    },
    {
      key: "var_1d_95",
      label: "1-day VaR 95%",
      text:
        var1 == null
          ? "n/a"
          : varAmount != null
            ? `${ratioPct(var1, 2)} (${varAmount.toFixed(0)})`
            : ratioPct(var1, 2),
      title:
        "Historical one-day loss not exceeded on 95% of days, on the covered sleeve. " +
        (var1 == null
          ? describeMissing(m.var_1d_95, absent("no history"))
          : windowNote(risk ?? {}, m.var_1d_95) + "."),
      tone: "neutral",
    },
    {
      key: "concentration",
      label: "Effective N",
      text: effN == null ? "n/a" : effN.toFixed(1),
      title:
        `Effective number of holdings (10,000 / HHI${hhi != null ? `, HHI ${Math.round(hhi)}` : ""}). ` +
        (effN == null
          ? describeMissing(m.effective_n, absent("no priced holding"))
          : "Uses current market values, no history needed."),
      tone: "neutral",
    },
  ];
}

/** Sign of the one-year move of a sparkline, or neutral when no series. */
export function sparkTone(
  spark: SparkBlock | null | undefined,
): "positive" | "negative" | "neutral" {
  const values = spark?.values;
  if (!values || values.length < 2) return "neutral";
  const first = values[0];
  const last = values[values.length - 1];
  if (!Number.isFinite(first) || !Number.isFinite(last) || first === last) return "neutral";
  return last > first ? "positive" : "negative";
}

/** Title for a sparkline cell: the window it covers, or the reason it is empty. */
export function sparkTitle(spark: SparkBlock | null | undefined): string {
  if (!spark) return "No one-year history was returned for this holding";
  if (spark.values && spark.values.length >= 2) {
    return `Daily closes ${spark.from ?? "?"} to ${spark.to ?? "?"} (${spark.values.length} sessions), yfinance`;
  }
  return spark.reason ?? "No one-year history for this holding";
}

export interface IncomeSummary {
  headline: string;
  yoc: string;
  ymv: string;
  note: string | null;
  monthly: IncomeMonth[];
}

/** Income card text: a missing total is "n/a" with the reason, never zero. */
export function incomeSummary(income: PortIncome | null | undefined): IncomeSummary {
  const total = finite(income?.income_ttm);
  const yoc = finite(income?.yield_on_cost_pct);
  const ymv = finite(income?.yield_on_market_pct);
  const monthly = (income?.monthly ?? []).filter(
    (m) => typeof m.month === "string" && Number.isFinite(m.income),
  );
  return {
    headline: total == null ? "n/a" : total.toFixed(2),
    yoc: yoc == null ? "n/a" : `${yoc.toFixed(2)}%`,
    ymv: ymv == null ? "n/a" : `${ymv.toFixed(2)}%`,
    note: total == null ? (income?.reason ?? "dividend history is unavailable") : null,
    monthly,
  };
}
