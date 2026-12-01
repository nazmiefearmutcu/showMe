/** Pure market-map data, geometry and color rules. Areas never depend on returns. */
export type MapView = "world" | "equities" | "crypto" | "sectors" | "indices" | "baskets" | "cn_boards";
export type MapWeight = "market_cap" | "volume" | "equal" | "constituents";
export type MapGrouping = "sector" | "country" | "none";

export interface MarketMapRow {
  id: string;
  symbol: string;
  name: string;
  country: string;
  sector: string;
  etf?: string;
  last: number | null;
  change_pct: number | null;
  change_pct_period: string;
  quote_type: string;
  market_cap: number | null;
  market_cap_currency: string | null;
  currency: string | null;
  volume: number | null;
  dollar_volume: number | null;
  as_of: string | null;
  source: string;
  drilldown?: string;
  quote_source?: string;
  live_pair?: string;
  quote_state?: "live" | "stale";
  quote_basis?: string;
  snapshot_as_of?: string | null;
  basket_constituents?: { id: string; market_cap: number }[];
  /** Board tiles only: the provider's member count of the board; null when not returned. */
  constituents?: number | null;
}
export interface MapMarket { code: string; name: string; etf?: string; index?: string; has_equities?: boolean }
export interface MapPayload {
  status?: string;
  view?: MapView;
  market?: string;
  period?: string;
  change_pct_period?: string;
  rows?: unknown[];
  markets?: MapMarket[];
  indices?: { code: string; market: string; name: string; symbol: string }[];
  coverage?: { listed?: number; expected?: number; quoted?: number; capitalized?: number; complete?: boolean };
  size_metric?: string;
  reason?: string;
  warnings?: string[];
}

export function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
const positive = (value: unknown) => { const n = finite(value); return n != null && n > 0 ? n : null; };
const str = (value: unknown, fallback = "") => typeof value === "string" && value ? value : fallback;

export function normalizeMapRows(input: unknown): MarketMapRow[] {
  if (!Array.isArray(input)) return [];
  return input.flatMap((item, index) => {
    if (item == null || typeof item !== "object") return [];
    const r = item as Record<string, unknown>;
    const symbol = str(r.symbol, str(r.etf));
    const country = str(r.country);
    const sector = str(r.sector, "Other");
    return [{
      id: str(r.id, `${country}:${symbol || sector}:${index}`), symbol,
      name: str(r.name, country ? marketName(country) : sector !== "Other" ? sector : symbol),
      country, sector, etf: str(r.etf) || undefined,
      last: positive(r.last), change_pct: finite(r.change_pct),
      change_pct_period: str(r.change_pct_period, str(r.period, "1D")),
      quote_type: str(r.quote_type, "unavailable"),
      market_cap: positive(r.market_cap), market_cap_currency: str(r.market_cap_currency) || null,
      currency: str(r.currency) || null, volume: positive(r.volume), dollar_volume: positive(r.dollar_volume),
      as_of: str(r.as_of) || null, source: str(r.source, str(r.quote_type, "—")),
      drilldown: str(r.drilldown) || undefined,
      basket_constituents: Array.isArray(r.basket_constituents) ? r.basket_constituents.filter((member): member is { id: string; market_cap: number } =>
        member != null && typeof member === "object" && typeof member.id === "string" && positive(member.market_cap) != null) : undefined,
    }];
  });
}

const MARKET_NAMES: Record<string, string> = {
  US: "United States", CA: "Canada", MX: "Mexico", BR: "Brazil", AR: "Argentina", CL: "Chile", CO: "Colombia", PE: "Peru",
  GB: "United Kingdom", DE: "Germany", FR: "France", IT: "Italy", ES: "Spain", NL: "Netherlands", BE: "Belgium", AT: "Austria",
  CH: "Switzerland", SE: "Sweden", NO: "Norway", DK: "Denmark", FI: "Finland", IE: "Ireland", PL: "Poland", GR: "Greece",
  TR: "Türkiye", ZA: "South Africa", SA: "Saudi Arabia", QA: "Qatar", AE: "United Arab Emirates", IL: "Israel", IN: "India",
  CN: "China", HK: "Hong Kong", KR: "South Korea", TW: "Taiwan", JP: "Japan", ID: "Indonesia", TH: "Thailand", PH: "Philippines",
  SG: "Singapore", MY: "Malaysia", AU: "Australia", NZ: "New Zealand", CRYPTO: "Crypto", EU: "Europe",
};
export const marketName = (code: string) => MARKET_NAMES[code] ?? code;

export function rowWeight(row: MarketMapRow, metric: MapWeight): number {
  if (metric === "equal") return 1;
  if (metric === "constituents") return row.constituents ?? 0;
  return metric === "market_cap" ? row.market_cap ?? 0 : row.dollar_volume ?? 0;
}

/**
 * China board ranking (ASIA view boards, with member totals) as map tiles. A tile
 * is one board: its name is the sector, its size is the board's member count
 * (`constituents`, the provider's total for the board), and its colour is the
 * board's percentage change. A board whose member count or change is missing
 * stays a gap: the count is never estimated and the tile is not sized.
 */
export function boardRowsToMap(
  rows: readonly Record<string, unknown>[] | null | undefined,
  source: string | null | undefined,
  asOf: string | null | undefined,
): MarketMapRow[] {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((item, index) => {
    if (item == null || typeof item !== "object") return [];
    const r = item as Record<string, unknown>;
    const name = str(r.name, str(r.board_code, `Board ${index + 1}`));
    const code = str(r.board_code, `${name}:${index}`);
    const members = finite(r.constituents);
    return [{
      id: code, symbol: "", name, country: "CN", sector: name,
      last: null, change_pct: finite(r.change_pct), change_pct_period: "1D",
      quote_type: "board", market_cap: null, market_cap_currency: null,
      currency: null, volume: null, dollar_volume: null,
      as_of: str(asOf) || null, source: str(source, "board snapshot"),
      constituents: members != null && members > 0 ? members : null,
    }];
  });
}

/** A weighted canvas may only compare values expressed in a single known currency. */
export function availableWeights(rows: MarketMapRow[]): MapWeight[] {
  const caps = rows.filter(r => r.market_cap != null);
  const currencies = new Set(caps.map(r => r.market_cap_currency).filter(Boolean));
  const capOK = caps.length > 0 && currencies.size === 1 && caps.every(r => r.market_cap_currency);
  const volumes = rows.filter(r => r.dollar_volume != null);
  const volumeCurrencies = new Set(volumes.map(r => r.currency).filter(Boolean));
  const volumeOK = volumes.length > 0 && volumeCurrencies.size === 1 && volumes.every(r => r.currency);
  return [...(capOK ? ["market_cap" as const] : []), ...(volumeOK ? ["volume" as const] : []), "equal"];
}

export interface Rect { x: number; y: number; width: number; height: number }
export interface Weighted<T> { value: T; weight: number }
export interface Positioned<T> extends Rect { value: T }

/** Squarify positive weights into a rectangle; stable identity breaks equal-weight ties. */
export function squarify<T>(items: Weighted<T>[], bounds: Rect): Positioned<T>[] {
  if (!(bounds.width > 0 && bounds.height > 0)) return [];
  const filtered = items.filter(i => Number.isFinite(i.weight) && i.weight > 0);
  const largest = Math.max(...filtered.map(i => i.weight), 0);
  if (!largest) return [];
  // Normalize first to avoid overflow for large cap sums.
  const total = filtered.reduce((s, i) => s + i.weight / largest, 0);
  const work = filtered.map((i, order) => ({ ...i, order, area: (i.weight / largest / total) * bounds.width * bounds.height }))
    .sort((a, b) => b.area - a.area || a.order - b.order);
  let rest = { ...bounds };
  const result: Positioned<T>[] = [];
  const worst = (row: typeof work, side: number) => {
    if (!row.length || side <= 0) return Infinity;
    const sum = row.reduce((s, i) => s + i.area, 0);
    return Math.max(side * side * row[0].area / (sum * sum), sum * sum / (side * side * row[row.length - 1].area));
  };
  const place = (row: typeof work) => {
    const sum = row.reduce((s, i) => s + i.area, 0);
    const vertical = rest.width >= rest.height;
    const thickness = sum / (vertical ? rest.height : rest.width);
    let cursor = vertical ? rest.y : rest.x;
    row.forEach((i, idx) => {
      const edge = vertical ? rest.y + rest.height : rest.x + rest.width;
      const span = idx === row.length - 1 ? edge - cursor : i.area / thickness;
      result.push({ value: i.value, x: vertical ? rest.x : cursor, y: vertical ? cursor : rest.y,
        width: Math.max(0, vertical ? thickness : span), height: Math.max(0, vertical ? span : thickness) });
      cursor += span;
    });
    rest = vertical ? { ...rest, x: rest.x + thickness, width: Math.max(0, rest.width - thickness) }
      : { ...rest, y: rest.y + thickness, height: Math.max(0, rest.height - thickness) };
  };
  let row: typeof work = [];
  for (const next of work) {
    const side = Math.min(rest.width, rest.height);
    if (row.length && worst([...row, next], side) > worst(row, side)) { place(row); row = []; }
    row.push(next);
  }
  if (row.length) place(row);
  return result;
}

export interface MapLayout { tiles: Positioned<MarketMapRow>[]; groups: Positioned<string>[] }
export const groupHeaderHeight = (rect: Rect): number => rect.width >= 70 && rect.height >= 46 ? 23 : 0;
export function layoutMap(rows: MarketMapRow[], metric: MapWeight, grouping: MapGrouping, width: number, height: number): MapLayout {
  const bounds = { x: 0, y: 0, width, height };
  const weighted = rows.map(value => ({ value, weight: rowWeight(value, metric) })).filter(r => r.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.value.id.localeCompare(b.value.id));
  if (grouping === "none") return { tiles: squarify(weighted, bounds), groups: [] };
  const buckets = new Map<string, typeof weighted>();
  for (const item of weighted) {
    const key = grouping === "country" ? marketName(item.value.country) || "Other" : item.value.sector;
    buckets.set(key, [...(buckets.get(key) ?? []), item]);
  }
  const outer = squarify([...buckets.entries()].map(([value, items]) => ({ value, weight: items.reduce((s, i) => s + i.weight, 0) })), bounds);
  const tiles: Positioned<MarketMapRow>[] = [];
  outer.forEach(group => {
    const header = groupHeaderHeight(group);
    tiles.push(...squarify(buckets.get(group.value) ?? [], { x: group.x + 1, y: group.y + header + 1,
      width: Math.max(0, group.width - 2), height: Math.max(0, group.height - header - 2) }));
  });
  return { tiles, groups: outer };
}

/** Fixed bins, shared by legend and tiles. Never normalize to the current maximum. */
export function heatLevel(change: number | null, range = 3): number {
  if (change == null || !Number.isFinite(change)) return 0;
  const ratio = Math.abs(change) / range;
  if (ratio < 0.0016667) return 0; // a displayed 0.00% is neutral
  const level = ratio < 1 / 6 ? 1 : ratio < 1 / 3 ? 2 : ratio < 2 / 3 ? 3 : ratio < 1 ? 4 : 5;
  return Math.sign(change) * level;
}
export function heatStyle(change: number | null, range = 3): { background: string; color: string } {
  const level = heatLevel(change, range);
  const mix = [0, 12, 21, 30, 39, 47][Math.abs(level)];
  return { background: level === 0 ? "var(--surface-3-hex)" : `color-mix(in srgb, var(--${level > 0 ? "positive" : "negative"}) ${mix}%, var(--surface))`, color: "var(--text-display)" };
}
/** Median percentage change of the rows that report one; null when none does (a missing change is never zero). */
export function medianChange(rows: readonly MarketMapRow[]): number | null {
  const values = rows
    .map(r => finite(r.change_pct))
    .filter((v): v is number => v != null)
    .sort((a, b) => a - b);
  if (values.length === 0) return null;
  const mid = values.length >> 1;
  return values.length % 2 === 1 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

export function pct(value: number | null, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return `${rounded > 0 ? "+" : rounded < 0 ? "−" : ""}${Math.abs(rounded).toFixed(digits)}%`;
}
export function compact(value: number | null, currency?: string | null): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const n = Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 2 }).format(value);
  return currency ? `${currency} ${n}` : n;
}

/**
 * Adapt an ASIA `baskets` answer (every regional basket quoted) into the map payload.
 * Each basket is a sector; a name without a quote keeps a null last and change, so the
 * tile reads as a gap rather than as zero. Equal tiles only: basket rows carry no market cap.
 */
export function basketsToMapPayload(input: unknown): MapPayload {
  const envelope = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const rawRows = Array.isArray(envelope.rows) ? envelope.rows : [];
  const rows = rawRows.flatMap((item, index) => {
    if (item == null || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    const symbol = str(row.symbol);
    if (!symbol) return [];
    const basket = str(row.basket, "basket");
    const last = positive(row.last);
    return [{
      id: `${basket}:${symbol}:${index}`,
      symbol,
      name: str(row.name, symbol),
      country: str(row.country),
      sector: str(row.basket_label, basket),
      last,
      change_pct: last != null ? finite(row.change_pct) : null,
      change_pct_period: "1D",
      quote_type: last != null ? "equity" : "unavailable",
      market_cap: null,
      market_cap_currency: null,
      currency: str(row.currency) || null,
      volume: positive(row.volume),
      dollar_volume: null,
      as_of: str(row.fetched_at) || null,
      source: str(row.source, "unavailable"),
      quote_source: str(row.source) || undefined,
    }];
  });
  const priced = rows.filter(r => r.last != null).length;
  const summary = envelope.summary && typeof envelope.summary === "object" ? envelope.summary as Record<string, unknown> : {};
  const listed = typeof summary.listed === "number" ? summary.listed : rows.length;
  const warnings = Array.isArray(envelope.warnings) ? envelope.warnings.filter((w): w is string => typeof w === "string") : [];
  return {
    status: typeof envelope.status === "string" ? envelope.status : undefined,
    view: "baskets",
    period: "1D",
    change_pct_period: "1D",
    rows,
    markets: [],
    coverage: { listed: priced, expected: listed, quoted: priced, complete: listed > 0 && priced === listed },
    size_metric: "equal",
    reason: rows.length === 0 ? "No basket names are listed." : priced === 0 ? "No basket quote is available right now." : undefined,
    warnings,
  };
}
