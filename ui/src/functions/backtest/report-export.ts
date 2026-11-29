/**
 * Export helpers for the backtest results view.
 *
 * The ledger CSV is built from the rows the report carries (the full ledger
 * up to the backend cap, which the export names in its header), so the file
 * matches the table on screen. The JSON export is the whole report with its
 * provenance. Both carry the source and as-of stamp.
 */
import { buildCsv, downloadCsv } from "@/viz";
import type { BacktestReport, LedgerRow } from "./report-model";
import { ledgerCell, ledgerColumns } from "./report-model";

export interface ExportStamp {
  source: string | null;
  asOf: string | null;
  note: string | null;
}

export function exportStamp(report: BacktestReport): ExportStamp {
  const parts: string[] = [];
  if (report.symbol) parts.push(report.symbol);
  if (report.interval) parts.push(report.interval);
  if (report.bars !== null) parts.push(`${report.bars} bars`);
  if (report.costs) parts.push(report.costs);
  return {
    source: report.source,
    asOf: report.as_of,
    note: parts.length ? parts.join(" · ") : null,
  };
}

/** Ledger as CSV text: provenance lines, a header row, one row per trade. */
export function ledgerCsv(report: BacktestReport): string {
  const columns = ledgerColumns(report.trades);
  const header = columns.map((c) => c.header);
  const rows = report.trades.map((row: LedgerRow) =>
    columns.map((c) => ledgerCell(row, c.key)),
  );
  const stamp = exportStamp(report);
  const truncation = report.tradesTruncated
    ? `ledger capped at the first ${report.trades.length} of ${report.tradesTotal} trades`
    : null;
  const note = [stamp.note, truncation].filter(Boolean).join(" · ") || null;
  return buildCsv(header, rows, { source: stamp.source, asOf: stamp.asOf, note });
}

/** Download the ledger CSV. Returns false where the environment cannot download. */
export function downloadLedgerCsv(report: BacktestReport, stem: string): boolean {
  const columns = ledgerColumns(report.trades);
  const header = columns.map((c) => c.header);
  const rows = report.trades.map((row: LedgerRow) =>
    columns.map((c) => ledgerCell(row, c.key)),
  );
  const stamp = exportStamp(report);
  const day = (stamp.asOf ?? new Date().toISOString()).slice(0, 10);
  return downloadCsv(`${stem}-trades-${day}`, header, rows, {
    source: stamp.source,
    asOf: stamp.asOf,
    note: stamp.note,
  });
}

/** The whole report as pretty JSON, with the provenance that makes it citable. */
export function reportJson(report: BacktestReport): string {
  const stamp = exportStamp(report);
  return `${JSON.stringify(
    {
      provenance: {
        source: stamp.source,
        as_of: stamp.asOf,
        symbol: report.symbol,
        interval: report.interval,
        bars: report.bars,
        first_bar: report.first_bar,
        last_bar: report.last_bar,
        costs: report.costs,
        fill_model: report.fillModel,
      },
      metrics: report.metrics,
      trades: report.trades,
      trades_total: report.tradesTotal,
      trades_truncated: report.tradesTruncated,
      drawdown_episodes: report.episodes,
      monthly_returns: report.monthly,
      benchmark: report.benchmark,
      null_baseline: report.nullBaseline,
      methodology: report.methodology,
    },
    null,
    2,
  )}\n`;
}

/** Trigger a text download. Returns false where the environment cannot download. */
export function downloadText(filename: string, text: string, mime: string): boolean {
  if (typeof document === "undefined" || typeof URL === "undefined") return false;
  if (typeof URL.createObjectURL !== "function") return false;
  try {
    const blob = new Blob([text], { type: `${mime};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    return true;
  } catch {
    return false;
  }
}

export function downloadReportJson(report: BacktestReport, stem: string): boolean {
  const day = (report.as_of ?? new Date().toISOString()).slice(0, 10);
  return downloadText(`${stem}-report-${day}.json`, reportJson(report), "application/json");
}
