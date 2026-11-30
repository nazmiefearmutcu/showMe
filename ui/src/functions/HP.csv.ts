import type { ImportCell } from "@/sheet/io";
import type { SheetTableInput } from "@/sheet/bridge";

export interface HPRow {
  date?: string;
  ts?: string;
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  adj_close?: number;
  adjClose?: number;
  volume?: number;
}

export function buildCsv(rows: HPRow[]): string {
  const header = ["date", "open", "high", "low", "close", "adj_close", "volume"];
  const lines = [header.join(",")];
  for (const r of rows) {
    lines.push(
      [
        csvCell(fmtDate(r.date ?? r.ts)),
        csvCell(r.open),
        csvCell(r.high),
        csvCell(r.low),
        csvCell(r.close),
        csvCell(r.adj_close ?? r.adjClose),
        csvCell(r.volume),
      ].join(","),
    );
  }
  return lines.join("\n");
}

function fmtDate(v: string | undefined): string {
  if (!v) return "—";
  try {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return v.slice(0, 10);
    return d.toISOString().slice(0, 10);
  } catch {
    return v;
  }
}

function csvCell(v: unknown): string {
  if (v == null || v === "") return "";
  const s = String(v);
  if (s.includes(",") || s.includes('"') || s.includes("\n")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * The bars as a SHEET table: the same columns and values as the CSV download.
 * The as-of stamp is the envelope's observation time, or, when the envelope has
 * none, the time of the newest bar in the table (whatever order it is sorted in).
 */
export function buildSheetTable(
  rows: HPRow[],
  meta: { symbol: string; range: string; asOf: string | undefined },
): SheetTableInput {
  const headers = ["date", "open", "high", "low", "close", "adj_close", "volume"];
  const body: ImportCell[][] = rows.map((r) => [
    (r.date ?? r.ts) ? fmtDate(r.date ?? r.ts) : null,
    finiteCell(r.open),
    finiteCell(r.high),
    finiteCell(r.low),
    finiteCell(r.close),
    finiteCell(r.adj_close ?? r.adjClose),
    finiteCell(r.volume),
  ]);
  const asOf = meta.asOf ?? newestBarTime(rows);
  return {
    sourceCode: "HP",
    title: `Historical price — ${meta.symbol} ${meta.range}`,
    asOf,
    headers,
    rows: body,
  };
}

/** The latest parseable bar time, or "" when no bar carries a date. */
function newestBarTime(rows: HPRow[]): string {
  let best: { time: number; text: string } | null = null;
  for (const r of rows) {
    const text = r.date ?? r.ts ?? "";
    const time = Date.parse(text);
    if (!Number.isNaN(time) && (best === null || time > best.time)) {
      best = { time, text };
    }
  }
  return best?.text ?? "";
}

function finiteCell(v: number | undefined): ImportCell {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
