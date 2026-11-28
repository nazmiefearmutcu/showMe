/**
 * showMe viz kit — treemap layout, label rules and colour values (pure, no DOM).
 *
 * `squarify` implements the squarified treemap of Bruls, Huizing and van Wijk
 * (2000): tiles are laid out in rows along the shorter side of the free
 * rectangle, greedily keeping each tile's aspect ratio as close to square as
 * possible. `groupedTreemap` lays groups out first (sized by their total) and
 * then fills each group's box below a header strip, so a sector or account
 * reads as one block. Nodes that cannot be sized (null, NaN, ±Infinity, zero
 * or negative value) are dropped and counted, never drawn as zero.
 */
import { formatCompact, formatPct, isFiniteNumber } from "./format";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TreemapNode {
  id: string;
  label: string;
  /** Size of the tile; must be finite and > 0 to be drawn. */
  value: number;
  /** Colour value, e.g. day change as a ratio (0.0123 = +1.23%). Null = no colour. */
  change?: number | null;
  group?: string;
  sublabel?: string;
}

export interface ColorFormat {
  /** Appended to the printed number. Default "%". */
  suffix?: string;
  /** Multiplied before printing. Default 100 (ratio → percent). */
  multiplier?: number;
  /** Decimal places. Default 2. */
  decimals?: number;
}

/** A node that passed the sizing rule, with its fields normalised. */
export interface TreemapItem {
  id: string;
  label: string;
  sublabel: string | null;
  value: number;
  change: number | null;
  group: string | null;
}

export interface TreemapTile {
  id: string;
  label: string;
  sublabel: string | null;
  value: number;
  change: number | null;
  group: string | null;
  /** Share of the drawn total, 0..1. */
  share: number;
  rect: Rect;
}

export interface TreemapGroupBox {
  key: string;
  name: string | null;
  total: number;
  share: number;
  rect: Rect;
  /** Header strip above the group's tiles; null when the group has no header. */
  header: Rect | null;
}

export interface TreemapLayout {
  tiles: TreemapTile[];
  groups: TreemapGroupBox[];
  /** Nodes left out because their value was not a finite positive number. */
  dropped: number;
  /** Sum of the values that were drawn. */
  total: number;
}

export interface SquarifiedRect {
  id: string;
  rect: Rect;
}

export const DEFAULT_HEADER_HEIGHT = 20;
export const DEFAULT_COLOR_DOMAIN = 0.03;

/** True for a value a tile can be sized by. */
export function isSizeable(v: unknown): v is number {
  return isFiniteNumber(v) && v > 0;
}

/** Numeric colour value, or null when it is missing or not finite. */
export function usableChange(v: unknown): number | null {
  return isFiniteNumber(v) ? v : null;
}

/** Keeps the nodes that can be sized and counts the rest. */
export function cleanNodes(nodes: readonly TreemapNode[]): { items: TreemapItem[]; dropped: number } {
  const items: TreemapItem[] = [];
  let dropped = 0;
  for (const n of nodes) {
    if (!isSizeable(n.value)) {
      dropped += 1;
      continue;
    }
    items.push({
      id: n.id,
      label: n.label,
      sublabel: n.sublabel ?? null,
      value: n.value,
      change: usableChange(n.change),
      group: n.group ?? null,
    });
  }
  return { items, dropped };
}

/** Worst aspect ratio of a row of areas laid along a side of length `side`. */
function worstRatio(areas: readonly number[], side: number): number {
  let sum = 0;
  let max = 0;
  let min = Number.POSITIVE_INFINITY;
  for (const a of areas) {
    sum += a;
    if (a > max) max = a;
    if (a < min) min = a;
  }
  if (sum <= 0 || side <= 0 || !Number.isFinite(min)) return Number.POSITIVE_INFINITY;
  const s2 = sum * sum;
  const w2 = side * side;
  return Math.max((w2 * max) / s2, s2 / (w2 * Math.max(min, 1e-12)));
}

/** Places one finished row along the shorter side of `free`; returns what is left. */
function layoutRow(row: readonly { id: string; area: number }[], free: Rect, out: SquarifiedRect[]): Rect {
  const sum = row.reduce((acc, r) => acc + r.area, 0);
  if (free.w >= free.h) {
    // Column along the left edge: the row is as tall as the free rectangle.
    const colW = Math.min(free.w, free.h > 0 ? sum / free.h : free.w);
    let y = free.y;
    for (const r of row) {
      const h = colW > 0 ? r.area / colW : 0;
      out.push({ id: r.id, rect: { x: free.x, y, w: colW, h } });
      y += h;
    }
    return { x: free.x + colW, y: free.y, w: Math.max(0, free.w - colW), h: free.h };
  }
  // Strip along the top edge: the row is as wide as the free rectangle.
  const rowH = Math.min(free.h, free.w > 0 ? sum / free.w : free.h);
  let x = free.x;
  for (const r of row) {
    const w = rowH > 0 ? r.area / rowH : 0;
    out.push({ id: r.id, rect: { x, y: free.y, w, h: rowH } });
    x += w;
  }
  return { x: free.x, y: free.y + rowH, w: free.w, h: Math.max(0, free.h - rowH) };
}

/**
 * Squarified treemap (Bruls, Huizing, van Wijk). Items with a non-positive or
 * non-finite value are skipped. Returns one rect per drawable item, in the
 * order the algorithm placed them (largest first).
 */
export function squarify(items: readonly { id: string; value: number }[], rect: Rect): SquarifiedRect[] {
  const out: SquarifiedRect[] = [];
  if (!(rect.w > 0) || !(rect.h > 0)) return out;
  const valid = items.filter((it) => isSizeable(it.value));
  const total = valid.reduce((acc, it) => acc + it.value, 0);
  if (!(total > 0)) return out;
  const scale = (rect.w * rect.h) / total;
  const sorted = valid
    .map((it) => ({ id: it.id, area: it.value * scale }))
    .sort((a, b) => b.area - a.area);

  let free: Rect = { ...rect };
  let row: { id: string; area: number }[] = [];
  let i = 0;
  while (i < sorted.length) {
    const next = sorted[i];
    if (!next) break;
    const side = Math.min(free.w, free.h);
    const candidate = [...row, next];
    const worstNow = worstRatio(
      row.map((r) => r.area),
      side,
    );
    const worstWith = worstRatio(
      candidate.map((r) => r.area),
      side,
    );
    if (row.length === 0 || worstNow >= worstWith) {
      row = candidate;
      i += 1;
    } else {
      free = layoutRow(row, free, out);
      row = [];
    }
  }
  if (row.length > 0) layoutRow(row, free, out);
  return out;
}

/**
 * Ungrouped layout: one squarified field over the whole rectangle. Items are
 * matched back by position, not by id, so duplicate ids still each get a tile.
 */
export function flatTreemap(items: readonly TreemapItem[], rect: Rect): TreemapLayout {
  const total = items.reduce((acc, it) => acc + it.value, 0);
  const tiles: TreemapTile[] = [];
  for (const placed of squarifyByIndex(items, rect)) {
    const it = items[placed.index];
    if (!it) continue;
    tiles.push(toTile(it, placed.rect, total));
  }
  return { tiles, groups: [], dropped: 0, total };
}

/** Squarify keyed by array position, so duplicate ids cannot collide. */
function squarifyByIndex(
  items: readonly { value: number }[],
  rect: Rect,
): { index: number; rect: Rect }[] {
  return squarify(
    items.map((it, index) => ({ id: String(index), value: it.value })),
    rect,
  ).map((p) => ({ index: Number(p.id), rect: p.rect }));
}

function toTile(it: TreemapItem, rect: Rect, total: number): TreemapTile {
  return {
    id: it.id,
    label: it.label,
    sublabel: it.sublabel,
    value: it.value,
    change: it.change,
    group: it.group,
    share: total > 0 ? it.value / total : 0,
    rect,
  };
}

/**
 * Groups first, then the tiles inside each group. Groups are sized by their
 * summed value and placed largest first; ungrouped nodes form their own box
 * without a header. A named group gets a `headerHeight` strip on top of its box.
 */
export function groupedTreemap(
  nodes: readonly TreemapNode[],
  rect: Rect,
  headerHeight: number = DEFAULT_HEADER_HEIGHT,
): TreemapLayout {
  const { items, dropped } = cleanNodes(nodes);
  const total = items.reduce((acc, it) => acc + it.value, 0);
  // Keyed by the group name itself (null = ungrouped), so a group named "" and
  // the ungrouped bucket never merge.
  const groupMap = new Map<string | null, { name: string | null; items: TreemapItem[]; total: number }>();
  for (const it of items) {
    let g = groupMap.get(it.group);
    if (!g) {
      g = { name: it.group, items: [], total: 0 };
      groupMap.set(it.group, g);
    }
    g.items.push(it);
    g.total += it.value;
  }
  const groups = [...groupMap.values()]
    .sort((a, b) => {
      if ((a.name == null) !== (b.name == null)) return a.name == null ? 1 : -1;
      return b.total - a.total;
    })
    .map((g, index) => ({ key: String(index), ...g }));

  const boxes = squarifyByIndex(
    groups.map((g) => ({ value: g.total })),
    rect,
  );
  const tiles: TreemapTile[] = [];
  const groupBoxes: TreemapGroupBox[] = [];
  for (const box of boxes) {
    const g = groups[box.index];
    if (!g) continue;
    const hasHeader = g.name != null && box.rect.h > headerHeight;
    const header: Rect | null = hasHeader ? { x: box.rect.x, y: box.rect.y, w: box.rect.w, h: headerHeight } : null;
    const inner: Rect = hasHeader
      ? { x: box.rect.x, y: box.rect.y + headerHeight, w: box.rect.w, h: box.rect.h - headerHeight }
      : box.rect;
    groupBoxes.push({
      key: g.key,
      name: g.name,
      total: g.total,
      share: total > 0 ? g.total / total : 0,
      rect: box.rect,
      header,
    });
    for (const placed of squarifyByIndex(g.items, inner)) {
      const it = g.items[placed.index];
      if (it) tiles.push(toTile(it, placed.rect, total));
    }
  }
  return { tiles, groups: groupBoxes, dropped, total };
}

/** Dispatches to the grouped or flat layout. */
export function layoutTreemap(
  nodes: readonly TreemapNode[],
  rect: Rect,
  opts: { groupHeaders?: boolean; headerHeight?: number } = {},
): TreemapLayout {
  if (opts.groupHeaders) return groupedTreemap(nodes, rect, opts.headerHeight ?? DEFAULT_HEADER_HEIGHT);
  const { items, dropped } = cleanNodes(nodes);
  return { ...flatTreemap(items, rect), dropped };
}

/** Top-most leaf tile under a point, or -1. Later tiles paint over earlier ones. */
export function hitTile(tiles: readonly TreemapTile[], x: number, y: number): number {
  for (let i = tiles.length - 1; i >= 0; i--) {
    const r = tiles[i]?.rect;
    if (r && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) return i;
  }
  return -1;
}

/** Shortens text to at most `maxChars`, ending in an ellipsis when cut. */
export function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  return `${text.slice(0, maxChars - 1)}…`;
}

export interface TileLabelPlan {
  label: string | null;
  detail: string | null;
}

/** Approximate advance of one 11px monospace glyph, in px. */
export const LABEL_CHAR_PX = 6.4;
const LABEL_PAD = 5;

/**
 * Decides what a tile can show. Below the minimum size nothing is drawn;
 * the label is truncated to the tile width; the detail (change or value)
 * is shown on a second line only when there is room for two lines.
 */
export function planTileLabel(rect: Rect, label: string, detail: string | null): TileLabelPlan {
  const MIN_W = 34;
  const MIN_H = 16;
  if (rect.w < MIN_W || rect.h < MIN_H) return { label: null, detail: null };
  const maxChars = Math.floor((rect.w - LABEL_PAD * 2) / LABEL_CHAR_PX);
  if (maxChars < 2) return { label: null, detail: null };
  const twoLines = rect.h >= 38 && rect.w >= 56 && detail != null;
  return {
    label: truncateText(label, maxChars),
    detail: twoLines && detail != null ? truncateText(detail, maxChars) : null,
  };
}

/** Signed colour value text using the caller's format ("+1.23%" by default). */
export function formatChange(change: number | null | undefined, fmt?: ColorFormat): string {
  if (!isFiniteNumber(change)) return "—";
  const mult = fmt?.multiplier ?? 100;
  const suffix = fmt?.suffix ?? "%";
  const decimals = fmt?.decimals ?? 2;
  const rounded = Number((change * mult).toFixed(decimals));
  const sign = rounded > 0 ? "+" : rounded < 0 ? "-" : "";
  return `${sign}${Math.abs(rounded).toFixed(decimals)}${suffix}`;
}

/** Colour-scale domain: a finite positive number, otherwise the default. */
export function usableColorDomain(v: number | undefined): number {
  return isSizeable(v) ? v : DEFAULT_COLOR_DOMAIN;
}

/** Share of the drawn total as text ("12.3%"). */
export function formatShare(share: number): string {
  return formatPct(share, 1, false);
}

/** Value as compact text ("3.2K"), dash when not finite. */
export function formatSize(value: number): string {
  return formatCompact(value);
}
