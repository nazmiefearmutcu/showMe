/**
 * BTFW batch panel: runs the open backtest settings on every staged symbol and
 * lists the out-of-sample results side by side. Nothing runs until the user
 * presses the button. A change to the staged list or to the settings clears the
 * table, because the old rows would no longer match what is shown above.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { DataGrid, type DataGridColumn } from "@/design-system/DataGrid";
import { formatPercent, formatMissing } from "@/lib/format";
import { runFunction } from "@/lib/functions";
import {
  batchSummaryLine,
  batchSymbols,
  pendingBatchRows,
  runBacktestBatch,
  type BatchRow,
  type BatchStatus,
} from "./BTFW-batch-model";

/** Requests in flight at once. The backend paces its own upstream calls, so a small number keeps the queue calm. */
const BATCH_CONCURRENCY = 2;
/** A single walk-forward run can take longer than an ordinary read. */
const BATCH_TIMEOUT_MS = 120_000;

const STATUS_LABEL: Record<BatchStatus, string> = {
  pending: "Waiting",
  running: "Running",
  ok: "Measured",
  no_metrics: "No metrics",
  error: "Failed",
};

function decimal(value: number | null, digits: number): string {
  if (value === null) return formatMissing;
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
}

export interface BtfwBatchPanelProps {
  /** The staged symbols, in staging order. */
  symbols: readonly string[];
  /** The BTFW request params the open pane sends (strategy, window, walk settings, live). The symbol is added per run. */
  params: Record<string, unknown>;
  /** Opens a symbol in the single-symbol view above. */
  onOpen: (symbol: string) => void;
}

export function BtfwBatchPanel({ symbols, params, onOpen }: BtfwBatchPanelProps) {
  const list = useMemo(() => batchSymbols(symbols), [symbols]);
  const paramsKey = useMemo(() => JSON.stringify(params), [params]);
  const scopeKey = `${list.join(",")}|${paramsKey}`;
  const [rows, setRows] = useState<BatchRow[]>(() => pendingBatchRows(list));
  const [running, setRunning] = useState(false);
  const [finishedAt, setFinishedAt] = useState<string | null>(null);
  const [stopped, setStopped] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);

  // A new staged list or new settings clears the table and stops any run still going.
  useEffect(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    setRows(pendingBatchRows(list));
    setRunning(false);
    setFinishedAt(null);
    setStopped(false);
    // scopeKey carries list and paramsKey; re-run only when they change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey]);

  useEffect(() => () => controllerRef.current?.abort(), []);

  const start = () => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setRunning(true);
    setStopped(false);
    setFinishedAt(null);
    setRows(pendingBatchRows(list));
    runBacktestBatch(
      list,
      async (symbol) => {
        const result = await runFunction("BTFW", {
          symbol,
          params,
          signal: controller.signal,
          timeoutMs: BATCH_TIMEOUT_MS,
        });
        return result.data;
      },
      {
        concurrency: BATCH_CONCURRENCY,
        signal: controller.signal,
        onStart: (symbol) => {
          if (controller.signal.aborted) return;
          setRows((prev) =>
            prev.map((r) => (r.symbol === symbol ? { ...r, status: "running" } : r)),
          );
        },
        onRow: (row) => {
          if (controller.signal.aborted) return;
          setRows((prev) => prev.map((r) => (r.symbol === row.symbol ? row : r)));
        },
      },
    ).then(() => {
      if (controllerRef.current !== controller) return;
      controllerRef.current = null;
      setRunning(false);
      if (controller.signal.aborted) setStopped(true);
      else setFinishedAt(new Date().toISOString());
    });
  };

  const stop = () => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    setRunning(false);
    setStopped(true);
    // Requests cut off by Stop never report a row, so a row still marked running goes back to waiting.
    setRows((prev) =>
      prev.map((r) => (r.status === "running" ? { ...r, status: "pending" } : r)),
    );
  };

  const columns: DataGridColumn<BatchRow>[] = [
    {
      key: "symbol",
      header: "Symbol",
      sortable: true,
      width: 110,
      render: (row) => (
        <button
          type="button"
          className="btn btn--ghost u-btn-mini"
          aria-label={`Open ${row.symbol} in the single-symbol view`}
          onClick={() => onOpen(row.symbol)}
        >
          {row.symbol}
        </button>
      ),
    },
    {
      key: "status",
      header: "Status",
      sortable: true,
      width: 110,
      sortValue: (row) => STATUS_LABEL[row.status],
      render: (row) => STATUS_LABEL[row.status],
    },
    {
      key: "totalReturn",
      header: "Return (OOS)",
      align: "right",
      numeric: true,
      sortable: true,
      width: 130,
      render: (row) => formatPercent(row.totalReturn, { fromFraction: true, signed: true }),
    },
    {
      key: "sharpe",
      header: "Sharpe",
      align: "right",
      numeric: true,
      sortable: true,
      width: 90,
      render: (row) => decimal(row.sharpe, 2),
    },
    {
      key: "maxDrawdown",
      header: "Max drawdown",
      align: "right",
      numeric: true,
      sortable: true,
      width: 130,
      render: (row) => formatPercent(row.maxDrawdown, { fromFraction: true }),
    },
    {
      key: "trades",
      header: "Trades",
      align: "right",
      numeric: true,
      sortable: true,
      width: 90,
      render: (row) =>
        row.trades === null ? formatMissing : String(Math.round(row.trades)),
    },
    {
      key: "reason",
      header: "Note",
      render: (row) => row.reason ?? "",
    },
  ];

  const done = rows.filter((r) => r.status !== "pending" && r.status !== "running").length;
  const hasRun = finishedAt !== null || stopped || running || done > 0;

  return (
    <section
      className="portfolio-batch-panel"
      aria-label="Batch backtest"
      style={{ display: "grid", gap: 8 }}
    >
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <strong style={{ fontSize: 13 }}>Batch run</strong>
        <span className="u-text-mute u-text-11">
          Same strategy and window for each of {list.length} symbol
          {list.length === 1 ? "" : "s"}.
        </span>
        <span style={{ flex: 1 }} />
        {running ? (
          <>
            <span role="status" className="u-text-mute u-text-11">
              Running {done} of {list.length}
            </span>
            <button type="button" className="btn btn--ghost u-btn-mini" onClick={stop}>
              Stop
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn--accent u-btn-mini"
            onClick={start}
            disabled={list.length === 0}
          >
            {hasRun ? "Run batch again" : `Run batch on ${list.length}`}
          </button>
        )}
      </div>

      {hasRun ? (
        <p
          className="u-text-mute u-text-11"
          role="status"
          aria-live="polite"
          style={{ margin: 0 }}
        >
          {batchSummaryLine(rows)}
          {stopped ? " · stopped before every symbol finished" : ""}
          {finishedAt
            ? ` · finished ${new Date(finishedAt).toISOString().replace("T", " ").slice(0, 19)} UTC`
            : ""}
          {" · source: BTFW walk-forward backtest, one run per symbol"}
        </p>
      ) : null}

      {hasRun ? (
        <DataGrid
          columns={columns}
          rows={rows}
          rowKey={(row) => row.symbol}
          density="compact"
          ariaLabel="Batch backtest results"
        />
      ) : null}
    </section>
  );
}

export default BtfwBatchPanel;
