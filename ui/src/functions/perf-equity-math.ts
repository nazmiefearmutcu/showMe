/**
 * PERF equity maths — pure helpers for the bot equity charts.
 *
 * Honesty rules encoded here:
 *  - A missing or non-finite equity value is a GAP (v: null), never a zero.
 *  - The backend's first curve point carries the literal time "start" (no
 *    timestamp). It is placed at the earliest trade entry time; when no trade
 *    carries a usable time the point is dropped rather than invented.
 *  - Comparison curves are rebased to 100 at the first bar that EVERY selected
 *    series shares (the latest of their first bars). Nothing before that bar is
 *    drawn, and the caller states the window.
 *  - Bot mode is labelled from the data: "shadow" means paper (signals only, no
 *    orders); "live" means live orders; anything else is "simulated".
 */
import type { TsPoint } from "@/viz/timeseries";
import type { TradeRow } from "@/lib/performance-store";

export type BotSeriesMode = "paper" | "live" | "simulated";

/** Map the leaderboard `mode` field onto the label the data supports. */
export function botModeLabel(mode: string | null | undefined): BotSeriesMode {
  if (mode === "shadow") return "paper";
  if (mode === "live") return "live";
  return "simulated";
}

/**
 * Convert a backend equity curve into epoch-ms points. Non-finite equity is a
 * gap. Points whose time cannot be resolved are dropped (never invented).
 */
export function equityToPoints(
  curve: readonly { t: string; equity: number }[],
  trades: readonly Pick<TradeRow, "entry_time">[],
): TsPoint[] {
  let startT = Number.NaN;
  for (const tr of trades) {
    const t = Date.parse(tr.entry_time);
    if (Number.isFinite(t) && (!Number.isFinite(startT) || t < startT)) startT = t;
  }
  const out: TsPoint[] = [];
  curve.forEach((p, i) => {
    let t = Date.parse(p.t);
    if (!Number.isFinite(t) && i === 0) t = startT;
    if (!Number.isFinite(t)) return;
    out.push({ t, v: Number.isFinite(p.equity) ? p.equity : null });
  });
  return out.sort((a, b) => a.t - b.t);
}

/** Equity points for a loaded bot detail (see equityToPoints). */
export function detailToPoints(detail: {
  equity_curve: readonly { t: string; equity: number }[];
  trades: readonly Pick<TradeRow, "entry_time">[];
}): TsPoint[] {
  return equityToPoints(detail.equity_curve, detail.trades);
}

/** Number of points that carry a finite value. */
export function finiteCount(points: readonly TsPoint[]): number {
  let n = 0;
  for (const p of points) if (p.v != null && Number.isFinite(p.v)) n += 1;
  return n;
}

/**
 * Underwater curve in percent: value / running peak - 1, times 100 (<= 0).
 * Gaps stay gaps. A non-positive peak cannot define a drawdown, so it is a gap.
 */
export function drawdownPct(points: readonly TsPoint[]): TsPoint[] {
  let peak = Number.NEGATIVE_INFINITY;
  return points.map((p) => {
    if (p.v == null || !Number.isFinite(p.v)) return { t: p.t, v: null };
    peak = Math.max(peak, p.v);
    if (!(peak > 0)) return { t: p.t, v: null };
    return { t: p.t, v: (p.v / peak - 1) * 100 };
  });
}

/** Deepest drawdown in percent (<= 0), or null when there is no finite value. */
export function maxDrawdownPct(points: readonly TsPoint[]): number | null {
  let worst: number | null = null;
  for (const dd of drawdownPct(points)) {
    if (dd.v == null) continue;
    if (worst == null || dd.v < worst) worst = dd.v;
  }
  return worst;
}

/** Final change from the first finite value, in percent. Null when undefined. */
export function finalReturnPct(points: readonly TsPoint[]): number | null {
  let first: number | null = null;
  let last: number | null = null;
  for (const p of points) {
    if (p.v == null || !Number.isFinite(p.v)) continue;
    if (first == null) first = p.v;
    last = p.v;
  }
  if (first == null || last == null || !(first > 0)) return null;
  return (last / first - 1) * 100;
}

export interface CompareInput {
  id: string;
  label: string;
  points: readonly TsPoint[];
}

export interface CompareSeries {
  id: string;
  label: string;
  /** Rebased points: 100 at the common start, then the series' own steps. */
  points: TsPoint[];
  finalReturnPct: number | null;
  maxDrawdownPct: number | null;
}

export interface CompareResult {
  series: CompareSeries[];
  /** Series that could not be drawn, with a plain reason. */
  excluded: { id: string; label: string; reason: string }[];
  /** The window every drawn series covers; null when nothing is drawable. */
  window: { from: number; to: number } | null;
}

/**
 * Rebase several equity curves to 100 at the first bar they all share.
 *
 * The common start is the latest first finite bar across the drawable series,
 * so no series is extended backwards. Each series is read as a step function
 * at that bar (its last value at or before it). Series with fewer than two
 * finite points, or a non-positive base, are excluded with a reason.
 */
export function rebaseCompare(inputs: readonly CompareInput[]): CompareResult {
  const excluded: CompareResult["excluded"] = [];
  const eligible: { input: CompareInput; clean: TsPoint[] }[] = [];
  for (const input of inputs) {
    const clean = [...input.points]
      .filter((p) => Number.isFinite(p.t))
      .sort((a, b) => a.t - b.t);
    if (finiteCount(clean) < 2) {
      excluded.push({
        id: input.id,
        label: input.label,
        reason: "fewer than 2 data points",
      });
      continue;
    }
    eligible.push({ input, clean });
  }
  if (eligible.length === 0) return { series: [], excluded, window: null };

  let commonStart = Number.NEGATIVE_INFINITY;
  for (const { clean } of eligible) {
    const first = clean.find((p) => p.v != null && Number.isFinite(p.v));
    if (first && first.t > commonStart) commonStart = first.t;
  }

  const series: CompareSeries[] = [];
  let windowTo = commonStart;
  for (const { input, clean } of eligible) {
    let base: number | null = null;
    for (const p of clean) {
      if (p.t > commonStart) break;
      if (p.v != null && Number.isFinite(p.v)) base = p.v;
    }
    if (base == null || !(base > 0)) {
      excluded.push({
        id: input.id,
        label: input.label,
        reason: "no positive value at the common start",
      });
      continue;
    }
    const rebased: TsPoint[] = [{ t: commonStart, v: 100 }];
    for (const p of clean) {
      if (p.t <= commonStart) continue;
      rebased.push({
        t: p.t,
        v: p.v == null || !Number.isFinite(p.v) ? null : (p.v / base) * 100,
      });
    }
    const last = rebased[rebased.length - 1];
    if (last.t > windowTo) windowTo = last.t;
    series.push({
      id: input.id,
      label: input.label,
      points: rebased,
      finalReturnPct: finalReturnPct(rebased),
      maxDrawdownPct: maxDrawdownPct(rebased),
    });
  }
  if (series.length === 0) return { series, excluded, window: null };
  return { series, excluded, window: { from: commonStart, to: windowTo } };
}

/**
 * Legend name per bot: the symbol, with a short bot id appended when two
 * selected bots share a symbol, so no two legend entries read the same.
 */
export function compareDisplayNames(
  bots: readonly { bot_id: string; symbol: string }[],
): Map<string, string> {
  const counts = new Map<string, number>();
  for (const b of bots) counts.set(b.symbol, (counts.get(b.symbol) ?? 0) + 1);
  const names = new Map<string, string>();
  for (const b of bots) {
    const shared = (counts.get(b.symbol) ?? 0) > 1;
    names.set(b.bot_id, shared ? `${b.symbol} #${b.bot_id.slice(0, 6)}` : b.symbol);
  }
  return names;
}

/** Human label for a series: "SYMBOL · paper · +4.2% · max DD −3.1%". */
export function compareSeriesLabel(
  symbol: string,
  mode: BotSeriesMode,
  finalPct: number | null,
  ddPct: number | null,
  fmtPct: (n: number | null, signed: boolean) => string,
): string {
  return `${symbol} · ${mode} · ${fmtPct(finalPct, true)} · max DD ${fmtPct(ddPct, false)}`;
}
