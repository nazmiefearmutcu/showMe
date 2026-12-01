/**
 * FA view model — typed readers for the analytics the backend returns
 * (equity/fa_analytics.py) plus the pure helpers the FA panels share.
 *
 * Nothing here invents a number. A null / missing value stays null and is
 * rendered as a gap by the panels; a score that the backend marked
 * unavailable is passed through with the inputs it names as missing.
 */
import { buildGridCsv, type GridCsvColumn } from "@/design-system";
import { formatCompactNumber } from "@/lib/format";

export type FAStatus = "ok" | "unavailable" | "not_applicable" | "provider_unavailable";

export interface FATrendRows {
  periods: string[];
  rows: Record<string, (number | null)[]>;
  not_reported: string[];
}

export interface FAAltmanComponent {
  key: string;
  label: string;
  ratio: number;
  weight: number;
  contribution: number;
}

export interface FAAltmanEmerging {
  status: FAStatus;
  model_name?: string;
  score?: number | null;
  zone?: string | null;
  missing_inputs?: string[];
}

export interface FAAltman {
  status: FAStatus;
  model?: "manufacturing" | "non_manufacturing" | "not_applicable";
  model_reason?: string;
  model_name?: string;
  score?: number | null;
  zone?: "safe" | "grey" | "distress" | null;
  zone_thresholds?: { safe: number; distress: number };
  components?: FAAltmanComponent[];
  missing_inputs?: string[];
  inputs_used?: string[];
  reason?: string;
  reference_emerging?: FAAltmanEmerging;
}

export interface FAPiotroskiTest {
  key: string;
  label: string;
  group: string;
  result: "pass" | "fail" | "unknown";
  current: number | null;
  prior: number | null;
  inputs: string[];
  note?: string | null;
}

export interface FAPiotroski {
  status: FAStatus;
  score?: number;
  evaluated?: number;
  unknown?: number;
  max_score?: number;
  tests?: FAPiotroskiTest[];
  reason?: string | null;
}

export interface FABeneishIndex {
  key: string;
  label: string;
  value: number | null;
  inputs: string[];
  note: string;
  status: "ok" | "unavailable";
}

export interface FABeneish {
  status: FAStatus;
  m_score?: number | null;
  threshold?: number;
  flag?: "above_threshold" | "below_threshold" | null;
  indices?: FABeneishIndex[];
  missing_inputs?: string[];
  unavailable_indices?: string[];
  reason?: string | null;
  model?: string;
}

export interface FADupontThree {
  net_margin: number | null;
  asset_turnover: number | null;
  equity_multiplier: number | null;
  roe: number | null;
  missing_inputs: string[];
}

export interface FADupontFive {
  tax_burden: number | null;
  interest_burden: number | null;
  ebit_margin: number | null;
  asset_turnover: number | null;
  equity_multiplier: number | null;
  roe: number | null;
  missing_inputs: string[];
}

export interface FADupont {
  three_step: FADupontThree;
  five_step: FADupontFive;
  reported_roe: number | null;
  reconciles: boolean | null;
  note?: string;
}

export interface FAMultiple {
  value: number | null;
  inputs: string[];
  missing_inputs: string[];
  status: FAStatus;
  reason?: string;
}

export interface FAValuation {
  status: FAStatus;
  reason?: string;
  missing_inputs?: string[];
  market?: {
    price: number | null;
    shares_outstanding: number | null;
    market_cap: number | null;
    enterprise_value: number | null;
    sector: string | null;
    industry: string | null;
  };
  multiples?: Record<string, FAMultiple>;
  graham?: {
    value: number | null;
    eps: number | null;
    book_value_per_share: number | null;
    price: number | null;
    premium_to_price: number | null;
    status: FAStatus;
    missing_inputs: string[];
    reason?: string | null;
  };
  note?: string;
}

export interface FAMarketSnapshot {
  source?: string | null;
  as_of?: string | null;
  sector?: string | null;
  industry?: string | null;
}

export interface FAAnalytics {
  trends?: FATrendRows;
  dupont?: FADupont | null;
  scores?: { altman?: FAAltman; piotroski?: FAPiotroski; beneish?: FABeneish };
  valuation?: FAValuation;
  latest_period_end?: string | null;
  prior_period_end?: string | null;
  market_snapshot?: FAMarketSnapshot | null;
}

/** Loose object guard: returns the value when it is a plain object, else undefined. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Reads the analytics fields off a FA payload. Missing fields stay undefined. */
export function readAnalytics(payload: Record<string, unknown> | undefined): FAAnalytics {
  if (!payload) return {};
  const scores = asRecord(payload.scores);
  return {
    trends: readTrends(payload.trends),
    dupont: (asRecord(payload.dupont) as FADupont | undefined) ?? null,
    scores: scores
      ? {
          altman: asRecord(scores.altman) as FAAltman | undefined,
          piotroski: asRecord(scores.piotroski) as FAPiotroski | undefined,
          beneish: asRecord(scores.beneish) as FABeneish | undefined,
        }
      : undefined,
    valuation: asRecord(payload.valuation) as FAValuation | undefined,
    latest_period_end:
      typeof payload.latest_period_end === "string" ? payload.latest_period_end : null,
    prior_period_end:
      typeof payload.prior_period_end === "string" ? payload.prior_period_end : null,
    market_snapshot:
      (asRecord(payload.market_snapshot) as FAMarketSnapshot | undefined) ?? null,
  };
}

function readTrends(value: unknown): FATrendRows | undefined {
  const rec = asRecord(value);
  if (!rec || !Array.isArray(rec.periods) || !asRecord(rec.rows)) return undefined;
  const rows: Record<string, (number | null)[]> = {};
  for (const [key, series] of Object.entries(asRecord(rec.rows) ?? {})) {
    if (!Array.isArray(series)) continue;
    rows[key] = series.map((v) => (typeof v === "number" && Number.isFinite(v) ? v : null));
  }
  return {
    periods: rec.periods.map((p) => String(p)),
    rows,
    not_reported: Array.isArray(rec.not_reported)
      ? rec.not_reported.map((k) => String(k))
      : [],
  };
}

/** Last ``count`` periods of a trend set (count 3 or 5 in the UI). */
export function trendWindow(trends: FATrendRows, count: number): FATrendRows {
  const start = Math.max(0, trends.periods.length - count);
  const rows: Record<string, (number | null)[]> = {};
  for (const [key, series] of Object.entries(trends.rows)) rows[key] = series.slice(start);
  return { periods: trends.periods.slice(start), rows, not_reported: trends.not_reported };
}

/** Series that carry at least one reported point inside the window. */
export function hasAnyValue(series: (number | null)[] | undefined): boolean {
  return !!series && series.some((v) => v != null);
}

/** Human label for a backend key (`free_cash_flow` -> `Free cash flow`). */
export function metricLabel(key: string): string {
  const known: Record<string, string> = {
    revenue: "Revenue",
    net_income: "Net income",
    gross_profit: "Gross profit",
    operating_income: "Operating income",
    free_cash_flow: "Free cash flow",
    cfo: "Operating cash flow",
    cfi: "Investing cash flow",
    cff: "Financing cash flow",
    total_assets: "Total assets",
    total_liabilities: "Total liabilities",
    total_equity: "Total equity",
    gross_margin: "Gross margin",
    operating_margin: "Operating margin",
    net_margin: "Net margin",
    return_on_equity: "ROE",
    return_on_assets: "ROA",
    working_capital: "Working capital",
    retained_earnings: "Retained earnings",
    current_assets: "Current assets",
    current_liabilities: "Current liabilities",
    long_term_debt: "Long-term debt",
    accounts_receivable: "Receivables",
    accounts_payable: "Payables",
    inventory: "Inventory",
    ppe_net: "PP&E (net)",
    depreciation_amortization: "D&A",
    sga: "SG&A",
    cash: "Cash",
    capex: "Capital expenditure",
    interest_expense: "Interest expense",
    income_tax_expense: "Income tax expense",
    market_value_equity: "Market value of equity",
    market_cap: "Market cap",
    price: "Price",
    shares_outstanding: "Shares outstanding",
    "share count history": "Share count history",
    enterprise_value: "Enterprise value",
  };
  if (known[key]) return known[key];
  return key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Percent-valued keys: stored as fractions (0.46 = 46%). */
export const FRACTION_KEYS = new Set([
  "gross_margin",
  "operating_margin",
  "net_margin",
  "return_on_assets",
  "return_on_equity",
  "free_cash_flow_margin",
  "debt_to_assets",
  "ebitda_margin",
  "roic",
  "roce",
]);

/** Multiple-valued keys (x). */
export const MULTIPLE_KEYS = new Set([
  "debt_to_equity",
  "current_ratio",
  "quick_ratio",
  "interest_coverage",
  "asset_turnover",
]);

/** Columns for the statement CSV: every key seen in the rows, in first-seen order. */
export function statementCsvColumns(
  rows: Record<string, unknown>[],
  currency: string,
): GridCsvColumn<Record<string, unknown>>[] {
  const keys: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!keys.includes(key)) keys.push(key);
    }
  }
  return keys.map((key) => ({
    key,
    header:
      key === "line_item"
        ? `Line item (${currency})`
        : key === "latest"
          ? `Latest (${currency})`
          : /^\d{4}-\d{2}-\d{2}$/.test(key)
            ? `${key} (${currency})`
            : metricLabel(key),
    value: (row) => {
      const raw = row[key];
      return typeof raw === "number" && !Number.isFinite(raw) ? null : raw;
    },
  }));
}

/** Statement CSV document for the rows currently shown (no invented values). */
export function buildStatementCsv(
  rows: Record<string, unknown>[],
  currency: string,
): string {
  return buildGridCsv(statementCsvColumns(rows, currency), rows);
}

/** Formats a score-like number to fixed decimals; null/undefined become an em dash. */
export function formatScore(value: number | null | undefined, digits = 2): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : "—";
}

/** Formats a fraction as a percent, or an em dash when missing. */
export function formatFraction(value: number | null | undefined, digits = 1): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `${(value * 100).toFixed(digits)}%`
    : "—";
}

/** Formats a multiple (x), or an em dash when missing. */
export function formatMultiple(value: number | null | undefined, digits = 2): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `${value.toFixed(digits)}x`
    : "—";
}

/** Human unit label for a Piotroski input key. */
export function piotroskiUnitFormat(key: string): (value: number | null) => string {
  if (
    key === "roa_positive" ||
    key === "roa_improved" ||
    key === "accrual" ||
    key === "leverage_down" ||
    key === "gross_margin_up"
  ) {
    return (v) => formatFraction(v);
  }
  if (key === "liquidity_up" || key === "asset_turnover_up") {
    return (v) => formatMultiple(v);
  }
  if (key === "cfo_positive") {
    return (v) => (v == null ? "—" : formatCompactNumber(v));
  }
  return (v) => formatScore(v);
}

/** Zone -> design-system tone. */
export function zoneTone(
  zone: string | null | undefined,
): "positive" | "warn" | "negative" | "muted" {
  if (zone === "safe") return "positive";
  if (zone === "grey") return "warn";
  if (zone === "distress") return "negative";
  return "muted";
}

/** Piotroski result -> design-system tone. */
export function testTone(
  result: "pass" | "fail" | "unknown",
): "positive" | "negative" | "muted" {
  if (result === "pass") return "positive";
  if (result === "fail") return "negative";
  return "muted";
}

/** Plain-language status line for a non-ok analytics block. */
export function statusNote(
  status: FAStatus | undefined,
  reason: string | null | undefined,
): string | null {
  if (!status || status === "ok") return null;
  if (status === "not_applicable") return reason ?? "Not applicable to this company.";
  if (status === "provider_unavailable")
    return reason ?? "Provider data is missing for this panel.";
  return reason ?? "Not enough reported inputs to compute this panel.";
}
