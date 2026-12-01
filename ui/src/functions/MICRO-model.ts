/**
 * MICRO — pure models for the depth, time & sales and imbalance views.
 *
 * Everything here is data-shaping only (no React, no network). Honesty rules:
 * invalid or non-finite inputs are dropped, never zero-filled; windows that
 * the buffer does not fully cover are reported as partial via `complete`.
 */
import type { TapeTrade } from "@/viz/depth";

/** Imbalance history kept in memory for this session (see IMB_WINDOW_LABEL). */
export const IMB_WINDOW_MS = 30 * 60_000;
export const IMB_WINDOW_LABEL = "last 30 min";
export const IMB_MAX_SAMPLES = 1_000;
/** Heuristic thresholds on top-of-book imbalance in [-1, 1]. */
export const IMB_THRESHOLDS = ["0.2", "0.3", "0.5"] as const;
export type ImbThresholdId = (typeof IMB_THRESHOLDS)[number];
export const IMB_DEFAULT_THRESHOLD: ImbThresholdId = "0.3";

/** Tape buffer size (rolling window of the newest prints kept in the pane). */
export const TAPE_MAX_TRADES = 500;

export type ImbalanceSignal = "bid-heavy" | "ask-heavy" | "neutral";

export interface ImbalanceSample {
  /** Epoch ms of the book snapshot (request time). */
  t: number;
  /** Top-of-book imbalance in [-1, 1]. */
  v: number;
}

export interface SignalEvent {
  t: number;
  signal: ImbalanceSignal;
  v: number;
}

export function classifyImbalance(v: number, threshold: number): ImbalanceSignal {
  if (v >= threshold) return "bid-heavy";
  if (v <= -threshold) return "ask-heavy";
  return "neutral";
}

export function signalLabel(signal: ImbalanceSignal): string {
  return signal === "bid-heavy"
    ? "BID-HEAVY"
    : signal === "ask-heavy"
      ? "ASK-HEAVY"
      : "NEUTRAL";
}

/** Adds one sample, drops anything older than the window, dedupes by time. */
export function appendImbalanceSample(
  history: readonly ImbalanceSample[],
  sample: ImbalanceSample,
  windowMs: number = IMB_WINDOW_MS,
): ImbalanceSample[] {
  if (!Number.isFinite(sample.t) || !Number.isFinite(sample.v)) return [...history];
  const floor = sample.t - windowMs;
  const next = history.filter((s) => s.t >= floor && s.t !== sample.t);
  next.push(sample);
  next.sort((a, b) => a.t - b.t);
  return next.length > IMB_MAX_SAMPLES ? next.slice(next.length - IMB_MAX_SAMPLES) : next;
}

/** Points where the classified signal changes (first sample included). */
export function signalChanges(
  history: readonly ImbalanceSample[],
  threshold: number,
): SignalEvent[] {
  const out: SignalEvent[] = [];
  let prev: ImbalanceSignal | null = null;
  for (const s of history) {
    const signal = classifyImbalance(s.v, threshold);
    if (signal !== prev) {
      out.push({ t: s.t, signal, v: s.v });
      prev = signal;
    }
  }
  return out;
}

export interface ImbalanceStats {
  count: number;
  current: number | null;
  mean: number | null;
  bidHeavyShare: number | null;
  askHeavyShare: number | null;
  spanMs: number;
}

export function imbalanceStats(
  history: readonly ImbalanceSample[],
  threshold: number,
): ImbalanceStats {
  if (history.length === 0) {
    return {
      count: 0,
      current: null,
      mean: null,
      bidHeavyShare: null,
      askHeavyShare: null,
      spanMs: 0,
    };
  }
  const n = history.length;
  let sum = 0;
  let bid = 0;
  let ask = 0;
  for (const s of history) {
    sum += s.v;
    const sig = classifyImbalance(s.v, threshold);
    if (sig === "bid-heavy") bid += 1;
    else if (sig === "ask-heavy") ask += 1;
  }
  return {
    count: n,
    current: history[n - 1].v,
    mean: sum / n,
    bidHeavyShare: bid / n,
    askHeavyShare: ask / n,
    spanMs: history[n - 1].t - history[0].t,
  };
}

/* ── Time & sales ─────────────────────────────────────────────────── */

/** Validates the backend `trades` payload. Invalid rows are dropped. */
export function parseTapeTrades(raw: unknown): TapeTrade[] {
  if (!Array.isArray(raw)) return [];
  const out: TapeTrade[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const t = typeof r.t === "number" ? r.t : Number.NaN;
    const price = typeof r.price === "number" ? r.price : Number.NaN;
    const size = typeof r.size === "number" ? r.size : Number.NaN;
    if (!Number.isFinite(t) || !Number.isFinite(price) || !Number.isFinite(size)) continue;
    if (price <= 0 || size <= 0) continue;
    const side = r.side === "buy" || r.side === "sell" ? r.side : null;
    const id =
      typeof r.id === "string" || typeof r.id === "number" ? String(r.id) : undefined;
    out.push({ t, price, size, side, id });
  }
  return sortTrades(out);
}

function sortTrades(trades: TapeTrade[]): TapeTrade[] {
  return trades.sort((a, b) => a.t - b.t || numericId(a) - numericId(b));
}

function numericId(trade: TapeTrade): number {
  const n = Number(trade.id);
  return Number.isFinite(n) ? n : 0;
}

/** Merges a fresh poll into the rolling buffer: dedupe by id, keep newest `max`. */
export function mergeTapeTrades(
  prev: readonly TapeTrade[],
  next: readonly TapeTrade[],
  max: number = TAPE_MAX_TRADES,
): TapeTrade[] {
  const byId = new Map<string, TapeTrade>();
  for (const trade of [...prev, ...next]) {
    const key = trade.id ?? `${trade.t}:${trade.price}:${trade.size}:${trade.side ?? ""}`;
    byId.set(key, trade);
  }
  const merged = sortTrades([...byId.values()]);
  return merged.length > max ? merged.slice(merged.length - max) : merged;
}

export interface FlowWindow {
  windowMs: number;
  buyVolume: number;
  sellVolume: number;
  buyShare: number | null;
  prints: number;
  /** Span of the window actually covered by the buffer (ms, capped at windowMs). */
  coveredMs: number;
  /** False when the buffer does not reach back to the window start. */
  complete: boolean;
}

/** Buy vs sell base volume over a trailing window ending at `nowMs`. */
export function flowWindow(
  trades: readonly TapeTrade[],
  nowMs: number,
  windowMs: number,
): FlowWindow {
  const start = nowMs - windowMs;
  let buy = 0;
  let sell = 0;
  let prints = 0;
  let oldest: number | null = null;
  for (const trade of trades) {
    if (oldest == null || trade.t < oldest) oldest = trade.t;
    if (trade.t < start || trade.t > nowMs) continue;
    prints += 1;
    if (trade.side === "buy") buy += trade.size;
    else if (trade.side === "sell") sell += trade.size;
  }
  const classified = buy + sell;
  const coveredMs = oldest == null ? 0 : Math.max(0, Math.min(windowMs, nowMs - oldest));
  return {
    windowMs,
    buyVolume: buy,
    sellVolume: sell,
    buyShare: classified > 0 ? buy / classified : null,
    prints,
    coveredMs,
    complete: oldest != null && oldest <= start,
  };
}

/**
 * Prints per bucket over the trailing span. Buckets that start before the
 * buffer's oldest print are gaps (null), not zero.
 */
export function printsPerBucket(
  trades: readonly TapeTrade[],
  nowMs: number,
  bucketMs: number,
  spanMs: number,
): { t: number; v: number | null }[] {
  const first = Math.floor((nowMs - spanMs) / bucketMs) * bucketMs;
  const last = Math.floor(nowMs / bucketMs) * bucketMs;
  const oldest = trades.length ? trades[0].t : null;
  const counts = new Map<number, number>();
  for (const trade of trades) {
    if (trade.t < first || trade.t > nowMs) continue;
    const b = Math.floor(trade.t / bucketMs) * bucketMs;
    counts.set(b, (counts.get(b) ?? 0) + 1);
  }
  const out: { t: number; v: number | null }[] = [];
  for (let b = first; b <= last; b += bucketMs) {
    const covered = oldest != null && b >= Math.floor(oldest / bucketMs) * bucketMs;
    out.push({ t: b, v: covered ? (counts.get(b) ?? 0) : null });
  }
  return out;
}
