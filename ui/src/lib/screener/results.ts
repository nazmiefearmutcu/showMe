/**
 * EQS result-set helpers: local text filter, sort, paging and CSV export.
 * All operate on the rows the backend already returned; none re-query.
 */
import { buildGridCsv, type GridCsvColumn } from "@/design-system/grid-csv";

export type Row = Record<string, unknown>;

/** Case-insensitive match on symbol, name or sector. Empty text keeps all rows. */
export function filterRows(rows: readonly Row[], text: string): Row[] {
  const needle = text.trim().toLowerCase();
  if (!needle) return [...rows];
  return rows.filter((r) =>
    ["symbol", "ticker", "name", "sector", "industry"].some((k) => {
      const v = r[k];
      return typeof v === "string" && v.toLowerCase().includes(needle);
    }),
  );
}

export type SortDirection = "asc" | "desc";

function isMissing(v: unknown): boolean {
  return v == null || (typeof v === "number" && !Number.isFinite(v));
}

/** Sort by a key. Missing values always sort last, in either direction. */
export function sortRows(
  rows: readonly Row[],
  key: string | null,
  dir: SortDirection,
): Row[] {
  if (!key) return [...rows];
  const sign = dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = a[key];
    const vb = b[key];
    const aMissing = isMissing(va);
    const bMissing = isMissing(vb);
    if (aMissing && bMissing) return 0;
    if (aMissing) return 1;
    if (bMissing) return -1;
    if (typeof va === "number" && typeof vb === "number") return (va - vb) * sign;
    return String(va).localeCompare(String(vb)) * sign;
  });
}

/** Numeric keys present in the rows, in first-row order (sort menu source). */
export function numericKeys(rows: readonly Row[]): string[] {
  if (!rows.length) return [];
  return Object.keys(rows[0]).filter((k) => rows.some((r) => typeof r[k] === "number"));
}

export interface PageInfo<T> {
  pageRows: T[];
  page: number;
  pageCount: number;
  /** 1-based index of the first row on the page, 0 when empty. */
  from: number;
  /** 1-based index of the last row on the page, 0 when empty. */
  to: number;
  total: number;
}

export function paginate<T>(
  rows: readonly T[],
  page: number,
  pageSize: number,
): PageInfo<T> {
  const size = Math.max(1, Math.floor(pageSize) || 1);
  const total = rows.length;
  const pageCount = Math.max(1, Math.ceil(total / size));
  const safePage = Math.min(Math.max(1, Math.floor(page) || 1), pageCount);
  const start = (safePage - 1) * size;
  const pageRows = rows.slice(start, start + size);
  return {
    pageRows,
    page: safePage,
    pageCount,
    from: total ? start + 1 : 0,
    to: total ? start + pageRows.length : 0,
    total,
  };
}

export interface ScreenerProvenance {
  dsl: string;
  universe: string;
  sources: string[];
  dataMode: string | null;
  /**
   * ISO timestamp of when the client received the result. The backend returns
   * no provider as-of time, so this is the receive time, not market data time.
   */
  asOf: string;
  matched: number | null;
  scanned: number | null;
  runId: string;
}

function oneLine(s: string): string {
  return s.replace(/[\r\n]+/g, " ");
}

/**
 * CSV for the rows on screen, preceded by a provenance comment block so the
 * file can be traced back to the query, universe, source and run.
 */
export function buildScreenerCsv(
  rows: readonly Row[],
  keys: readonly string[],
  provenance: ScreenerProvenance,
): string {
  const columns: GridCsvColumn<Row>[] = keys.map((key) => ({ key, header: key }));
  const sources = provenance.sources.length
    ? oneLine(provenance.sources.join(", "))
    : "none";
  const header = [
    "# showMe EQS export",
    `# Screen: ${oneLine(provenance.dsl) || "(none)"}`,
    `# Universe: ${oneLine(provenance.universe)}`,
    `# Data source: ${sources}`,
    `# Data mode: ${provenance.dataMode ?? "unknown"}`,
    `# Received (UTC): ${provenance.asOf}`,
    `# Matched: ${provenance.matched ?? "unknown"}  Scanned: ${provenance.scanned ?? "unknown"}  Exported rows: ${rows.length}`,
    `# Client run id: ${oneLine(provenance.runId)}`,
  ].join("\n");
  return `${header}\n${buildGridCsv(columns, [...rows])}`;
}
