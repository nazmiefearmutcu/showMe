/**
 * PNAV view model: payload types, period windows, chart series builders.
 *
 * Pure functions only, so the pane stays a thin layout over tested logic.
 * Gaps stay null end to end: a null NAV, index or return is never drawn as zero.
 */
import type { TsPoint, TsSeries, TsRefLine } from "@/viz";
import type { TimedValue } from "@/viz";
import { formatCurrency, formatMissing, formatNumberFixed } from "@/lib/format";

export interface PnavPoint {
  d: string;
  nav: number | null;
  twr: number | null;
  bench: number | null;
  cost: number | null;
  dd: number | null;
}

export interface PnavPeriod {
  label: string;
  start: string | null;
  end: string | null;
  portfolio: number | null;
  benchmark: number | null;
  excess: number | null;
  note: string | null;
}

export interface PnavDrawdown {
  peak: string;
  trough: string;
  recovery: string | null;
  depth: number | null;
  days_to_trough: number;
  days_to_recover: number | null;
  length_days: number;
  open: boolean;
}

export interface PnavRollingPoint {
  d: string;
  [key: string]: string | number | null;
}

export interface PnavFanStep {
  step: number;
  p5: number | null;
  p50: number | null;
  p95: number | null;
}

export interface PnavCorrPair {
  a: string;
  b: string;
  r: number;
}

export interface PnavReport {
  status: "ok" | "empty_ledger" | "insufficient_history" | "provider_unavailable";
  reason?: string;
  as_of: string;
  benchmark: string;
  first_trade?: string;
  ledger?: {
    trades: number;
    buys: number;
    sells: number;
    symbols: string[];
    accounts: string[];
  };
  method?: string;
  gaps?: {
    dates: string[];
    gap_days: number;
    missing_symbols: string[];
    unreturned_days: number;
  };
  warnings?: string[];
  series?: { points: PnavPoint[]; basis: string };
  currency?: { base: string | null; by_symbol: Record<string, string | null>; note: string };
  kpis?: {
    nav_last: number | null;
    cost_basis_last: number | null;
    /** ISO code every priced holding trades in, or null when there is no single currency. */
    nav_currency?: string | null;
    unrealized_vs_cost: number | null;
    twr_total: number | null;
    cagr: number | null;
    vol_annual: number | null;
    sharpe: number | null;
    max_drawdown: number | null;
    current_drawdown: number | null;
  };
  drawdowns?: { current: number | null; max: number | null; periods: PnavDrawdown[] };
  periods?: PnavPeriod[];
  returns?: {
    monthly: { month: string; return: number | null }[];
    annual: { year: number; return: number | null }[];
  };
  stats?: {
    n: number;
    insufficient?: boolean;
    vol_annual?: number | null;
    sharpe?: number | null;
  };
  ratios?: Record<string, number | string | boolean | null | undefined>;
  distribution?: {
    n: number;
    insufficient?: boolean;
    mean?: number | null;
    std?: number | null;
    skew?: number | null;
    excess_kurtosis?: number | null;
    p05?: number | null;
    p95?: number | null;
    var95_historical?: number | null;
    cvar95_historical?: number | null;
    var95_parametric?: number | null;
    values?: number[];
  };
  rolling?: { windows: number[]; points: PnavRollingPoint[] };
  relative?: Record<string, number | null | boolean | undefined>;
  monte_carlo?: {
    is_simulation: true;
    insufficient?: boolean;
    reason?: string;
    paths: number;
    horizon: number;
    seed: number;
    method: string;
    fan?: PnavFanStep[];
    prob_loss?: number | null;
    terminal_p5?: number | null;
    terminal_p50?: number | null;
    terminal_p95?: number | null;
    median_max_drawdown?: number | null;
  };
  correlation?: {
    symbols: string[];
    matrix: (number | null)[][];
    weighted_avg: number | null;
    most: PnavCorrPair | null;
    least: PnavCorrPair | null;
    n_obs: number;
    min_obs: number;
  };
}

/**
 * An NAV or cost amount in the report's currency.
 *
 * USD is the native currency, so the display currency applies. Another ISO code is shown in
 * that code and never converted. No single currency (null) shows the plain number with no
 * symbol, since a symbol would name a currency the book does not have.
 */
export function formatPnavAmount(value: number | null | undefined, ccy: string | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return formatMissing;
  if (ccy == null) return formatNumberFixed(value, 0);
  if (ccy === "USD") return formatCurrency(value);
  return formatCurrency(value, { currency: ccy });
}

export const PERIOD_PRESETS = ["1M", "3M", "YTD", "1Y", "3Y", "MAX"] as const;
export type PeriodPreset = (typeof PERIOD_PRESETS)[number];

export const VIEW_MODES = ["nav", "twr", "rebased"] as const;
export type ViewMode = (typeof VIEW_MODES)[number];

export const ROLLING_METRICS = ["vol", "sharpe", "beta"] as const;
export type RollingMetric = (typeof ROLLING_METRICS)[number];

const DAY_MS = 86_400_000;

export function isoToMs(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  return Date.UTC(y, (m || 1) - 1, d || 1);
}

/** Start of a period window, as an ISO date, or null for MAX. */
export function periodStart(preset: PeriodPreset, lastIso: string): string | null {
  if (preset === "MAX") return null;
  const last = new Date(isoToMs(lastIso));
  if (preset === "YTD") return `${last.getUTCFullYear()}-01-01`;
  const days = { "1M": 30, "3M": 91, "1Y": 365, "3Y": 1095 }[preset];
  return new Date(last.getTime() - days * DAY_MS).toISOString().slice(0, 10);
}

/** Points inside the window ending at the last point. Keeps gap rows so breaks stay visible. */
export function windowPoints(points: PnavPoint[], preset: PeriodPreset): PnavPoint[] {
  if (points.length === 0) return [];
  const start = periodStart(preset, points[points.length - 1].d);
  return start === null ? points : points.filter((p) => p.d >= start);
}

/** Rebase a value series to 100 at its first finite value. Nulls stay null. */
export function rebase100(values: (number | null)[]): (number | null)[] {
  const base = values.find((v): v is number => v !== null && Number.isFinite(v) && v !== 0);
  if (base === undefined) return values.map(() => null);
  return values.map((v) => (v === null || !Number.isFinite(v) ? null : (v / base) * 100));
}

function toPoints(points: PnavPoint[], pick: (p: PnavPoint) => number | null): TsPoint[] {
  return points.map((p) => ({ t: isoToMs(p.d), v: pick(p) }));
}

export interface OverviewSeriesOptions {
  view: ViewMode;
  showBenchmark: boolean;
  benchmarkLabel: string;
}

/** Overview chart series for the chosen view, window and benchmark toggle. */
export function overviewSeries(
  points: PnavPoint[],
  opts: OverviewSeriesOptions,
): TsSeries[] {
  if (opts.view === "nav") {
    const series: TsSeries[] = [
      {
        id: "nav",
        label: "NAV",
        points: toPoints(points, (p) => p.nav),
        color: "var(--accent)",
        kind: "line",
      },
      {
        id: "cost",
        label: "Cost basis",
        points: toPoints(points, (p) => p.cost),
        color: "var(--text-mute)",
        kind: "line",
        dashed: true,
      },
    ];
    return series;
  }
  const twr = points.map((p) => p.twr);
  const values = opts.view === "rebased" ? rebase100(twr) : twr;
  const series: TsSeries[] = [
    {
      id: "twr",
      label: opts.view === "rebased" ? "Rebased 100" : "TWR index",
      points: points.map((p, i) => ({ t: isoToMs(p.d), v: values[i] })),
      color: "var(--accent)",
      kind: "line",
    },
  ];
  if (opts.showBenchmark) {
    // The benchmark starts where the plotted portfolio series starts: 100 in the rebased
    // view, otherwise the portfolio's TWR index at the window start. Rebasing the benchmark
    // to 100 alone would misplace it against an inception-based TWR index.
    const firstTwr = twr.find(
      (v): v is number => v !== null && Number.isFinite(v) && v !== 0,
    );
    const anchor = opts.view === "rebased" || firstTwr === undefined ? 100 : firstTwr;
    const bench = rebase100(points.map((p) => p.bench)).map((v) =>
      v === null ? null : (v * anchor) / 100,
    );
    series.push({
      id: "bench",
      label: opts.benchmarkLabel,
      points: points.map((p, i) => ({ t: isoToMs(p.d), v: bench[i] })),
      color: "var(--text-mute)",
      kind: "line",
      dashed: true,
    });
  }
  return series;
}

/** Underwater series in percent for the lower pane. */
export function underwaterSeries(points: PnavPoint[]): TsSeries[] {
  return [
    {
      id: "dd",
      label: "Drawdown",
      kind: "area",
      color: "var(--negative)",
      points: toPoints(points, (p) => p.dd),
    },
  ];
}

export const ZERO_LINE: TsRefLine = { value: 0, color: "var(--border-strong)" };

/** Rolling metric lines for one family across the three windows.
 * Volatility is plotted in percent points; Sharpe and beta stay unitless. */
export function rollingSeries(
  points: PnavRollingPoint[],
  metric: RollingMetric,
  windows: number[],
): TsSeries[] {
  /* no explicit colours: the kit's categorical palette keeps the windows
     distinguishable on every preset (theme tokens can look alike) */
  const scale = metric === "vol" ? 100 : 1;
  return windows.map((w) => ({
    id: `${metric}_${w}`,
    label: `${w}d`,
    kind: "line" as const,
    points: points.map((row) => {
      const raw = row[`${metric}_${w}`];
      return {
        t: isoToMs(row.d),
        v: typeof raw === "number" && Number.isFinite(raw) ? raw * scale : null,
      };
    }),
  }));
}

/** Add business days to an ISO date (Mon-Fri, no holiday calendar). */
export function addBusinessDays(iso: string, n: number): string {
  const d = new Date(isoToMs(iso));
  let left = n;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) left -= 1;
  }
  return d.toISOString().slice(0, 10);
}

/** Monte Carlo fan: p5 / p50 / p95 lines over future business days from as_of. */
export function fanSeries(fan: PnavFanStep[], asOf: string): TsSeries[] {
  const at = (step: PnavFanStep) => isoToMs(addBusinessDays(asOf, step.step));
  return [
    {
      id: "p95",
      label: "95th percentile",
      kind: "line",
      dashed: true,
      color: "var(--positive)",
      points: fan.map((s) => ({ t: at(s), v: s.p95 })),
    },
    {
      id: "p50",
      label: "Median path",
      kind: "line",
      color: "var(--accent)",
      points: fan.map((s) => ({ t: at(s), v: s.p50 })),
    },
    {
      id: "p5",
      label: "5th percentile",
      kind: "line",
      dashed: true,
      color: "var(--negative)",
      points: fan.map((s) => ({ t: at(s), v: s.p5 })),
    },
  ];
}

/** Monthly / annual heat input: NAV-like TWR index points as timed values. */
export function twrTimedValues(points: PnavPoint[]): TimedValue[] {
  return points.map((p) => ({ t: isoToMs(p.d), v: p.twr }));
}

/** Histogram reference lines for VaR and CVaR (shown as negative returns). */
export function riskRefLines(
  varLoss: number | null | undefined,
  cvarLoss: number | null | undefined,
): { value: number; label: string; color: string }[] {
  const out: { value: number; label: string; color: string }[] = [];
  if (typeof varLoss === "number" && Number.isFinite(varLoss)) {
    out.push({ value: -varLoss, label: "VaR 95%", color: "var(--warn)" });
  }
  if (typeof cvarLoss === "number" && Number.isFinite(cvarLoss)) {
    out.push({ value: -cvarLoss, label: "CVaR 95%", color: "var(--negative)" });
  }
  return out;
}

/** Latest finite value of a payload point field, for the KPI strip. */
export function lastFinite(
  points: PnavPoint[],
  pick: (p: PnavPoint) => number | null,
): number | null {
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const v = pick(points[i]);
    if (v !== null && Number.isFinite(v)) return v;
  }
  return null;
}

/** True when the pane has a priced series to chart. */
export function hasSeries(report: PnavReport | undefined): boolean {
  return Boolean(
    report && report.status === "ok" && report.series && report.series.points.length > 0,
  );
}
