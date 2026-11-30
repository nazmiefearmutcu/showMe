/**
 * BTFW batch run: one walk-forward backtest per staged symbol, run from the
 * pane with the same strategy and window the user has set. The backend answers
 * one symbol per request, so a batch is a short queue of those requests. This
 * module holds the pure parts: how one answer becomes a row, how the queue runs
 * with a fixed concurrency, and the summary line. A missing metric stays null.
 */

export type BatchStatus = "pending" | "running" | "ok" | "no_metrics" | "error";

export interface BatchRow {
  symbol: string;
  status: BatchStatus;
  /** Out-of-sample total return as a fraction (0.12 = 12%). Null when not measured. */
  totalReturn: number | null;
  sharpe: number | null;
  maxDrawdown: number | null;
  trades: number | null;
  /** Why the row has no measured result, or the error text. Null for an ok row. */
  reason: string | null;
}

/** The subset of a BTFW answer the batch reads. Unknown shapes are tolerated. */
export interface BtfwBatchPayload {
  status?: unknown;
  reason?: unknown;
  /** A placeholder answer (no run was made) carries its explanation here instead of reason. */
  disclaimer?: unknown;
  summary?: unknown;
  metrics?: unknown;
  /** The full entry/exit ledger; total is the trade-event count the BTFW methodology defines. */
  trade_ledger?: unknown;
}

function finiteOrNull(value: unknown): number | null {
  if (typeof value === "boolean") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const n =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function textOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Symbols trimmed, upper-cased, de-duplicated (first occurrence wins). */
export function batchSymbols(symbols: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of symbols) {
    const sym = String(raw ?? "")
      .trim()
      .toUpperCase();
    if (sym && !out.includes(sym)) out.push(sym);
  }
  return out;
}

export function pendingBatchRows(symbols: readonly string[]): BatchRow[] {
  return batchSymbols(symbols).map((symbol) => ({
    symbol,
    status: "pending",
    totalReturn: null,
    sharpe: null,
    maxDrawdown: null,
    trades: null,
    reason: null,
  }));
}

/** One finished BTFW answer as a row. A run with no measured out-of-sample figures is a gap, not a zero. */
export function batchRowFromPayload(symbol: string, payload: unknown): BatchRow {
  const data = recordOf(payload) as BtfwBatchPayload;
  const summary = recordOf(data.summary);
  const metrics = recordOf(data.metrics);
  const ledger = recordOf(data.trade_ledger);
  const base = {
    symbol,
    totalReturn: finiteOrNull(summary.oos_total_return),
    sharpe: finiteOrNull(summary.oos_sharpe),
    maxDrawdown: finiteOrNull(summary.oos_max_drawdown),
    trades: finiteOrNull(ledger.total) ?? finiteOrNull(metrics.trade_count),
  };
  if (data.status === "ok") {
    const measured =
      base.totalReturn !== null || base.sharpe !== null || base.maxDrawdown !== null;
    if (measured) return { ...base, status: "ok", reason: null };
    return {
      ...base,
      status: "no_metrics",
      reason:
        textOf(summary.reason) ??
        "The run finished without measured out-of-sample figures.",
    };
  }
  const status = textOf(data.status) ?? "no_result";
  return {
    ...base,
    totalReturn: null,
    sharpe: null,
    maxDrawdown: null,
    trades: null,
    status: "error",
    reason:
      textOf(data.reason) ??
      textOf(data.disclaimer) ??
      `The backtest returned status "${status}".`,
  };
}

/** A request that threw (network, timeout, unknown function) as a row with its message. */
export function batchRowFromFailure(symbol: string, message: string): BatchRow {
  return {
    symbol,
    status: "error",
    totalReturn: null,
    sharpe: null,
    maxDrawdown: null,
    trades: null,
    reason: message.trim() || "The backtest request failed.",
  };
}

export interface BatchRunOptions {
  /** Runs at most this many symbols at a time. Clamped to 1..4. */
  concurrency?: number;
  /** Called when a symbol's request starts. */
  onStart?: (symbol: string) => void;
  /** Called once per symbol, when its row is final. */
  onRow?: (row: BatchRow) => void;
  /** Stops starting new symbols once aborted; running ones finish. */
  signal?: AbortSignal;
}

/**
 * Runs `run` for every symbol with a fixed concurrency and returns the rows in
 * the order of the symbols. A thrown error becomes an error row; the batch keeps going.
 */
export async function runBacktestBatch(
  symbols: readonly string[],
  run: (symbol: string) => Promise<unknown>,
  options: BatchRunOptions = {},
): Promise<BatchRow[]> {
  const list = batchSymbols(symbols);
  const width = Math.min(4, Math.max(1, Math.floor(options.concurrency ?? 2)));
  const rows = new Map<string, BatchRow>();
  let next = 0;

  const worker = async (): Promise<void> => {
    while (next < list.length) {
      if (options.signal?.aborted) return;
      const symbol = list[next];
      next += 1;
      options.onStart?.(symbol);
      let row: BatchRow;
      try {
        row = batchRowFromPayload(symbol, await run(symbol));
      } catch (err) {
        row = batchRowFromFailure(symbol, err instanceof Error ? err.message : String(err));
      }
      rows.set(symbol, row);
      options.onRow?.(row);
    }
  };

  await Promise.all(Array.from({ length: Math.min(width, list.length) }, () => worker()));
  return list.map((symbol) => rows.get(symbol) ?? pendingBatchRows([symbol])[0]);
}

export interface BatchCounts {
  total: number;
  ok: number;
  noMetrics: number;
  errors: number;
  pending: number;
}

export function batchCounts(rows: readonly BatchRow[]): BatchCounts {
  let ok = 0;
  let noMetrics = 0;
  let errors = 0;
  let pending = 0;
  for (const row of rows) {
    if (row.status === "ok") ok += 1;
    else if (row.status === "no_metrics") noMetrics += 1;
    else if (row.status === "error") errors += 1;
    else pending += 1;
  }
  return { total: rows.length, ok, noMetrics, errors, pending };
}

/** Plain-language summary of a batch, e.g. "3 of 5 measured · 1 no metrics · 1 failed". */
export function batchSummaryLine(rows: readonly BatchRow[]): string {
  const c = batchCounts(rows);
  const parts = [`${c.ok} of ${c.total} measured`];
  if (c.noMetrics) parts.push(`${c.noMetrics} without metrics`);
  if (c.errors) parts.push(`${c.errors} failed`);
  if (c.pending) parts.push(`${c.pending} waiting`);
  return parts.join(" · ");
}
