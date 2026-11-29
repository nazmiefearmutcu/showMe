/**
 * Grid geometry and selection math for the SHEET pane. Pure: no DOM, no React.
 *
 * Rows have one fixed height; columns have per-column widths (resizable), so the
 * column offsets are a prefix sum. Visible ranges are found from the scroll
 * position, which is how the grid draws only the cells on screen.
 */
import { boxOf, type Box } from "./address";

export const ROW_HEIGHT = 22;
export const HEADER_HEIGHT = 24;
export const ROW_HEADER_WIDTH = 48;
export const DEFAULT_COL_WIDTH = 96;
export const MIN_COL_WIDTH = 40;
export const MAX_COL_WIDTH = 600;
/** Rows and columns the grid draws beyond the data; the engine itself allows far more. */
export const UI_MAX_ROWS = 100_000;
export const UI_MAX_COLS = 702;
/** Stats are computed in the status bar up to this many cells; beyond it they are withheld. */
export const STATS_CELL_LIMIT = 50_000;

export interface Pos {
  readonly row: number;
  readonly col: number;
}

export interface Selection {
  readonly anchor: Pos;
  readonly focus: Pos;
}

export function singleCell(row: number, col: number): Selection {
  return { anchor: { row, col }, focus: { row, col } };
}

/** The normalised rectangle of a selection (r1 <= r2, c1 <= c2). */
export function selectionBox(sel: Selection): Box {
  return boxOf(sel.anchor, sel.focus);
}

export function boxCells(box: Box): number {
  return (box.r2 - box.r1 + 1) * (box.c2 - box.c1 + 1);
}

export function clampPos(pos: Pos, rows: number, cols: number): Pos {
  return {
    row: Math.min(Math.max(0, pos.row), Math.max(0, rows - 1)),
    col: Math.min(Math.max(0, pos.col), Math.max(0, cols - 1)),
  };
}

export type NavKey =
  | "ArrowUp"
  | "ArrowDown"
  | "ArrowLeft"
  | "ArrowRight"
  | "Home"
  | "End"
  | "PageUp"
  | "PageDown";

/**
 * Keyboard navigation. Shift extends the selection from the anchor, otherwise the
 * selection collapses to the moved cell. Ctrl/Cmd jumps to the edge (End/Home).
 */
export function moveSelection(
  sel: Selection,
  key: NavKey,
  opts: { shift: boolean; ctrl: boolean; rows: number; cols: number; pageRows?: number },
): Selection {
  const page = opts.pageRows ?? 20;
  let { row, col } = sel.focus;
  switch (key) {
    case "ArrowUp":
      row -= 1;
      break;
    case "ArrowDown":
      row += 1;
      break;
    case "ArrowLeft":
      col -= 1;
      break;
    case "ArrowRight":
      col += 1;
      break;
    case "PageUp":
      row -= page;
      break;
    case "PageDown":
      row += page;
      break;
    case "Home":
      if (opts.ctrl) row = 0;
      col = 0;
      break;
    case "End":
      if (opts.ctrl) row = opts.rows - 1;
      col = opts.cols - 1;
      break;
  }
  const focus = clampPos({ row, col }, opts.rows, opts.cols);
  return opts.shift ? { anchor: sel.anchor, focus } : { anchor: focus, focus };
}

/** Prefix offsets for column widths: offsets[c] is the left edge of column c. */
export function columnOffsets(widths: readonly number[]): number[] {
  const out = new Array<number>(widths.length + 1);
  out[0] = 0;
  for (let i = 0; i < widths.length; i++) out[i + 1] = out[i] + widths[i];
  return out;
}

/** Index of the item whose [offset, offset+size) contains `pos`, clamped to the list. */
export function indexAtOffset(offsets: readonly number[], pos: number): number {
  const count = offsets.length - 1;
  if (count <= 0) return 0;
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export interface VisibleRange {
  readonly first: number;
  readonly last: number;
}

/**
 * Items intersecting [scroll, scroll + viewport) plus an overscan margin, clamped
 * to [0, count). An empty range is returned as first = last + 1 when count is 0.
 */
export function visibleRange(
  offsets: readonly number[],
  scroll: number,
  viewport: number,
  overscan = 2,
): VisibleRange {
  const count = offsets.length - 1;
  if (count <= 0) return { first: 0, last: -1 };
  const first = Math.max(0, indexAtOffset(offsets, scroll) - overscan);
  const last = Math.min(
    count - 1,
    indexAtOffset(offsets, scroll + Math.max(0, viewport)) + overscan,
  );
  return { first, last };
}

/** Fixed-height variant used for rows. */
export function visibleRowRange(
  rowCount: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight = ROW_HEIGHT,
  overscan = 2,
): VisibleRange {
  if (rowCount <= 0) return { first: 0, last: -1 };
  const first = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const last = Math.min(
    rowCount - 1,
    Math.floor((scrollTop + Math.max(0, viewportHeight)) / rowHeight) + overscan,
  );
  return { first, last };
}

export function clampColWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_COL_WIDTH;
  return Math.round(Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, width)));
}

/** Number of rows / columns the grid should draw: the data plus room to grow, within UI caps. */
export function gridExtent(used: Box | null, focus: Pos): { rows: number; cols: number } {
  const usedRows = used ? used.r2 + 1 : 0;
  const usedCols = used ? used.c2 + 1 : 0;
  const rows = Math.min(UI_MAX_ROWS, Math.max(200, usedRows + 100, focus.row + 50));
  const cols = Math.min(UI_MAX_COLS, Math.max(26, usedCols + 6, focus.col + 6));
  return { rows, cols };
}

/** Values of a box for the status bar, or null when the box is too large to scan. */
export function scanLimit(
  box: Box,
): { ok: true; cells: number } | { ok: false; cells: number } {
  const cells = boxCells(box);
  return cells <= STATS_CELL_LIMIT ? { ok: true, cells } : { ok: false, cells };
}
