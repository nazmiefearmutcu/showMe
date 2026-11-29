/**
 * Pure layout math for the home widget grid (12 columns, free-form, vertical
 * compaction). No React, no DOM: every operation returns a new layout.
 */

export const GRID_COLS = 12;
export const LAYOUT_VERSION = 1 as const;
const MAX_ROWS = 10_000;
const MAX_H = 64;

export interface GridItem {
  /** Stable per-placement id (kind + instance suffix). */
  id: string;
  /** Widget kind from the widget registry. */
  kind: string;
  x: number;
  y: number;
  w: number;
  h: number;
  minW: number;
  minH: number;
}

export interface GridLayout {
  version: typeof LAYOUT_VERSION;
  items: GridItem[];
}

export interface WidgetDefaults {
  w: number;
  h: number;
  minW?: number;
  minH?: number;
}

export type ArrowKey = "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown";

export function emptyLayout(): GridLayout {
  return { version: LAYOUT_VERSION, items: [] };
}

function clampInt(value: number, lo: number, hi: number): number {
  const v = Number.isFinite(value) ? Math.round(value) : lo;
  return Math.min(hi, Math.max(lo, v));
}

/** Keeps an item inside the grid and respects its minimum size. */
export function clampItem(item: GridItem): GridItem {
  const minW = clampInt(item.minW, 1, GRID_COLS);
  const minH = clampInt(item.minH, 1, MAX_H);
  const w = clampInt(item.w, minW, GRID_COLS);
  const h = clampInt(item.h, minH, MAX_H);
  const x = clampInt(item.x, 0, GRID_COLS - w);
  const y = clampInt(item.y, 0, MAX_ROWS);
  return { ...item, x, y, w, h, minW, minH };
}

export function overlaps(a: GridItem, b: GridItem): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function byReadingOrder(a: GridItem, b: GridItem): number {
  return a.y - b.y || a.x - b.x || a.id.localeCompare(b.id);
}

/**
 * Vertical compaction: every item (in reading order) floats up to the highest
 * free row at or above its current y, never sideways. Idempotent. Returns the
 * items in the caller's original order.
 */
export function compact(items: GridItem[], fixedId?: string): GridItem[] {
  const sorted = [...items].map(clampItem).sort(byReadingOrder);
  const placed: GridItem[] = [];
  // The fixed item (the one the user just placed) keeps its row; everything else compacts around it.
  const fixed = fixedId === undefined ? undefined : sorted.find((it) => it.id === fixedId);
  if (fixed) placed.push(fixed);
  for (const item of sorted) {
    if (fixed && item.id === fixed.id) continue;
    let y = 0;
    while (y < item.y && placed.some((p) => overlaps({ ...item, y }, p))) {
      y += 1;
    }
    const target = Math.min(y, item.y);
    let next = { ...item, y: target };
    while (placed.some((p) => overlaps(next, p))) {
      next = { ...next, y: next.y + 1 };
    }
    placed.push(next);
  }
  const byId = new Map(placed.map((p) => [p.id, p] as const));
  return items.map((it) => byId.get(it.id) ?? clampItem(it));
}

/**
 * Pushes items that overlap `movedId` downward (cascading). The moved item
 * itself is never displaced.
 */
export function resolveCollisions(items: GridItem[], movedId: string): GridItem[] {
  const result = items.map((it) => ({ ...it }));
  const queue: string[] = [movedId];
  let guard = 0;
  while (queue.length > 0 && guard < MAX_ROWS) {
    guard += 1;
    const id = queue.shift() as string;
    const pivot = result.find((it) => it.id === id);
    if (!pivot) continue;
    for (const other of result) {
      if (other.id === id || other.id === movedId || !overlaps(pivot, other)) continue;
      other.y = pivot.y + pivot.h;
      queue.push(other.id);
    }
  }
  return result;
}

/** Clamps every item, resolves overlaps against the first item, then compacts. */
export function normalize(items: GridItem[]): GridItem[] {
  return compact(items.map(clampItem));
}

/** Moves an item to (x, y), pushing others and compacting. */
export function moveItem(layout: GridLayout, id: string, x: number, y: number): GridLayout {
  if (!layout.items.some((it) => it.id === id)) return layout;
  const items = layout.items.map((it) => (it.id === id ? clampItem({ ...it, x, y }) : it));
  return { ...layout, items: compact(resolveCollisions(items, id), id) };
}

/** Resizes an item (respecting its minimums), pushing others and compacting. */
export function resizeItem(
  layout: GridLayout,
  id: string,
  w: number,
  h: number,
): GridLayout {
  if (!layout.items.some((it) => it.id === id)) return layout;
  const items = layout.items.map((it) => (it.id === id ? clampItem({ ...it, w, h }) : it));
  return { ...layout, items: compact(resolveCollisions(items, id), id) };
}

/** Arrow-key step: one grid cell per press; Shift+arrow resizes instead. */
export function moveByKeys(
  layout: GridLayout,
  id: string,
  key: ArrowKey,
  shift = false,
): GridLayout {
  const target = layout.items.find((it) => it.id === id);
  if (!target) return layout;
  const dx = key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : 0;
  const dy = key === "ArrowDown" ? 1 : key === "ArrowUp" ? -1 : 0;
  if (shift) return resizeItem(layout, id, target.w + dx, target.h + dy);
  return moveItem(layout, id, target.x + dx, Math.max(0, target.y + dy));
}

/** First free slot (rows scanned top-down, columns left-to-right). */
export function findFreeSlot(
  items: GridItem[],
  w: number,
  h: number,
): { x: number; y: number } {
  const ww = clampInt(w, 1, GRID_COLS);
  const hh = clampInt(h, 1, MAX_H);
  const occupied = items.map(clampItem);
  for (let y = 0; y < MAX_ROWS; y += 1) {
    for (let x = 0; x <= GRID_COLS - ww; x += 1) {
      const probe: GridItem = { id: "", kind: "", x, y, w: ww, h: hh, minW: 1, minH: 1 };
      if (!occupied.some((it) => overlaps(probe, it))) return { x, y };
    }
  }
  return { x: 0, y: 0 };
}

export function addWidget(
  layout: GridLayout,
  kind: string,
  id: string,
  defaults: WidgetDefaults,
): GridLayout {
  if (layout.items.some((it) => it.id === id)) return layout;
  const slot = findFreeSlot(layout.items, defaults.w, defaults.h);
  const item = clampItem({
    id,
    kind,
    x: slot.x,
    y: slot.y,
    w: defaults.w,
    h: defaults.h,
    minW: defaults.minW ?? 2,
    minH: defaults.minH ?? 2,
  });
  return { ...layout, items: compact([...layout.items, item]) };
}

export function removeWidget(layout: GridLayout, id: string): GridLayout {
  if (!layout.items.some((it) => it.id === id)) return layout;
  return { ...layout, items: compact(layout.items.filter((it) => it.id !== id)) };
}

/** Number of grid rows the layout occupies. */
export function layoutRows(layout: GridLayout): number {
  return layout.items.reduce((max, it) => Math.max(max, it.y + it.h), 0);
}

/** True when every item is inside the grid, respects its minimum and nothing overlaps. */
export function isValidLayout(layout: GridLayout): boolean {
  const { items } = layout;
  for (let i = 0; i < items.length; i += 1) {
    const a = items[i];
    if (a.x < 0 || a.y < 0 || a.x + a.w > GRID_COLS || a.w < a.minW || a.h < a.minH)
      return false;
    for (let j = i + 1; j < items.length; j += 1) {
      if (overlaps(a, items[j])) return false;
    }
  }
  return true;
}

export interface PixelMetrics {
  containerWidth: number;
  rowHeight: number;
  gap: number;
}

/** Column width in px for a container; never negative. */
export function columnWidth(m: PixelMetrics): number {
  const usable = m.containerWidth - m.gap * (GRID_COLS - 1);
  return Math.max(0, usable / GRID_COLS);
}

/** Pixel rectangle of a grid item. */
export function itemRect(
  item: GridItem,
  m: PixelMetrics,
): { left: number; top: number; width: number; height: number } {
  const cw = columnWidth(m);
  return {
    left: item.x * (cw + m.gap),
    top: item.y * (m.rowHeight + m.gap),
    width: item.w * cw + (item.w - 1) * m.gap,
    height: item.h * m.rowHeight + (item.h - 1) * m.gap,
  };
}

/** Converts a pointer delta (px) into whole grid cells. */
export function pixelDeltaToCells(
  dxPx: number,
  dyPx: number,
  m: PixelMetrics,
): { dx: number; dy: number } {
  const colStep = columnWidth(m) + m.gap;
  const rowStep = m.rowHeight + m.gap;
  return {
    dx: columnWidth(m) > 0 && colStep > 0 ? Math.round(dxPx / colStep) : 0,
    dy: rowStep > 0 ? Math.round(dyPx / rowStep) : 0,
  };
}

/** Parses an untrusted stored value into a safe layout, or null when unusable. */
export function sanitizeLayout(
  raw: unknown,
  allowedKinds: ReadonlySet<string>,
): GridLayout | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as { version?: unknown; items?: unknown };
  if (rec.version !== LAYOUT_VERSION || !Array.isArray(rec.items)) return null;
  const seen = new Set<string>();
  const items: GridItem[] = [];
  for (const entry of rec.items) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const id = typeof e.id === "string" ? e.id : "";
    const kind = typeof e.kind === "string" ? e.kind : "";
    if (!id || seen.has(id) || !allowedKinds.has(kind)) continue;
    seen.add(id);
    items.push(
      clampItem({
        id,
        kind,
        x: Number(e.x),
        y: Number(e.y),
        w: Number(e.w),
        h: Number(e.h),
        minW: Number(e.minW ?? 2),
        minH: Number(e.minH ?? 2),
      }),
    );
  }
  return { version: LAYOUT_VERSION, items: normalize(items) };
}
