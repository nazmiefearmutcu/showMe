import { describe, expect, it } from "vitest";
import {
  boxCells,
  clampColWidth,
  clampPos,
  columnOffsets,
  DEFAULT_COL_WIDTH,
  gridExtent,
  indexAtOffset,
  MAX_COL_WIDTH,
  MIN_COL_WIDTH,
  moveSelection,
  ROW_HEIGHT,
  scanLimit,
  selectionBox,
  singleCell,
  STATS_CELL_LIMIT,
  UI_MAX_COLS,
  visibleRange,
  visibleRowRange,
} from "./grid-model";

describe("selection", () => {
  it("normalises a backwards selection into an ordered box", () => {
    const box = selectionBox({ anchor: { row: 5, col: 3 }, focus: { row: 1, col: 0 } });
    expect(box).toEqual({ r1: 1, c1: 0, r2: 5, c2: 3 });
    expect(boxCells(box)).toBe(5 * 4);
  });

  it("moves the focus and collapses the selection without shift", () => {
    const sel = singleCell(2, 2);
    const next = moveSelection(sel, "ArrowDown", {
      shift: false,
      ctrl: false,
      rows: 10,
      cols: 10,
    });
    expect(next).toEqual({ anchor: { row: 3, col: 2 }, focus: { row: 3, col: 2 } });
  });

  it("extends from the anchor with shift", () => {
    const sel = singleCell(2, 2);
    const next = moveSelection(sel, "ArrowRight", {
      shift: true,
      ctrl: false,
      rows: 10,
      cols: 10,
    });
    expect(next.anchor).toEqual({ row: 2, col: 2 });
    expect(next.focus).toEqual({ row: 2, col: 3 });
  });

  it("clamps movement at the grid edges", () => {
    const top = moveSelection(singleCell(0, 0), "ArrowUp", {
      shift: false,
      ctrl: false,
      rows: 5,
      cols: 5,
    });
    expect(top.focus).toEqual({ row: 0, col: 0 });
    const bottom = moveSelection(singleCell(4, 4), "PageDown", {
      shift: false,
      ctrl: false,
      rows: 5,
      cols: 5,
    });
    expect(bottom.focus).toEqual({ row: 4, col: 4 });
  });

  it("jumps to the sheet corners with ctrl+Home and ctrl+End", () => {
    const end = moveSelection(singleCell(1, 1), "End", {
      shift: false,
      ctrl: true,
      rows: 50,
      cols: 20,
    });
    expect(end.focus).toEqual({ row: 49, col: 19 });
    const home = moveSelection(end, "Home", {
      shift: false,
      ctrl: true,
      rows: 50,
      cols: 20,
    });
    expect(home.focus).toEqual({ row: 0, col: 0 });
  });

  it("plain Home and End stay on the row", () => {
    const home = moveSelection(singleCell(7, 9), "Home", {
      shift: false,
      ctrl: false,
      rows: 50,
      cols: 20,
    });
    expect(home.focus).toEqual({ row: 7, col: 0 });
    const end = moveSelection(singleCell(7, 9), "End", {
      shift: false,
      ctrl: false,
      rows: 50,
      cols: 20,
    });
    expect(end.focus).toEqual({ row: 7, col: 19 });
  });

  it("clampPos keeps positions inside the grid", () => {
    expect(clampPos({ row: -3, col: 99 }, 10, 5)).toEqual({ row: 0, col: 4 });
  });
});

describe("geometry", () => {
  it("builds prefix offsets for column widths", () => {
    expect(columnOffsets([10, 20, 30])).toEqual([0, 10, 30, 60]);
    expect(columnOffsets([])).toEqual([0]);
  });

  it("finds the column under a pixel offset", () => {
    const offsets = columnOffsets([10, 20, 30]);
    expect(indexAtOffset(offsets, 0)).toBe(0);
    expect(indexAtOffset(offsets, 9)).toBe(0);
    expect(indexAtOffset(offsets, 10)).toBe(1);
    expect(indexAtOffset(offsets, 29)).toBe(1);
    expect(indexAtOffset(offsets, 500)).toBe(2);
  });

  it("returns the visible column range with overscan, clamped to the list", () => {
    const offsets = columnOffsets(Array.from({ length: 100 }, () => 50));
    const range = visibleRange(offsets, 1000, 200, 1);
    // index at 1000 is column 20; overscan 1 gives 19; 1200 is column 24, plus 1 gives 25
    expect(range).toEqual({ first: 19, last: 25 });
    expect(visibleRange(offsets, 0, 10_000, 0).last).toBe(99);
  });

  it("returns an empty range for an empty list", () => {
    expect(visibleRange([0], 0, 100)).toEqual({ first: 0, last: -1 });
    expect(visibleRowRange(0, 0, 100)).toEqual({ first: 0, last: -1 });
  });

  it("returns the visible row range for fixed-height rows", () => {
    const range = visibleRowRange(1000, 220, 110, ROW_HEIGHT, 0);
    expect(range.first).toBe(10);
    expect(range.last).toBe(15);
  });

  it("clamps column widths to the allowed range", () => {
    expect(clampColWidth(1)).toBe(MIN_COL_WIDTH);
    expect(clampColWidth(10_000)).toBe(MAX_COL_WIDTH);
    expect(clampColWidth(Number.NaN)).toBe(DEFAULT_COL_WIDTH);
    expect(clampColWidth(120.4)).toBe(120);
  });

  it("sizes the grid to the data plus room to grow, within the UI caps", () => {
    const empty = gridExtent(null, { row: 0, col: 0 });
    expect(empty.rows).toBe(200);
    expect(empty.cols).toBe(26);
    const big = gridExtent({ r1: 0, c1: 0, r2: 500_000, c2: 3 }, { row: 0, col: 0 });
    expect(big.rows).toBe(100_000);
    const wide = gridExtent({ r1: 0, c1: 0, r2: 0, c2: 5000 }, { row: 0, col: 0 });
    expect(wide.cols).toBe(UI_MAX_COLS);
    const focusFar = gridExtent(null, { row: 1000, col: 0 });
    expect(focusFar.rows).toBe(1050);
  });

  it("withholds statistics above the cell limit", () => {
    expect(scanLimit({ r1: 0, c1: 0, r2: 99, c2: 99 }).ok).toBe(true);
    const over = scanLimit({ r1: 0, c1: 0, r2: STATS_CELL_LIMIT, c2: 0 });
    expect(over.ok).toBe(false);
    expect(over.cells).toBe(STATS_CELL_LIMIT + 1);
  });
});
