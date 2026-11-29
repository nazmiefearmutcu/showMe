/**
 * Watchlist CSV import/export.
 *
 * Import accepts one ticker per line, in the first column. A header row
 * (`symbol`, `ticker`) is skipped, `#` lines are comments, and comma,
 * semicolon or tab delimiters are detected from the first data line. Values
 * are returned raw; `importSymbolsToList` in lib/watchlist.ts normalizes,
 * de-duplicates and reports invalid tickers, so nothing is dropped silently.
 *
 * Export writes the list's own rows only (no quotes or prices), with a
 * provenance header so the file says where the symbols came from.
 */
import { buildCsv, downloadCsv } from "@/viz/export";
import type { WatchlistRow } from "./watchlist";

export const WATCHLIST_CSV_MAX_LINES = 5000;

const HEADER_TOKENS = new Set(["symbol", "ticker", "symbols", "tickers"]);

function detectDelimiter(line: string): string {
  if (line.includes("\t")) return "\t";
  if (line.includes(";") && !line.includes(",")) return ";";
  return ",";
}

/** Split one CSV line, honouring double quotes around a cell. */
function splitLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
    } else if (ch === delimiter && !quoted) {
      cells.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells;
}

/**
 * Extract the first-column ticker from each data line. Returns raw strings
 * (trimmed, possibly empty or invalid) in file order.
 */
export function parseWatchlistCsv(text: string): string[] {
  // Excel writes a UTF-8 byte-order mark; without stripping it the header
  // token no longer matches and "symbol" is reported as an invalid ticker.
  const lines = String(text ?? "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .slice(0, WATCHLIST_CSV_MAX_LINES)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  if (lines.length === 0) return [];
  const delimiter = detectDelimiter(lines[0]);
  const out: string[] = [];
  lines.forEach((line, index) => {
    const first = splitLine(line, delimiter)[0]?.trim() ?? "";
    if (index === 0 && HEADER_TOKENS.has(first.toLowerCase())) return;
    if (first) out.push(first);
  });
  return out;
}

/** Build CSV text for a list (exposed for tests and for the download helper). */
export function buildWatchlistCsv(
  rows: readonly WatchlistRow[],
  listName: string,
  asOf: Date = new Date(),
): string {
  return buildCsv(
    ["symbol", "label", "added_at"],
    rows.map((r) => [r.symbol, r.label ?? "", r.added_at ?? ""]),
    {
      source: "showMe watchlist (user-entered symbols; no quotes included)",
      asOf: asOf.toISOString(),
      note: `list: ${listName}`,
    },
  );
}

/** Slug used for the download filename. */
export function watchlistFileStem(listName: string): string {
  const slug = listName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `watchlist-${slug || "list"}`;
}

/** Trigger a CSV download of the list. Returns false where downloads are unavailable. */
export function exportWatchlistCsv(
  rows: readonly WatchlistRow[],
  listName: string,
): boolean {
  return downloadCsv(
    watchlistFileStem(listName),
    ["symbol", "label", "added_at"],
    rows.map((r) => [r.symbol, r.label ?? "", r.added_at ?? ""]),
    {
      source: "showMe watchlist (user-entered symbols; no quotes included)",
      asOf: new Date().toISOString(),
      note: `list: ${listName}`,
    },
  );
}
