/**
 * Backtest report model: one tolerant reader for the two backend shapes
 * (POST /api/strategies/{id}/backtest and the BTFW payload) plus the pure
 * formatting and layout helpers the results view uses.
 *
 * Honesty rules encoded here:
 *  - a missing or non-finite number is null, and renders as an em dash with
 *    its reason, never as 0;
 *  - a report whose status is not "ok" carries no metrics and no curve;
 *  - timestamps that cannot be parsed are dropped from charts, not plotted at 0.
 */
import { MONTH_LABELS, YEAR_COLUMN } from "@/viz";

export type Num = number | null;

export interface DatedPoint {
  ts: string;
  value: number;
}

export interface Metrics {
  observations: number | null;
  sample_sufficient: boolean | null;
  total_return: Num;
  cagr: Num;
  volatility: Num;
  sharpe: Num;
  sortino: Num;
  calmar: Num;
  max_drawdown: Num;
  ulcer_index: Num;
  omega: Num;
  var95: Num;
  var99: Num;
  cvar95: Num;
  cvar99: Num;
  skewness: Num;
  kurtosis: Num;
  win_rate: Num;
  profit_factor: Num;
  expectancy: Num;
  tail_ratio: Num;
  trade_count: Num;
  exposure: Num;
  turnover: Num;
  final_equity: Num;
  sample_note: string | null;
  trade_basis: string | null;
}

export interface EpisodeRow {
  peak: string;
  trough: string;
  recovery: string | null;
  depth: number;
  bars_to_trough: number | null;
  bars_to_recovery: number | null;
  bars_total: number | null;
  recovered: boolean;
}

export interface MonthlyBlock {
  status: string;
  reason: string | null;
  rows: { year: number; months: Num[]; year_total: Num }[];
  period_total: Num;
}

export interface RollingBlock {
  status: string;
  window: number | null;
  reason: string | null;
  points: { t: string; sharpe: Num; volatility: Num; drawdown: Num }[];
}

export interface BenchmarkBlock {
  symbol: string | null;
  status: string;
  reason: string | null;
  alpha: Num;
  beta: Num;
  information_ratio: Num;
  tracking_error: Num;
  r_squared: Num;
  correlation: Num;
  aligned_bars: number;
  window_start: string | null;
  window_end: string | null;
  rebased: DatedPoint[];
}

export interface NullBlock {
  status: string;
  reason: string | null;
  runs: number | null;
  seed: number | null;
  samples: number;
  percentile: Num;
  p_value: Num;
  strategy_sharpe: Num;
  random_sharpes: number[];
}

export type LedgerRow = Record<string, unknown>;

export interface BacktestReport {
  status: string;
  reason: string | null;
  source: string | null;
  as_of: string | null;
  symbol: string | null;
  interval: string | null;
  bars: number | null;
  first_bar: string | null;
  last_bar: string | null;
  metrics: Metrics | null;
  equity: DatedPoint[];
  drawdown: DatedPoint[];
  episodes: EpisodeRow[];
  monthly: MonthlyBlock;
  rolling: RollingBlock;
  benchmark: BenchmarkBlock;
  nullBaseline: NullBlock;
  trades: LedgerRow[];
  tradesTotal: number;
  tradesTruncated: boolean;
  costs: string | null;
  fillModel: string | null;
  methodology: string | null;
}

// ── tolerant readers ─────────────────────────────────────────────────────

export function num(v: unknown): Num {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** Parse a backend timestamp ("2024-01-02", "2024-01-02 00:00:00+00:00", ISO). */
export function parseTs(raw: string): number | null {
  const direct = Date.parse(raw);
  if (Number.isFinite(direct)) return direct;
  const spaced = Date.parse(raw.replace(" ", "T"));
  return Number.isFinite(spaced) ? spaced : null;
}

function datedSeries(points: unknown, valueKey: string): DatedPoint[] {
  const out: DatedPoint[] = [];
  for (const p of arr(points)) {
    const row = rec(p);
    const ts = str(row.ts) ?? str(row.t);
    const value = num(row[valueKey]);
    if (ts === null || value === null) continue;
    out.push({ ts, value });
  }
  return out;
}

function metricsFrom(raw: unknown): Metrics | null {
  if (raw === null || typeof raw !== "object") return null;
  const m = rec(raw);
  return {
    observations: num(m.observations),
    sample_sufficient:
      typeof m.sample_sufficient === "boolean" ? m.sample_sufficient : null,
    total_return: num(m.total_return),
    cagr: num(m.cagr),
    volatility: num(m.volatility),
    sharpe: num(m.sharpe),
    sortino: num(m.sortino),
    calmar: num(m.calmar),
    max_drawdown: num(m.max_drawdown),
    ulcer_index: num(m.ulcer_index),
    omega: num(m.omega),
    var95: num(m.var95),
    var99: num(m.var99),
    cvar95: num(m.cvar95),
    cvar99: num(m.cvar99),
    skewness: num(m.skewness),
    kurtosis: num(m.kurtosis),
    win_rate: num(m.win_rate),
    profit_factor: num(m.profit_factor),
    expectancy: num(m.expectancy),
    tail_ratio: num(m.tail_ratio),
    trade_count: num(m.trade_count),
    exposure: num(m.exposure),
    turnover: num(m.turnover),
    final_equity: num(m.final_equity),
    sample_note: str(m.sample_note),
    trade_basis: str(m.trade_basis),
  };
}

function episodesFrom(raw: unknown): EpisodeRow[] {
  const out: EpisodeRow[] = [];
  for (const e of arr(raw)) {
    const row = rec(e);
    const depth = num(row.depth);
    const peak = str(row.peak);
    const trough = str(row.trough);
    if (depth === null || peak === null || trough === null) continue;
    out.push({
      peak,
      trough,
      recovery: str(row.recovery),
      depth,
      bars_to_trough: num(row.bars_to_trough),
      bars_to_recovery: num(row.bars_to_recovery),
      bars_total: num(row.bars_total),
      recovered: row.recovered === true,
    });
  }
  return out;
}

function monthlyFrom(raw: unknown): MonthlyBlock {
  const m = rec(raw);
  // A row without a numeric year cannot be placed in the matrix, so it is
  // dropped rather than given a made-up year.
  const rows: MonthlyBlock["rows"] = [];
  for (const r of arr(m.rows)) {
    const row = rec(r);
    const year = num(row.year);
    if (year === null) continue;
    rows.push({
      year,
      months: arr(row.months).map((v) => num(v)),
      year_total: num(row.year_total),
    });
  }
  return {
    status: str(m.status) ?? "unavailable",
    reason: str(m.reason),
    rows,
    period_total: num(m.period_total),
  };
}

function rollingFrom(raw: unknown): RollingBlock {
  const r = rec(raw);
  return {
    status: str(r.status) ?? "unavailable",
    window: num(r.window),
    reason: str(r.reason),
    points: arr(r.points).map((p) => {
      const row = rec(p);
      return {
        t: str(row.t) ?? "",
        sharpe: num(row.sharpe),
        volatility: num(row.volatility),
        drawdown: num(row.drawdown),
      };
    }),
  };
}

function benchmarkFrom(raw: unknown): BenchmarkBlock {
  const b = rec(raw);
  return {
    symbol: str(b.symbol),
    status: str(b.status) ?? "unavailable",
    reason: str(b.reason),
    alpha: num(b.alpha),
    beta: num(b.beta),
    information_ratio: num(b.information_ratio),
    tracking_error: num(b.tracking_error),
    r_squared: num(b.r_squared),
    correlation: num(b.correlation),
    aligned_bars: num(b.aligned_bars) ?? 0,
    window_start: str(b.window_start),
    window_end: str(b.window_end),
    rebased: datedSeries(b.rebased_equity, "equity"),
  };
}

function nullFrom(raw: unknown): NullBlock {
  const n = rec(raw);
  return {
    status: str(n.status) ?? "unavailable",
    reason: str(n.reason),
    runs: num(n.runs),
    seed: num(n.seed),
    samples: num(n.samples) ?? 0,
    percentile: num(n.percentile),
    p_value: num(n.p_value),
    strategy_sharpe: num(n.strategy_sharpe),
    random_sharpes: arr(n.random_sharpes)
      .map((v) => num(v))
      .filter((v): v is number => v !== null),
  };
}

/**
 * Read either backend shape into one model. The STRA route returns
 * `equity_curve`; BTFW returns `oos_equity_curve` (the same stitched OOS
 * curve, which is what the results view should show).
 */
export function normalizeReport(raw: unknown): BacktestReport {
  const r = rec(raw);
  const ok = str(r.status) === "ok";
  const equitySource = Array.isArray(r.equity_curve) ? r.equity_curve : r.oos_equity_curve;
  const ledger = rec(r.trade_ledger);
  const provenance = rec(r.provenance);
  const assumptions = rec(r.assumptions);
  const trades = arr(r.trades).map((t) => rec(t));
  const costsRaw = rec(provenance.costs);
  const costs =
    typeof costsRaw.fee_bps === "number"
      ? `fee ${costsRaw.fee_bps} bps per side` +
        (typeof assumptions.slippage_bps === "number"
          ? `, slippage ${assumptions.slippage_bps} bps`
          : "")
      : typeof assumptions.fee_bps_per_side === "number"
        ? `fee ${assumptions.fee_bps_per_side} bps per side, slippage ${num(assumptions.slippage_bps) ?? 0} bps`
        : null;
  return {
    status: str(r.status) ?? "unknown",
    reason: str(r.reason),
    source: str(r.source) ?? str(provenance.source),
    as_of: str(r.as_of) ?? str(provenance.as_of),
    symbol: str(r.symbol),
    interval: str(r.interval) ?? str(provenance.interval),
    bars: num(r.bars) ?? num(provenance.bars),
    first_bar: str(r.first_bar) ?? str(provenance.first_bar),
    last_bar: str(r.last_bar) ?? str(provenance.last_bar),
    metrics: ok ? metricsFrom(r.metrics) : null,
    equity: ok ? datedSeries(equitySource, "equity") : [],
    drawdown: ok ? datedSeries(r.drawdown_curve, "drawdown") : [],
    episodes: ok ? episodesFrom(r.drawdown_episodes) : [],
    monthly: monthlyFrom(r.monthly_returns),
    rolling: rollingFrom(r.rolling),
    benchmark: benchmarkFrom(r.benchmark),
    nullBaseline: nullFrom(r.null_baseline),
    trades: ok ? trades : [],
    tradesTotal: num(ledger.total) ?? trades.length,
    tradesTruncated: ledger.truncated === true,
    costs,
    fillModel: str(assumptions.fill_model) ?? str(provenance.fill_model),
    methodology: str(r.methodology_analytics) ?? str(r.methodology),
  };
}

// ── formatting ───────────────────────────────────────────────────────────

export const EM_DASH = "—";

/** Percent of a fraction, one decimal, signed. Null is a dash, never 0. */
export function fmtPct(v: Num, decimals = 2): string {
  if (v === null) return EM_DASH;
  const pct = v * 100;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(decimals)}%`;
}

/** Plain ratio, two decimals. */
export function fmtRatio(v: Num, decimals = 2): string {
  return v === null ? EM_DASH : v.toFixed(decimals);
}

/** Money-like, grouped, no currency symbol. */
export function fmtAmount(v: Num, decimals = 2): string {
  if (v === null) return EM_DASH;
  return v.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/** A KPI that is withheld because the sample is too small, with its reason. */
export function kpiCaption(metrics: Metrics | null, fallback: string): string {
  if (metrics === null) return fallback;
  if (metrics.sample_sufficient === false) return "sample below 30 bars";
  return fallback;
}

export interface KpiCard {
  key: string;
  label: string;
  value: string;
  group: "Return" | "Risk" | "Ratio" | "Trades";
  tone: "neutral" | "positive" | "negative";
  caption: string;
}

/**
 * Tone for a signed KPI where a larger value is better. Drawdown, VaR and CVaR
 * are negative fractions, so a more negative value is worse and gets the same
 * treatment: a -20 % drawdown is negative, never green.
 */
function tone(v: Num): KpiCard["tone"] {
  if (v === null || v === 0) return "neutral";
  return v > 0 ? "positive" : "negative";
}

/** The KPI grid, grouped the way the owner reads a backtest. */
export function kpiCards(m: Metrics | null): KpiCard[] {
  const base = (
    key: string,
    label: string,
    group: KpiCard["group"],
    value: string,
    t: KpiCard["tone"],
    caption: string,
  ): KpiCard => ({ key, label, group, value, tone: t, caption });
  if (m === null) return [];
  const cap = kpiCaption(m, "");
  return [
    base(
      "total_return",
      "Total return",
      "Return",
      fmtPct(m.total_return),
      tone(m.total_return),
      "final vs start",
    ),
    base("cagr", "CAGR", "Return", fmtPct(m.cagr), tone(m.cagr), cap || "annualised"),
    base(
      "volatility",
      "Volatility",
      "Risk",
      fmtPct(m.volatility),
      "neutral",
      cap || "annualised",
    ),
    base(
      "max_drawdown",
      "Max drawdown",
      "Risk",
      fmtPct(m.max_drawdown),
      tone(m.max_drawdown),
      "worst peak to trough",
    ),
    base(
      "var95",
      "VaR 95",
      "Risk",
      fmtPct(m.var95),
      tone(m.var95),
      cap || "historical, per bar",
    ),
    base(
      "cvar95",
      "CVaR 95",
      "Risk",
      fmtPct(m.cvar95),
      tone(m.cvar95),
      cap || "mean of the worst 5%",
    ),
    base(
      "var99",
      "VaR 99",
      "Risk",
      fmtPct(m.var99),
      tone(m.var99),
      cap || "historical, per bar",
    ),
    base(
      "cvar99",
      "CVaR 99",
      "Risk",
      fmtPct(m.cvar99),
      tone(m.cvar99),
      cap || "mean of the worst 1%",
    ),
    base(
      "ulcer_index",
      "Ulcer index",
      "Risk",
      fmtRatio(m.ulcer_index, 2),
      "neutral",
      "depth and duration of drawdowns",
    ),
    base(
      "skewness",
      "Skewness",
      "Risk",
      fmtRatio(m.skewness, 2),
      "neutral",
      cap || "per-bar return shape; negative means a fatter left tail",
    ),
    base(
      "kurtosis",
      "Excess kurtosis",
      "Risk",
      fmtRatio(m.kurtosis, 2),
      "neutral",
      cap || "tail weight above a normal (0 is normal)",
    ),
    base(
      "sharpe",
      "Sharpe",
      "Ratio",
      fmtRatio(m.sharpe),
      tone(m.sharpe),
      cap || "annualised",
    ),
    base(
      "sortino",
      "Sortino",
      "Ratio",
      fmtRatio(m.sortino),
      tone(m.sortino),
      cap || "downside deviation",
    ),
    base(
      "calmar",
      "Calmar",
      "Ratio",
      fmtRatio(m.calmar),
      tone(m.calmar),
      "CAGR over max drawdown",
    ),
    base(
      "omega",
      "Omega",
      "Ratio",
      fmtRatio(m.omega),
      tone(m.omega === null ? null : m.omega - 1),
      "gains over losses, threshold 0",
    ),
    base(
      "win_rate",
      "Win rate",
      "Trades",
      fmtPct(m.win_rate, 1),
      "neutral",
      m.trade_count === 0 ? "no closed trades" : `${m.trade_count ?? 0} closed trades`,
    ),
    base(
      "profit_factor",
      "Profit factor",
      "Trades",
      fmtRatio(m.profit_factor),
      tone(m.profit_factor === null ? null : m.profit_factor - 1),
      m.profit_factor === null
        ? "no losing trade or no trades"
        : "gross wins over gross losses",
    ),
    base(
      "expectancy",
      "Expectancy",
      "Trades",
      fmtPct(m.expectancy, 2),
      tone(m.expectancy),
      "mean return per closed trade",
    ),
    base(
      "tail_ratio",
      "Tail ratio",
      "Trades",
      fmtRatio(m.tail_ratio),
      "neutral",
      m.tail_ratio === null
        ? "needs 30 closed trades"
        : "95th over 5th percentile of closed-trade returns",
    ),
    base(
      "exposure",
      "Exposure",
      "Trades",
      fmtPct(m.exposure, 1),
      "neutral",
      "share of bars in a position",
    ),
    base(
      "turnover",
      "Turnover",
      "Trades",
      fmtRatio(m.turnover),
      "neutral",
      "traded notional over start equity",
    ),
  ];
}

// ── layout helpers ───────────────────────────────────────────────────────

export function toChartPoints(points: DatedPoint[]): { t: number; v: number | null }[] {
  const out: { t: number; v: number | null }[] = [];
  for (const p of points) {
    const t = parseTs(p.ts);
    if (t === null) continue;
    out.push({ t, v: p.value });
  }
  return out;
}

/** Year x month matrix for the Heatmap. Missing months are null cells. */
export function monthMatrix(block: MonthlyBlock): {
  rows: string[];
  cols: string[];
  values: Num[][];
} {
  const cols = [...MONTH_LABELS, YEAR_COLUMN];
  const rows = block.rows.map((r) => String(r.year));
  const values = block.rows.map((r) => [...r.months, r.year_total]);
  return { rows, cols, values };
}

export interface LedgerColumn {
  key: string;
  header: string;
  numeric: boolean;
}

const STRA_COLUMNS: LedgerColumn[] = [
  { key: "entry_time", header: "Entry time", numeric: false },
  { key: "exit_time", header: "Exit time", numeric: false },
  { key: "side", header: "Side", numeric: false },
  { key: "qty", header: "Quantity", numeric: true },
  { key: "entry_price", header: "Entry price", numeric: true },
  { key: "exit_price", header: "Exit price", numeric: true },
  { key: "gross_pnl", header: "Gross P&L", numeric: true },
  { key: "commission_paid", header: "Fee", numeric: true },
  { key: "funding_paid", header: "Funding", numeric: true },
  { key: "net_pnl", header: "Net P&L", numeric: true },
  { key: "exit_reason", header: "Exit reason", numeric: false },
  { key: "bar_index_entry", header: "Entry bar", numeric: true },
  { key: "bar_index_exit", header: "Exit bar", numeric: true },
];

const BTFW_COLUMNS: LedgerColumn[] = [
  { key: "ts", header: "Time", numeric: false },
  { key: "fold", header: "Fold", numeric: true },
  { key: "from", header: "From", numeric: true },
  { key: "to", header: "To", numeric: true },
  { key: "price", header: "Price", numeric: true },
  { key: "notional", header: "Notional", numeric: true },
  { key: "fee", header: "Fee", numeric: true },
];

/** Column set for a ledger, chosen by the row shape the backend produced. */
export function ledgerColumns(rows: LedgerRow[]): LedgerColumn[] {
  if (rows.length === 0) return STRA_COLUMNS;
  return "net_pnl" in rows[0] ? STRA_COLUMNS : BTFW_COLUMNS;
}

export function ledgerCell(row: LedgerRow, key: string): string | number | null {
  const v = row[key];
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") return v;
  return null;
}

/** Drawdown episodes ranked deepest first, as the backend returns them. */
export function episodeLabel(e: EpisodeRow): string {
  return e.recovered ? `recovered ${e.recovery ?? ""}`.trim() : "not recovered";
}

export function nullSummary(n: NullBlock): string {
  if (n.status !== "ok" || n.percentile === null) return n.reason ?? "no null baseline";
  const p = n.p_value !== null ? `, empirical p ${n.p_value.toFixed(3)}` : "";
  return `Strategy Sharpe beats ${n.percentile.toFixed(1)}% of ${n.samples} random runs${p}`;
}
