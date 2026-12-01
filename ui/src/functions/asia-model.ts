/**
 * ASIA pane model — pure helpers (no React). Every number that reaches the
 * screen passes through `numberOrNull`: a missing, dash or non-finite value is
 * a gap (null, drawn as an em dash), never a zero.
 */
import type { TreemapNode, TsPoint } from "@/viz";
import { formatCompact } from "@/viz";

export type AsiaView =
  "board" | "flows" | "boards" | "company" | "hot" | "baskets" | "explorer";

export const VIEW_OPTIONS: ReadonlyArray<{ id: AsiaView; label: string }> = [
  { id: "board", label: "Board" },
  { id: "flows", label: "Flows" },
  { id: "boards", label: "Boards" },
  { id: "company", label: "Company" },
  { id: "hot", label: "Hot" },
  { id: "baskets", label: "Baskets" },
  { id: "explorer", label: "Explorer" },
];

export const MARKET_OPTIONS = ["CN", "HK"] as const;
export const SORT_OPTIONS = ["turnover", "change", "volume"] as const;
export const FLOW_OPTIONS = ["hsgt", "margin", "fund_flow"] as const;
export const BOARD_KIND_OPTIONS = ["industry", "concept"] as const;
export const DAY_OPTIONS = [5, 10, 20, 60, 120] as const;
/** Explorer categories, in the order the segmented control shows them. Mirrors backend CATALOG. */
export const ENDPOINT_CATEGORIES = [
  "Realtime",
  "Historical",
  "Margin and HSGT",
  "Fund flow",
  "Boards",
  "Holders",
  "Financials",
  "Hot news",
] as const;
/** Explorer region filter by exchange suffix. ALL keeps every row. */
export const EXPLORER_REGION_OPTIONS = ["ALL", "CN A", "CN B", "HK", "US"] as const;
export const BASKET_OPTIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "india", label: "India" },
  { id: "china_adr", label: "China ADRs" },
  { id: "japan", label: "Japan" },
  { id: "korea", label: "Korea" },
  { id: "hong_kong", label: "Hong Kong" },
  { id: "us_megacaps", label: "US megacaps" },
  { id: "djia", label: "Dow 30 (ICX roster)" },
  { id: "ndx", label: "Nasdaq-100 (subset)" },
];

/** Whether a basket answer is a curated subset of its index (the backend says so in summary.partial). */
export function basketPartialNote(summary: Record<string, unknown> | null | undefined): string | null {
  if (!summary || summary.partial !== true) return null;
  const listed = numberOrNull(summary.listed);
  const official = numberOrNull(summary.official_count);
  if (listed === null || official === null) return null;
  return `Curated subset: ${listed} of ${official} index members are bundled. This is not the full index.`;
}

/** Endpoint catalogue shown by the explorer. Mirrors backend asia.py CATALOG (ids and params). */
export const ENDPOINT_CATALOG: ReadonlyArray<{
  id: string;
  category: string;
  title: string;
  description: string;
  params: readonly string[];
}> = [
  {
    id: "cn_spot",
    category: "Realtime",
    title: "China A-share ranking",
    description: "Top listings by turnover, change or volume, CNY.",
    params: ["sort", "limit"],
  },
  {
    id: "hk_spot",
    category: "Realtime",
    title: "Hong Kong ranking",
    description: "Top listings by turnover, change or volume, HKD.",
    params: ["sort", "limit"],
  },
  {
    id: "kline_daily",
    category: "Historical",
    title: "Daily candles",
    description:
      "Daily open, high, low, close, volume and turnover for one A-share or HK stock, forward-adjusted.",
    params: ["symbol", "days"],
  },
  {
    id: "hsgt_daily",
    category: "Margin and HSGT",
    title: "Stock Connect daily",
    description:
      "Northbound and southbound turnover per day; net is null where not published.",
    params: ["days"],
  },
  {
    id: "margin_daily",
    category: "Margin and HSGT",
    title: "Market margin balances",
    description: "Financing and securities lending balances per day, CNY.",
    params: ["days"],
  },
  {
    id: "stock_fund_flow",
    category: "Fund flow",
    title: "Single-stock order flow",
    description: "Daily main, large and small order net inflow for one A-share, CNY.",
    params: ["symbol", "days"],
  },
  {
    id: "industry_boards",
    category: "Boards",
    title: "Industry boards",
    description: "Industry board ranking by change, with the leading stock.",
    params: ["limit"],
  },
  {
    id: "concept_boards",
    category: "Boards",
    title: "Concept boards",
    description: "Concept board ranking by change, with the leading stock.",
    params: ["limit"],
  },
  {
    id: "board_members",
    category: "Boards",
    title: "Board constituents",
    description: "Stocks in one board (BK code), by change.",
    params: ["board", "limit"],
  },
  {
    id: "top_holders",
    category: "Holders",
    title: "Top free-float holders",
    description: "Largest free-float holders in the latest disclosed report.",
    params: ["symbol", "limit"],
  },
  {
    id: "financial_summary",
    category: "Financials",
    title: "Financial summary",
    description: "Revenue, profit, EPS, ROE and growth by reporting period.",
    params: ["symbol", "limit"],
  },
  {
    id: "hot_rank",
    category: "Hot news",
    title: "Popularity ranking",
    description: "Stock popularity ranking from the public feed, with names from a batched quote lookup (a dash where the lookup fails).",
    params: ["limit"],
  },
];

export type AsiaStatus =
  "ok" | "empty" | "input_error" | "provider_unavailable" | "loading" | "error";

export interface AsiaRow {
  [key: string]: unknown;
}

/** The handler's `data` object (see backend asia.py `_envelope`). */
export interface AsiaPayload {
  status?: string;
  view?: string;
  as_of?: string | null;
  source?: string | null;
  rows?: AsiaRow[] | null;
  summary?: Record<string, unknown> | null;
  warnings?: string[] | null;
  next_actions?: string[] | null;
  blocks?: Record<
    string,
    { status?: string; rows?: AsiaRow[]; message?: string | null }
  > | null;
  endpoint?: string;
  endpoint_title?: string;
  endpoint_params?: Record<string, unknown> | null;
  catalog_only?: boolean;
  net_published?: boolean;
  symbol?: string;
  board?: string;
  board_kind?: string;
  basket?: string;
  basket_options?: Record<string, string> | null;
}

/** A finite number, or null. Strings, dashes, NaN and infinities are gaps. */
export function numberOrNull(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const text = value.trim();
    if (text === "" || text === "-" || text === "--") return null;
    const parsed = Number(text);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function textOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text === "" ? null : text;
}

export const DASH = "—";

/** Compact money or volume (CNY, HKD, shares), or a dash for a gap. */
export function fmtCompact(value: unknown, decimals = 2): string {
  const n = numberOrNull(value);
  return n === null ? DASH : formatCompact(n, decimals);
}

/** Plain number with fixed decimals, or a dash. */
export function fmtFixed(value: unknown, decimals = 2): string {
  const n = numberOrNull(value);
  if (n === null) return DASH;
  return n.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/** Signed percentage from a value already in percent units (1.23 means +1.23%). */
export function fmtChangePct(value: unknown, decimals = 2): string {
  const n = numberOrNull(value);
  if (n === null) return DASH;
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(decimals)}%`;
}

export type Tone = "positive" | "negative" | "muted";

export function toneOf(value: unknown): Tone {
  const n = numberOrNull(value);
  if (n === null || n === 0) return "muted";
  return n > 0 ? "positive" : "negative";
}

/** Rows whose any listed key contains the query (case-insensitive). Empty query keeps all. */
export function filterRows<T extends AsiaRow>(
  rows: readonly T[],
  query: string,
  keys: readonly string[],
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...rows];
  return rows.filter((row) =>
    keys.some((key) => {
      const value = row[key];
      return (
        value !== null &&
        value !== undefined &&
        String(value).toLowerCase().includes(needle)
      );
    }),
  );
}

/** Median of the finite values, or null when there are none. */
export function medianOf(values: readonly (number | null | undefined)[]): number | null {
  const finite = values
    .map((v) => numberOrNull(v))
    .filter((v): v is number => v !== null)
    .sort((a, b) => a - b);
  if (finite.length === 0) return null;
  const mid = Math.floor(finite.length / 2);
  return finite.length % 2 === 1 ? finite[mid] : (finite[mid - 1] + finite[mid]) / 2;
}

export interface BasketStats {
  listed: number;
  priced: number;
  missing: number;
  advancers: number;
  decliners: number;
  unchanged: number;
  medianChangePct: number | null;
}

/**
 * Basket breadth recomputed from the rows the pane shows, so the ribbon can
 * never disagree with the table. Only names with a quote are counted.
 */
export function basketStats(rows: readonly AsiaRow[]): BasketStats {
  const priced = rows.filter((r) => numberOrNull(r.last) !== null);
  const changes = priced
    .map((r) => numberOrNull(r.change_pct))
    .filter((v): v is number => v !== null);
  return {
    listed: rows.length,
    priced: priced.length,
    missing: rows.length - priced.length,
    advancers: changes.filter((c) => c > 0).length,
    decliners: changes.filter((c) => c < 0).length,
    unchanged: changes.filter((c) => c === 0).length,
    medianChangePct: medianOf(changes),
  };
}

/** Date text (YYYY-MM-DD) → UTC epoch milliseconds, or null when it does not parse. */
export function dateToMs(value: unknown): number | null {
  const text = textOrNull(value);
  if (text === null) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (!match) return null;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isFinite(ms) ? ms : null;
}

/** Rows oldest first, which is how the charts read time. */
export function oldestFirst(rows: readonly AsiaRow[]): AsiaRow[] {
  return [...rows].sort((a, b) => {
    const da = dateToMs(a.date) ?? 0;
    const db = dateToMs(b.date) ?? 0;
    return da - db;
  });
}

export function dateCategories(rows: readonly AsiaRow[]): string[] {
  return oldestFirst(rows).map((r) => textOrNull(r.date) ?? DASH);
}

export function seriesValues(rows: readonly AsiaRow[], key: string): (number | null)[] {
  return oldestFirst(rows).map((r) => numberOrNull(r[key]));
}

/** Margin financing balance as a time series (gaps stay gaps). */
export function marginPoints(
  rows: readonly AsiaRow[],
  key = "financing_balance",
): TsPoint[] {
  const points: TsPoint[] = [];
  for (const row of oldestFirst(rows)) {
    const t = dateToMs(row.date);
    if (t === null) continue;
    points.push({ t, v: numberOrNull(row[key]) });
  }
  return points;
}

/**
 * Board ranking as treemap tiles. A tile is sized by the provider's member count of the
 * board (`constituents`) and coloured by its change ratio. A board without a count is not
 * drawn: its size is unknown, so it is never estimated from moving stocks or zero.
 */
export function boardTiles(rows: readonly AsiaRow[]): TreemapNode[] {
  const tiles: TreemapNode[] = [];
  for (const row of rows) {
    const code = textOrNull(row.board_code);
    const size = numberOrNull(row.constituents);
    if (code === null || size === null || size <= 0) continue;
    const change = numberOrNull(row.change_pct);
    tiles.push({
      id: code,
      label: textOrNull(row.name) ?? code,
      value: size,
      change: change === null ? null : change / 100,
      sublabel: change === null ? undefined : fmtChangePct(change),
    });
  }
  return tiles;
}

/** Boards in the ranking whose member count is not known yet (they are not drawn as tiles). */
export function boardsWithoutCount(rows: readonly AsiaRow[]): number {
  return rows.filter((row) => textOrNull(row.board_code) !== null && numberOrNull(row.constituents) === null).length;
}

/** Column keys for a generic explorer table: the union of row keys, capped. */
export function explorerColumns(rows: readonly AsiaRow[], cap = 12): string[] {
  const keys: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!keys.includes(key)) keys.push(key);
      if (keys.length >= cap) return keys;
    }
  }
  return keys;
}

/** Cell text for a generic table: numbers compact, nulls as a dash, objects as JSON. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return DASH;
  if (typeof value === "number")
    return Number.isFinite(value) ? formatCompact(value, 2) : DASH;
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "string") return value.trim() === "" ? DASH : value;
  return JSON.stringify(value);
}

/** The state line shown in the pane for a non-data answer. */
export function describeState(
  payload: AsiaPayload | undefined,
  error: unknown,
): { title: string; body: string } | null {
  if (error)
    return {
      title: "Asia markets unavailable",
      body: error instanceof Error ? error.message : String(error),
    };
  if (!payload) return null;
  const message = payload.warnings?.[0] ?? "";
  switch (payload.status) {
    case "provider_unavailable":
      return {
        title: "Upstream unavailable",
        body:
          message || "The public endpoint did not answer. Nothing is shown in its place.",
      };
    case "input_error":
      return {
        title: "Check the input",
        body: message || "This input cannot be used for the view.",
      };
    case "empty":
      return {
        title: "No rows",
        body: message || "The provider returned no rows for this request.",
      };
    default:
      return null;
  }
}

/** Catalogue entries in one explorer category, in catalogue order. */
export function endpointsIn(category: string): ReadonlyArray<(typeof ENDPOINT_CATALOG)[number]> {
  return ENDPOINT_CATALOG.filter((entry) => entry.category === category);
}

/** Human "as of" text in UTC from an ISO timestamp, or a dash. */
export function asOfLabel(iso: unknown): string {
  const text = textOrNull(iso);
  if (text === null) return DASH;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return DASH;
  return `${date.toISOString().slice(11, 19)} UTC`;
}

/**
 * True when every present value in the column is a number (a gap does not
 * count against it) and at least one row carries a number. Such columns sort
 * as numbers and align right; everything else sorts as text.
 */
export function isNumericColumn(rows: readonly AsiaRow[], key: string): boolean {
  let numeric = 0;
  for (const row of rows) {
    const value = row[key];
    if (value === null || value === undefined || value === "") continue;
    if (typeof value === "number") {
      // A non-finite number is a gap, like numberOrNull treats it: it neither counts nor disqualifies.
      if (Number.isFinite(value)) numeric += 1;
      continue;
    }
    return false;
  }
  return numeric > 0;
}

/** Record count line for an explorer result, e.g. "1 record" or "12 records". */
export function recordCountLabel(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "record" : "records"}`;
}

export type AsiaSortDir = "ascending" | "descending" | "none";
export interface AsiaSort {
  key: string | null;
  dir: AsiaSortDir;
}

/**
 * Header click on an explorer column: a new column sorts ascending, then the
 * same column flips to descending, then clears. Mirrors the grid's own cycle.
 */
export function nextAsiaSort(current: AsiaSort, key: string): AsiaSort {
  if (current.key !== key) return { key, dir: "ascending" };
  if (current.dir === "ascending") return { key, dir: "descending" };
  if (current.dir === "descending") return { key: null, dir: "none" };
  return { key, dir: "ascending" };
}

/**
 * Rows ordered by one column. Numbers compare as numbers and text as text;
 * a gap sorts last in either direction so a missing value never reads as the top.
 */
export function sortAsiaRows(
  rows: readonly AsiaRow[],
  key: string | null,
  dir: AsiaSortDir,
): AsiaRow[] {
  if (key === null || dir === "none") return [...rows];
  const sign = dir === "ascending" ? 1 : -1;
  const numeric = isNumericColumn(rows, key);
  return [...rows].sort((a, b) => {
    const va = a[key];
    const vb = b[key];
    const gapA = numeric ? numberOrNull(va) === null : textOrNull(va) === null;
    const gapB = numeric ? numberOrNull(vb) === null : textOrNull(vb) === null;
    if (gapA || gapB) return gapA === gapB ? 0 : gapA ? 1 : -1;
    if (numeric) return ((numberOrNull(va) as number) - (numberOrNull(vb) as number)) * sign;
    return String(textOrNull(va)).localeCompare(String(textOrNull(vb))) * sign;
  });
}
