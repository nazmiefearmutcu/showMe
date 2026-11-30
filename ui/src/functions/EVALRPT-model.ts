/**
 * Evaluation report view model: payload types, parameter building and honest formatting.
 *
 * Every metric carries its method and sample size n. A null value formats as an em dash
 * and is never shown as zero. Skipped sections are listed with their reason.
 */

export interface EvalrptForm {
  universe: string;
  expression: string;
  forwardBars: number;
  quantiles: number;
  costBps: number;
  oosFraction: number;
  days: number;
}

export const DEFAULT_EVALRPT_FORM: EvalrptForm = {
  universe: "",
  expression: "ts_mean(close, 20) / close",
  forwardBars: 5,
  quantiles: 5,
  costBps: 10,
  oosFraction: 0.3,
  days: 730,
};

export interface EvalMetric {
  name: string;
  label: string;
  value: number | null;
  n: number;
  method: string;
  ci95?: [number | null, number | null] | null;
  trough?: string;
  /** Present on quantile_spread: t-statistic of the per-date spread mean. */
  t_stat?: number | null;
}

export interface EvalSeriesPoint {
  date?: string;
  value?: number | null;
  equity?: number | null;
  drawdown?: number | null;
}

export interface EvalQuantileRow {
  bucket: number;
  label: string;
  value: number | null;
  n: number;
  /** How the bucket mean was computed (sent by the engine). */
  method?: string;
}

export interface EvalSection {
  id: "ic" | "quantiles" | "risk" | "oos";
  title: string;
  status: string;
  metrics: EvalMetric[];
  series?: EvalSeriesPoint[] | EvalQuantileRow[];
  split_date?: string;
  /** Holdout section only: what the measure is, and that it is not the walk-forward backtest. */
  measure?: string;
  note?: string;
}

export interface EvalSkipped {
  id: string;
  title: string;
  reason: string;
}

export interface EvalCover {
  data_source: string;
  date_range: { start: string | null; end: string | null; bars: number };
  costs: { cost_bps: number; model: string };
  sample_size: {
    symbols: number;
    symbols_missing: string[];
    scored_pairs: number;
    method: string;
  };
  parameters: {
    expression: string;
    forward_bars: number;
    quantiles: number;
    oos_fraction: number;
    interval: string;
  };
}

export interface EvalPayload {
  status?: string;
  as_of?: string;
  source?: string | null;
  reason?: string | null;
  cover?: EvalCover | null;
  sections?: EvalSection[];
  skipped?: EvalSkipped[];
  missing_symbols?: string[];
  computed_count?: number;
}

/** Build the backend params from the form. Only the keys the handler reads are sent. */
export function buildEvalrptParams(form: EvalrptForm): Record<string, unknown> {
  return {
    universe: form.universe,
    expression: form.expression,
    forward_bars: form.forwardBars,
    quantiles: form.quantiles,
    cost_bps: form.costBps,
    oos_fraction: form.oosFraction,
    days: form.days,
  };
}

const PERCENT_METRICS = new Set([
  "max_drawdown",
  "var95",
  "cvar95",
  "total_return_net",
  "total_return_gross",
  "positive_ic_share",
  "quantile_spread",
]);

export function fmtMetricValue(metric: Pick<EvalMetric, "name" | "value">): string {
  const v = metric.value;
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  if (PERCENT_METRICS.has(metric.name) || /^bucket_\d+_mean$/.test(metric.name)) {
    return `${(v * 100).toFixed(2)}%`;
  }
  return v.toFixed(4);
}

export function fmtCount(n: number | null | undefined): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "—";
  return String(Math.trunc(n));
}

export function fmtInterval95(value: EvalMetric["ci95"]): string {
  if (!value || value[0] == null || value[1] == null) return "—";
  const fmt = (x: number) => x.toFixed(4);
  return `[${fmt(value[0])}, ${fmt(value[1])}]`;
}

export function fmtRange(cover: EvalCover | null | undefined): string {
  const r = cover?.date_range;
  if (!r || !r.start || !r.end) return "—";
  return `${r.start} to ${r.end} (${r.bars} bars)`;
}

export function fmtCosts(cover: EvalCover | null | undefined): string {
  const c = cover?.costs;
  if (!c || typeof c.cost_bps !== "number") return "—";
  return `${c.cost_bps} bps per unit of notional traded`;
}

export function fmtSampleSize(cover: EvalCover | null | undefined): string {
  const s = cover?.sample_size;
  if (!s) return "—";
  return `${s.symbols} symbols, ${s.scored_pairs} scored pairs`;
}

/** Sections the composer could not compute, in their order, each with its reason. */
export function skippedSections(payload: EvalPayload | undefined): EvalSkipped[] {
  const skipped = payload?.skipped;
  return Array.isArray(skipped) ? skipped : [];
}

export function computedSections(payload: EvalPayload | undefined): EvalSection[] {
  const sections = payload?.sections;
  return Array.isArray(sections) ? sections : [];
}

/**
 * The metric rows a section shows: each metric, followed by its t-statistic as its own row when
 * the backend computed one. A null t-statistic adds no row; it is never shown as zero.
 */
export function sectionMetricRows(section: EvalSection): EvalMetric[] {
  const rows: EvalMetric[] = [];
  for (const metric of section.metrics) {
    rows.push(metric);
    if (typeof metric.t_stat === "number" && Number.isFinite(metric.t_stat)) {
      rows.push({
        name: `${metric.name}_t_stat`,
        label: `${metric.label}, t-statistic`,
        value: metric.t_stat,
        n: metric.n,
        method:
          "t-statistic of the mean over its sample: mean divided by its standard error across the n per-date values.",
        ci95: null,
      });
    }
  }
  // Quantile bucket means are the section's headline numbers: list each with its method and n,
  // so the pane table and both exports carry them, not only the chart.
  if (section.id === "quantiles") {
    for (const row of (section.series ?? []) as EvalQuantileRow[]) {
      if (typeof row.bucket !== "number") continue;
      rows.push({
        name: `bucket_${row.bucket}_mean`,
        label: `${row.label} mean forward return`,
        value: row.value,
        n: row.n,
        method:
          row.method ??
          `Mean forward return of score bucket ${row.bucket}, averaged over the n dates it was formed.`,
        ci95: null,
      });
    }
  }
  return rows;
}

export function evalStatusText(status: unknown): string {
  switch (status) {
    case "ok":
      return "Computed";
    case "needs_input":
      return "Input needed: enter a universe";
    case "invalid_input":
      return "Invalid input";
    case "insufficient_universe":
      return "Universe too small: need two priced symbols";
    case "empty":
      return "No section had enough data";
    default:
      return typeof status === "string" && status
        ? status.replace(/_/g, " ")
        : "Unknown state";
  }
}

export function isEvalComputed(status: unknown): boolean {
  return status === "ok";
}
