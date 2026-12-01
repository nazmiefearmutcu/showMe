/**
 * Virtualized, memoized data grid — round-3B (A11Y-08 semantic table
 * upgrade) + terminal-grade pane kit upgrade (L7, 2026-09-11).
 *
 * Uses a real <table> / <thead> / <tbody> / <tr> / <th> / <td> structure so
 * assistive tech announces headers, row count, and column index. The previous
 * implementation used CSS `display: grid` on plain divs, which prevented the
 * automatic screen-reader semantics.
 *
 * Virtualization (via @tanstack/react-virtual) is preserved: when row count
 * exceeds VIRTUAL_THRESHOLD we inject a single tall <tr> wrapper whose height
 * matches `getTotalSize()`, then position each visible <tr> with absolute
 * positioning + translateY. Below the threshold every row renders inline.
 *
 * The component is wrapped in `React.memo` so callers' `useMemo` on `cols`
 * keeps working.
 *
 * ── L7 additions (all opt-in; the 88 existing consumers are untouched) ──
 *
 *  - Built-in sort: pass `defaultSortKey` (+ optional `defaultSortDir`) and
 *    the grid owns a tri-state sort (asc → desc → none), sorts rows with a
 *    stable comparator (numbers numerically, strings locale-aware, nullish
 *    always last) and draws `⇅ / ▲ / ▼` header affordances. Controlled
 *    consumers (`sortBy` + `onSort`) keep the exact legacy behavior.
 *  - Keyboard cell navigation (`keyboardNavigable`): Arrow keys, Home/End,
 *    Ctrl+Home/End, PageUp/PageDown, roving tabindex, `role="grid"`,
 *    `aria-rowindex` / `aria-colindex`, focus ring.
 *  - Clipboard: Ctrl/Cmd+C copies the focused cell, Ctrl/Cmd+Shift+C copies
 *    the focused row as TSV (`onCopyCell` / `onCopyRow` callbacks).
 *  - Column resize (`resizable`): drag the header separator; double-click
 *    resets a column to its declared width.
 */
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { copyTextToClipboard, scalarToText } from "./clipboard";
import { SendToSheetButton } from "@/sheet/SendToSheetButton";
import { gridSheetTable, type DataGridSheetSource } from "./grid-sheet";
import { useDisplayCurrencyRevision } from "@/lib/display-currency";

export type DataGridSortDir = "ascending" | "descending" | "none";

export interface DataGridColumn<T> {
  key: string;
  header: ReactNode;
  width?: number | string;
  align?: "left" | "right" | "center";
  render?: (row: T, index: number) => ReactNode;
  numeric?: boolean;
  sortable?: boolean;
  /** Raw accessor for the built-in sorter (defaults to `row[key]`). */
  sortValue?: (row: T) => unknown;
  /**
   * Text the quick filter matches for this column. Without it the filter uses
   * the consumer's `getCellText`, then a string/number `render` result, then the
   * raw cell value.
   */
  filterText?: (row: T) => string;
}

/** One per-row action button (rendered by `rowActions`). */
export interface DataGridRowAction<T> {
  label: string;
  onClick: (row: T, index: number) => void;
  /** Static, or computed per row (for example "only pending orders"). */
  disabled?: boolean | ((row: T, index: number) => boolean);
  /** Renders the button with the theme negative token (destructive actions). */
  danger?: boolean;
  /** Accessible name override, for example "Approve buy AAPL on paper". */
  ariaLabel?: string | ((row: T, index: number) => string);
}

export interface DataGridCopyEvent<T> {
  kind: "cell" | "row";
  text: string;
  row: T;
  index: number;
  columnKey?: string;
}

export interface DataGridProps<T> {
  columns: DataGridColumn<T>[];
  rows: T[];
  className?: string;
  rowKey?: (row: T, idx: number) => string | number;
  rowClassName?: (row: T, idx: number) => string | undefined;
  empty?: ReactNode;
  density?: "compact" | "comfortable";
  onRowClick?: (row: T, idx: number) => void;
  onRowDoubleClick?: (row: T, idx: number) => void;
  /** ARIA label for the table — A11Y-04 P2 / A11Y-08. */
  ariaLabel?: string;
  /** Force virtualization on / off (default: auto when rows.length > 100). */
  virtualize?: boolean;
  /** Active sort column key, if any (drives `aria-sort` on the header). */
  sortBy?: string;
  /** Active sort direction; "none" suppresses aria-sort for that column. */
  sortDir?: DataGridSortDir;
  /** Called when a sortable header is clicked (controlled mode). */
  onSort?: (key: string) => void;
  // ── L7 additions ───────────────────────────────────────────────────
  /** Initial sort column for the built-in (uncontrolled) sorter. */
  defaultSortKey?: string;
  /** Initial direction for the built-in sorter (default "ascending"). */
  defaultSortDir?: DataGridSortDir;
  /** Notified whenever the built-in sorter cycles (uncontrolled mode). */
  onSortChange?: (key: string, dir: DataGridSortDir) => void;
  /** Enables keyboard cell navigation + roving tabindex + copy shortcuts. */
  keyboardNavigable?: boolean;
  /** Clipboard accessor for a cell (defaults to the raw row value). */
  getCellText?: (row: T, column: DataGridColumn<T>, index: number) => string;
  /** Called after a Ctrl/Cmd+C cell copy. */
  onCopyCell?: (text: string, row: T, columnKey: string, index: number) => void;
  /** Called after a Ctrl/Cmd+Shift+C row copy (TSV). */
  onCopyRow?: (text: string, row: T, index: number) => void;
  /** Enables pointer-driven column resizing handles in the header. */
  resizable?: boolean;
  /** Minimum width (px) when resizing a column (default 56). */
  minColumnWidth?: number;
  /**
   * Opt-in pagination: initial rows per page. When set, a pager bar (range,
   * prev/next, rows-per-page select) renders under the table. Omit it and
   * the grid renders every row, as before.
   */
  pageSize?: number;
  /** Rows-per-page choices offered by the pager (default 25, 50, 100). */
  pageSizeOptions?: readonly number[];
  /** Quick filter box: case-insensitive match over the filter columns. */
  filterable?: boolean;
  /** Column keys the quick filter searches (default: every visible column). */
  filterColumns?: readonly string[];
  /** Column visibility menu. Hidden columns persist when `persistKey` is set. */
  columnsMenu?: boolean;
  /** localStorage key that remembers hidden columns for this grid (needs columnsMenu). */
  persistKey?: string;
  /** Per-row action buttons, rendered as a trailing column. */
  rowActions?: readonly DataGridRowAction<T>[];
  /** Header label of the row-actions column (default "Actions"). */
  rowActionsHeader?: ReactNode;
  /**
   * Column key order. Keys listed here come first in this order; declared
   * columns not listed keep their declared relative order after them.
   * Unknown keys are ignored. Omit it to render columns as declared.
   */
  columnOrder?: readonly string[];
  /**
   * Controlled width map (px) by column key. When provided the grid reads
   * widths from it and reports drags through `onColumnWidthChange`; without
   * it the grid keeps widths in memory (uncontrolled, as before). A width
   * here applies even when `resizable` is off.
   */
  columnWidths?: Readonly<Record<string, number>>;
  /** Called on every resize drag step; `width` is null when reset (double-click). */
  onColumnWidthChange?: (key: string, width: number | null) => void;
  /**
   * Row context menu. Fires on right-click with the pointer position, and on
   * the keyboard `ContextMenu` key or Shift+F10 with the focused cell's
   * position, so the same menu opens from either input.
   */
  onRowContextMenu?: (row: T, idx: number, anchor: { x: number; y: number }) => void;
  /**
   * Adds one "Send to SHEET" action to the grid toolbar. It sends the visible
   * columns and the filtered rows, stamped with this source code and as-of.
   * Pass it on one grid per pane only.
   */
  sheetSource?: DataGridSheetSource;
}

const DEFAULT_PAGE_SIZES: readonly number[] = [25, 50, 100];
const ROW_ACTIONS_KEY = "__row_actions__";
const COLUMNS_STORAGE_PREFIX = "showme.datagrid.columns.";

/** Hidden column keys for a grid, or [] when storage is unavailable or empty. */
function readHiddenColumns(persistKey: string): string[] {
  try {
    const raw = window.localStorage.getItem(COLUMNS_STORAGE_PREFIX + persistKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function writeHiddenColumns(persistKey: string, keys: string[]): void {
  try {
    window.localStorage.setItem(COLUMNS_STORAGE_PREFIX + persistKey, JSON.stringify(keys));
  } catch {
    // Storage blocked or full: the choice still applies for this session.
  }
}

// Desk-instrument density (DESIGN-BRIEF law 6): rows live in the 24-26px
// band; never below 24px so interactive rows keep a legal hit target.
const ROW_HEIGHT: Record<"compact" | "comfortable", number> = {
  compact: 24,
  comfortable: 26,
};

const VIRTUAL_THRESHOLD = 100;
const DEFAULT_RESIZE_WIDTH = 140;

function textTitle(value: ReactNode): string | undefined {
  if (typeof value === "string" || typeof value === "number") return String(value);
  return undefined;
}

function colWidth(width: number | string | undefined): string {
  if (width == null) return "auto";
  return typeof width === "number" ? `${width}px` : width;
}

/**
 * Stable comparator for the built-in sorter. Numbers compare numerically
 * (non-finite sorts last), strings locale-compare with numeric collation;
 * nullish values always sink to the bottom regardless of direction.
 */
export function compareGridValues(a: unknown, b: unknown): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (typeof a === "number" && typeof b === "number") {
    const af = Number.isFinite(a);
    const bf = Number.isFinite(b);
    if (af && bf) return a - b;
    if (af) return -1;
    if (bf) return 1;
    return 0;
  }
  return String(a).localeCompare(String(b), undefined, {
    numeric: true,
    sensitivity: "base",
  });
}

function defaultSortValue<T>(row: T, column: DataGridColumn<T>): unknown {
  return (row as unknown as Record<string, unknown>)[column.key];
}

/** Text the quick filter matches for one cell (see DataGridColumn.filterText). */
function rowFilterText<T>(
  row: T,
  column: DataGridColumn<T>,
  index: number,
  getCellText?: (row: T, column: DataGridColumn<T>, index: number) => string,
): string {
  if (column.filterText) return column.filterText(row);
  if (getCellText) return getCellText(row, column, index);
  if (column.render) {
    const rendered = column.render(row, index);
    if (typeof rendered === "string" || typeof rendered === "number") return String(rendered);
  }
  return scalarToText(defaultSortValue(row, column));
}

function DataGridImpl<T>({
  columns: allColumns,
  rows,
  className,
  rowKey,
  rowClassName,
  empty,
  density = "comfortable",
  onRowClick,
  onRowDoubleClick,
  ariaLabel,
  virtualize,
  sortBy,
  sortDir,
  onSort,
  defaultSortKey,
  defaultSortDir = "ascending",
  onSortChange,
  keyboardNavigable = false,
  getCellText,
  onCopyCell,
  onCopyRow,
  resizable = false,
  minColumnWidth = 56,
  pageSize,
  pageSizeOptions = DEFAULT_PAGE_SIZES,
  filterable = false,
  filterColumns,
  columnsMenu = false,
  persistKey,
  rowActions,
  rowActionsHeader,
  columnOrder,
  columnWidths,
  onColumnWidthChange,
  onRowContextMenu,
  sheetSource,
}: DataGridProps<T>) {
  const rowHeight = ROW_HEIGHT[density];
  const persistEnabled = Boolean(columnsMenu && persistKey);
  const [hiddenKeys, setHiddenKeys] = useState<string[]>(() =>
    persistEnabled && persistKey ? readHiddenColumns(persistKey) : [],
  );
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");

  useEffect(() => {
    if (persistEnabled && persistKey) writeHiddenColumns(persistKey, hiddenKeys);
  }, [persistEnabled, persistKey, hiddenKeys]);

  // Declared columns in the requested order (stable; unlisted keys keep their place after the listed ones).
  const orderedColumns = useMemo<DataGridColumn<T>[]>(() => {
    if (!columnOrder || columnOrder.length === 0) return allColumns;
    const rank = new Map<string, number>();
    columnOrder.forEach((key, i) => {
      if (!rank.has(key)) rank.set(key, i);
    });
    const last = Number.MAX_SAFE_INTEGER;
    return [...allColumns].sort((a, b) => (rank.get(a.key) ?? last) - (rank.get(b.key) ?? last));
  }, [allColumns, columnOrder]);

  // Visible data columns: every declared column unless the menu hid some.
  const dataColumns = useMemo<DataGridColumn<T>[]>(() => {
    if (!columnsMenu || hiddenKeys.length === 0) return orderedColumns;
    const hidden = new Set(hiddenKeys);
    const visible = orderedColumns.filter((c) => !hidden.has(c.key));
    return visible.length > 0 ? visible : orderedColumns;
  }, [orderedColumns, columnsMenu, hiddenKeys]);

  // Rendered columns: the visible data columns plus the optional actions column.
  const columns = useMemo<DataGridColumn<T>[]>(() => {
    if (!rowActions || rowActions.length === 0) return dataColumns;
    const actionsColumn: DataGridColumn<T> = {
      key: ROW_ACTIONS_KEY,
      header: rowActionsHeader ?? "Actions",
      width: Math.max(72, rowActions.length * 64),
      align: "right",
      render: (row, index) => (
        <span style={{ display: "inline-flex", gap: 4, justifyContent: "flex-end" }}>
          {rowActions.map((action, i) => {
            const disabled =
              typeof action.disabled === "function"
                ? action.disabled(row, index)
                : Boolean(action.disabled);
            return (
              <button
                key={`${i}-${action.label}`}
                type="button"
                className="btn btn--ghost"
                disabled={disabled}
                aria-label={
                  typeof action.ariaLabel === "function"
                    ? action.ariaLabel(row, index)
                    : action.ariaLabel
                }
                onClick={(e) => {
                  e.stopPropagation();
                  action.onClick(row, index);
                }}
                // Enter/Space on the button must not also fire the row activation.
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") e.stopPropagation();
                }}
                style={{
                  fontSize: 11,
                  lineHeight: "16px",
                  padding: "0 6px",
                  color: action.danger ? "var(--negative)" : undefined,
                  borderColor: action.danger ? "var(--negative)" : undefined,
                }}
              >
                {action.label}
              </button>
            );
          })}
        </span>
      ),
    };
    return [...dataColumns, actionsColumn];
  }, [dataColumns, rowActions, rowActionsHeader]);

  const filterActive = filterable && filterQuery.trim() !== "";
  const filteredRows = useMemo(() => {
    const needle = filterable ? filterQuery.trim().toLowerCase() : "";
    if (!needle) return rows;
    const searched = filterColumns
      ? dataColumns.filter((c) => filterColumns.includes(c.key))
      : dataColumns;
    return rows.filter((row, index) =>
      searched.some((column) =>
        rowFilterText(row, column, index, getCellText).toLowerCase().includes(needle),
      ),
    );
  }, [rows, filterable, filterQuery, filterColumns, dataColumns, getCellText]);

  // The table "Send to SHEET" sends: what the grid shows, stamped by its source.
  const sheetTable = useMemo(
    () =>
      sheetSource
        ? gridSheetTable(sheetSource, dataColumns, filteredRows, rows.length)
        : null,
    [sheetSource, dataColumns, filteredRows, rows.length],
  );

  const hiddenSet = useMemo(() => new Set(hiddenKeys), [hiddenKeys]);
  const toggleColumn = useCallback(
    (key: string) => {
      setHiddenKeys((prev) => {
        if (prev.includes(key)) return prev.filter((k) => k !== key);
        const visibleCount = allColumns.reduce(
          (n, c) => (prev.includes(c.key) ? n : n + 1),
          0,
        );
        // Never hide the last visible column: the grid must keep one.
        if (visibleCount <= 1) return prev;
        return [...prev, key];
      });
    },
    [allColumns],
  );
  // A provided `onSort` means the consumer owns the sort state (legacy
  // PORT/TXNS/WEI pattern passes `sortBy={state ?? undefined}` while always
  // wiring `onSort`). Only `defaultSortKey` without `onSort`/`sortBy` opts
  // into the built-in sorter.
  const controlled = sortBy !== undefined || onSort !== undefined;
  const internalEnabled = !controlled && defaultSortKey !== undefined;

  const [internalSort, setInternalSort] = useState<{ key?: string; dir: DataGridSortDir }>(
    () => ({ key: defaultSortKey, dir: defaultSortDir }),
  );
  const [internalWidths, setInternalWidths] = useState<Record<string, number>>({});
  // Controlled when the consumer passes a width map; otherwise in memory.
  const widths: Readonly<Record<string, number>> = columnWidths ?? internalWidths;
  const commitWidth = useCallback(
    (key: string, next: number | null) => {
      onColumnWidthChange?.(key, next);
      if (columnWidths !== undefined) return;
      setInternalWidths((w) => {
        if (next == null) {
          if (!(key in w)) return w;
          const copy = { ...w };
          delete copy[key];
          return copy;
        }
        return { ...w, [key]: next };
      });
    },
    [columnWidths, onColumnWidthChange],
  );
  const [resizeDrag, setResizeDrag] = useState<{
    key: string;
    startX: number;
    startWidth: number;
  } | null>(null);
  const [activeCell, setActiveCell] = useState({ row: 0, col: 0 });
  const [navFocused, setNavFocused] = useState(false);
  const [size, setSize] = useState<number>(pageSize && pageSize > 0 ? pageSize : 0);
  const [page, setPage] = useState(0);

  const viewRows = useMemo(() => {
    if (!internalEnabled || !internalSort.key || internalSort.dir === "none") return filteredRows;
    const column = columns.find((c) => c.key === internalSort.key);
    if (!column) return filteredRows;
    const dirMul = internalSort.dir === "descending" ? -1 : 1;
    const accessor = (row: T) =>
      column.sortValue ? column.sortValue(row) : defaultSortValue(row, column);
    return filteredRows
      .map((row, index) => ({ row, index }))
      .sort((a, b) => {
        const av = accessor(a.row);
        const bv = accessor(b.row);
        if (av == null && bv == null) return a.index - b.index;
        if (av == null) return 1;
        if (bv == null) return -1;
        const cmp = compareGridValues(av, bv);
        if (cmp !== 0) return dirMul * cmp;
        return a.index - b.index;
      })
      .map((entry) => entry.row);
  }, [filteredRows, columns, internalEnabled, internalSort.key, internalSort.dir]);

  // Pagination: the page slice is what renders. Row indices stay absolute
  // (into viewRows) so keyboard focus and aria indices match the data.
  const pageCount = size > 0 ? Math.max(1, Math.ceil(viewRows.length / size)) : 1;
  const safePage = Math.min(page, pageCount - 1);
  const pageStart = size > 0 ? safePage * size : 0;
  const pagedRows = size > 0 ? viewRows.slice(pageStart, pageStart + size) : viewRows;

  // A paged grid renders one bounded page, so it never virtualizes: the
  // virtualizer indexes the full row list, not the page slice.
  const shouldVirtualize =
    size === 0 &&
    (virtualize === true ||
      (virtualize !== false && viewRows.length > VIRTUAL_THRESHOLD));

  const scrollRef = useRef<HTMLDivElement>(null);
  const rowVirtualizer = useVirtualizer({
    count: viewRows.length,
    estimateSize: () => rowHeight,
    overscan: 8,
    getScrollElement: () => scrollRef.current,
  });

  // Keep the roving active cell inside the current row/column bounds. On a
  // paged grid the active row must sit on the visible page, otherwise no
  // rendered cell carries tabIndex=0 and keyboard users lose the grid after
  // Next/Prev or a filter change.
  useEffect(() => {
    setActiveCell((c) => {
      let row: number;
      if (size > 0) {
        const lo = pageStart;
        const hi = Math.max(lo, lo + pagedRows.length - 1);
        row = c.row < lo || c.row > hi ? lo : c.row;
      } else {
        row = Math.min(c.row, Math.max(0, viewRows.length - 1));
      }
      const col = Math.min(c.col, Math.max(0, columns.length - 1));
      return row === c.row && col === c.col ? c : { row, col };
    });
  }, [viewRows.length, columns.length, size, pageStart, pagedRows.length]);

  const focusCellAfterMove = useRef(false);
  useEffect(() => {
    if (!focusCellAfterMove.current) return;
    focusCellAfterMove.current = false;
    const selector = `[data-cell="${activeCell.row}-${activeCell.col}"]`;
    let attempts = 0;
    let rafId: number | null = null;
    const tryFocus = () => {
      const el = scrollRef.current?.querySelector<HTMLElement>(selector);
      if (el) {
        el.focus();
        return;
      }
      // A virtualized row can mount a frame later (async measurement), so
      // retry a bounded number of frames instead of losing keyboard focus
      // until the next click (R1-F5).
      attempts += 1;
      if (attempts < 4) rafId = requestAnimationFrame(tryFocus);
    };
    tryFocus();
    return () => {
      if (rafId != null) cancelAnimationFrame(rafId);
    };
  }, [activeCell]);

  const moveActiveCell = useCallback(
    (row: number, col: number) => {
      // Keyboard moves stay on the visible page; the page is the row range
      // the user can see and focus.
      const lo = size > 0 ? pageStart : 0;
      const hi = Math.max(lo, lo + pagedRows.length - 1);
      const r = Math.max(lo, Math.min(hi, row));
      const c = Math.max(0, Math.min(columns.length - 1, col));
      focusCellAfterMove.current = true;
      setActiveCell({ row: r, col: c });
      if (shouldVirtualize) rowVirtualizer.scrollToIndex(r, { align: "auto" });
    },
    [size, pageStart, pagedRows.length, columns.length, shouldVirtualize, rowVirtualizer],
  );

  // HNT-11: focus callback must be referentially stable or every parent
  // render breaks every row's React.memo.
  const handleCellFocus = useCallback((r: number, c: number) => {
    setActiveCell({ row: r, col: c });
  }, []);

  const cellText = useCallback(
    (row: T, column: DataGridColumn<T>, index: number): string => {
      if (getCellText) return getCellText(row, column, index);
      // Clipboard fallback uses the RAW cell value (not the sort accessor,
      // which may be a rank/score) so copied text matches the data model.
      return scalarToText(defaultSortValue(row, column));
    },
    [getCellText],
  );

  const handleSortActivate = useCallback(
    (key: string) => {
      if (controlled) {
        onSort?.(key);
        return;
      }
      if (!internalEnabled) return;
      const next: { key: string; dir: DataGridSortDir } =
        internalSort.key !== key
          ? { key, dir: "ascending" }
          : internalSort.dir === "ascending"
            ? { key, dir: "descending" }
            : internalSort.dir === "descending"
              ? { key, dir: "none" }
              : { key, dir: "ascending" };
      setInternalSort(next);
      onSortChange?.(key, next.dir);
    },
    [controlled, internalEnabled, internalSort.key, internalSort.dir, onSort, onSortChange],
  );

  // Resize drag lifecycle (pointer deltas — no layout reads needed in jsdom).
  useEffect(() => {
    if (!resizeDrag) return;
    const onMove = (e: MouseEvent) => {
      const next = Math.max(
        minColumnWidth,
        Math.round(resizeDrag.startWidth + (e.clientX - resizeDrag.startX)),
      );
      commitWidth(resizeDrag.key, next);
    };
    const onUp = () => setResizeDrag(null);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [resizeDrag, minColumnWidth, commitWidth]);

  const beginResize = useCallback(
    (e: ReactMouseEvent, key: string) => {
      e.preventDefault();
      e.stopPropagation();
      const column = columns.find((c) => c.key === key);
      const startWidth =
        widths[key] ??
        (typeof column?.width === "number" ? column.width : DEFAULT_RESIZE_WIDTH);
      setResizeDrag({ key, startX: e.clientX, startWidth });
    },
    [columns, widths],
  );

  const resetColumnWidth = useCallback(
    (e: ReactMouseEvent, key: string) => {
      e.preventDefault();
      e.stopPropagation();
      commitWidth(key, null);
    },
    [commitWidth],
  );

  const handleCellKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLTableCellElement>, row: T, idx: number, colIdx: number) => {
      const clientHeight = scrollRef.current?.clientHeight ?? 0;
      const page = Math.max(1, Math.round((clientHeight || 240) / rowHeight));
      switch (e.key) {
        case "ArrowDown":
          e.preventDefault();
          moveActiveCell(idx + 1, colIdx);
          break;
        case "ArrowUp":
          e.preventDefault();
          moveActiveCell(idx - 1, colIdx);
          break;
        case "ArrowRight":
          e.preventDefault();
          moveActiveCell(idx, colIdx + 1);
          break;
        case "ArrowLeft":
          e.preventDefault();
          moveActiveCell(idx, colIdx - 1);
          break;
        case "Home":
          e.preventDefault();
          if (e.ctrlKey || e.metaKey) moveActiveCell(0, 0);
          else moveActiveCell(idx, 0);
          break;
        case "End":
          e.preventDefault();
          if (e.ctrlKey || e.metaKey) moveActiveCell(viewRows.length - 1, columns.length - 1);
          else moveActiveCell(idx, columns.length - 1);
          break;
        case "PageDown":
          e.preventDefault();
          moveActiveCell(idx + page, colIdx);
          break;
        case "PageUp":
          e.preventDefault();
          moveActiveCell(idx - page, colIdx);
          break;
        case "Enter":
        case " ":
          if (onRowClick) {
            e.preventDefault();
            onRowClick(row, idx);
          }
          break;
        case "c":
        case "C": {
          if (!(e.ctrlKey || e.metaKey)) break;
          e.preventDefault();
          const column = columns[colIdx];
          if (!column || column.key === ROW_ACTIONS_KEY) break;
          if (e.shiftKey) {
            const text = dataColumns.map((c) => cellText(row, c, idx)).join("\t");
            copyTextToClipboard(text);
            onCopyRow?.(text, row, idx);
          } else {
            const text = cellText(row, column, idx);
            copyTextToClipboard(text);
            onCopyCell?.(text, row, column.key, idx);
          }
          break;
        }
        default:
          break;
      }
    },
    [cellText, columns, dataColumns, moveActiveCell, onCopyCell, onCopyRow, onRowClick, rowHeight, viewRows.length],
  );

  const containerStyle: CSSProperties = useMemo(
    () => ({
      overflow: "auto",
      minWidth: 0,
      maxWidth: "100%",
      border: "1px solid var(--border-subtle)",
      // Data surface geometry (DESIGN-BRIEF law 3): radius-sm max.
      borderRadius: "var(--radius-sm)",
      background: "var(--scrim-low)",
      contain: "layout style paint",
    }),
    [],
  );

  const tableStyle: CSSProperties = useMemo(
    () => ({
      width: "100%",
      borderCollapse: "collapse",
      tableLayout: "fixed",
      fontSize: "var(--font-size-md)",
      fontFamily: "var(--font-mono)",
      minWidth: 0,
    }),
    [],
  );

  const colgroup = useMemo(
    () => (
      <colgroup>
        {columns.map((c) => (
          <col
            key={c.key}
            style={{
              width: widths[c.key] != null ? `${widths[c.key]}px` : colWidth(c.width),
            }}
          />
        ))}
      </colgroup>
    ),
    [columns, widths],
  );

  const headerCells = columns.map((c) => {
    const sortable = controlled
      ? Boolean(c.sortable && onSort)
      : Boolean(internalEnabled && (c.sortable || c.key === defaultSortKey));
    const ariaSort = sortable
      ? controlled
        ? sortBy === c.key
          ? (sortDir ?? "none")
          : undefined
        : internalSort.key === c.key
          ? internalSort.dir
          : undefined
      : undefined;
    const glyphDir = controlled
      ? sortBy === c.key
        ? (sortDir ?? "none")
        : "none"
      : internalSort.key === c.key
        ? internalSort.dir
        : "none";
    return (
      <th
        key={c.key}
        scope="col"
        title={textTitle(c.header)}
        aria-sort={ariaSort}
        tabIndex={sortable ? 0 : undefined}
        onClick={sortable ? () => handleSortActivate(c.key) : undefined}
        onKeyDown={
          sortable
            ? (e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  handleSortActivate(c.key);
                }
              }
            : undefined
        }
        style={{
          padding: "var(--space-3) var(--space-5)",
          fontSize: "var(--font-size-xs)",
          letterSpacing: "var(--tracking-label)",
          textTransform: "uppercase",
          color: "var(--text-mute)",
          textAlign: c.align ?? (c.numeric ? "right" : "left"),
          fontWeight: 400,
          background: "var(--bg-elev-2)",
          borderBottom: "1px solid var(--border-strong)",
          position: "sticky",
          top: 0,
          zIndex: 1,
          cursor: sortable ? "pointer" : undefined,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
      >
        {c.header}
        {sortable ? (
          <span
            aria-hidden="true"
            style={{
              marginLeft: 4,
              opacity: glyphDir === "none" ? 0.45 : 1,
              fontSize: "0.85em",
            }}
          >
            {glyphDir === "ascending" ? "▲" : glyphDir === "descending" ? "▼" : "⇅"}
          </span>
        ) : null}
        {resizable ? (
          <span
            aria-hidden="true"
            data-resize-key={c.key}
            onMouseDown={(e) => beginResize(e, c.key)}
            onDoubleClick={(e) => resetColumnWidth(e, c.key)}
            style={{
              position: "absolute",
              top: 0,
              right: 0,
              bottom: 0,
              width: 6,
              cursor: "col-resize",
              userSelect: "none",
              zIndex: 2,
              borderRight: "1px solid var(--border-subtle)",
            }}
          />
        ) : null}
      </th>
    );
  });

  // Quick filter and column menu. Rendered only when opted in, so the default
  // grid keeps its exact markup.
  const toolbar =
    filterable || columnsMenu || sheetTable ? (
      <div
        className="ds-datagrid__toolbar"
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 4,
          padding: "4px 6px",
          borderBottom: "1px solid var(--border-subtle)",
          fontSize: 12,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {filterable ? (
            <>
              <input
                type="search"
                aria-label="Filter rows"
                placeholder="Filter rows"
                value={filterQuery}
                onChange={(e) => {
                  setFilterQuery(e.target.value);
                  setPage(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && filterQuery !== "") {
                    e.stopPropagation();
                    setFilterQuery("");
                    setPage(0);
                  }
                }}
                style={{
                  flex: "1 1 160px",
                  minWidth: 0,
                  fontSize: 12,
                  background: "var(--surface-1)",
                  color: "var(--text-primary)",
                }}
              />
              <span
                aria-live="polite"
                style={{
                  color: "var(--text-mute)",
                  fontVariantNumeric: "tabular-nums",
                  whiteSpace: "nowrap",
                }}
              >
                {filterActive ? `${filteredRows.length} of ${rows.length}` : `${rows.length} rows`}
              </span>
            </>
          ) : (
            <span style={{ flex: 1 }} />
          )}
          {columnsMenu ? (
            <button
              type="button"
              className="btn btn--ghost"
              aria-expanded={columnsOpen}
              onClick={() => setColumnsOpen((open) => !open)}
            >
              {hiddenKeys.length > 0
                ? `Columns (${allColumns.length - hiddenSet.size}/${allColumns.length})`
                : "Columns"}
            </button>
          ) : null}
          {sheetTable ? <SendToSheetButton {...sheetTable} /> : null}
        </div>
        {columnsMenu && columnsOpen ? (
          <fieldset
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setColumnsOpen(false);
              }
            }}
            style={{
              border: 0,
              margin: 0,
              padding: "2px 0",
              display: "flex",
              flexWrap: "wrap",
              gap: "4px 14px",
            }}
          >
            <legend className="sr-only">Visible columns</legend>
            {allColumns.map((c) => {
              const checked = !hiddenSet.has(c.key);
              const lastVisible = checked && dataColumns.length <= 1;
              return (
                <label
                  key={c.key}
                  style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={lastVisible}
                    onChange={() => toggleColumn(c.key)}
                  />
                  {textTitle(c.header) ?? c.key}
                </label>
              );
            })}
          </fieldset>
        ) : null}
      </div>
    ) : null;

  if (viewRows.length === 0) {
    return (
      <div
        ref={scrollRef}
        className={className}
        style={containerStyle}
      >
        {toolbar}
        <table
          role="table"
          aria-label={ariaLabel}
          aria-rowcount={1}
          aria-colcount={columns.length}
          style={tableStyle}
        >
          {colgroup}
          <thead>
            <tr>{headerCells}</tr>
          </thead>
          <tbody>
            <tr>
              <td
                colSpan={columns.length}
                style={{
                  padding: "var(--space-7)",
                  textAlign: "center",
                  color: "var(--text-mute)",
                }}
              >
                {filterActive && rows.length > 0
                  ? `No rows match "${filterQuery.trim()}"`
                  : (empty ?? "no rows")}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    );
  }

  const renderRow = (row: T, idx: number) => {
    // HNT-11: pass per-row primitives instead of the activeCell object —
    // handing the same object to every row broke React.memo on every
    // arrow key. Only the row that owns the active cell (and, while it is
    // active, its column) sees a prop change now.
    const rowIsActive = keyboardNavigable && activeCell != null && activeCell.row === idx;
    return (
      <DataGridRow
        key={rowKey ? rowKey(row, idx) : idx}
        row={row}
        idx={idx}
        columns={columns}
        rowHeight={rowHeight}
        rowClassName={rowClassName?.(row, idx)}
        onRowClick={onRowClick}
        onRowDoubleClick={onRowDoubleClick}
        onRowContextMenu={onRowContextMenu}
        keyboardNavigable={keyboardNavigable}
        isActiveRow={rowIsActive}
        activeCol={rowIsActive && activeCell ? activeCell.col : null}
        navFocused={navFocused}
        onCellFocus={handleCellFocus}
        onCellKeyDown={keyboardNavigable ? handleCellKeyDown : undefined}
      />
    );
  };

  let body: ReactNode;
  if (shouldVirtualize) {
    const items = rowVirtualizer.getVirtualItems();
    const totalSize = rowVirtualizer.getTotalSize();
    const before = items.length > 0 ? items[0].start : 0;
    const after = items.length > 0 ? totalSize - items[items.length - 1].end : 0;
    body = (
      <tbody>
        {before > 0 ? <tr aria-hidden="true" style={{ height: before }} /> : null}
        {items.map((virtualRow) => renderRow(pagedRows[virtualRow.index], virtualRow.index))}
        {after > 0 ? <tr aria-hidden="true" style={{ height: after }} /> : null}
      </tbody>
    );
  } else {
    body = (
      <tbody>{pagedRows.map((row, idx) => renderRow(row, pageStart + idx))}</tbody>
    );
  }

  return (
    <div
      ref={scrollRef}
      className={className}
      style={containerStyle}
      onFocus={keyboardNavigable ? () => setNavFocused(true) : undefined}
      onBlur={keyboardNavigable ? () => setNavFocused(false) : undefined}
    >
      {toolbar}
      <table
        role={keyboardNavigable ? "grid" : "table"}
        aria-label={ariaLabel}
        aria-rowcount={viewRows.length + 1}
        aria-colcount={columns.length}
        style={tableStyle}
      >
        {colgroup}
        <thead>
          <tr>{headerCells}</tr>
        </thead>
        {body}
      </table>
      {size > 0 ? (
        <nav
          aria-label="Table pages"
          className="ds-datagrid__pager"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "flex-end",
            gap: 8,
            padding: "4px 6px",
            fontSize: 12,
            fontVariantNumeric: "tabular-nums",
            color: "var(--text-mute)",
          }}
        >
          <span>
            {pageStart + 1}–{Math.min(pageStart + size, viewRows.length)} of {viewRows.length}
          </span>
          <button
            type="button"
            className="btn btn--ghost"
            disabled={safePage === 0}
            onClick={() => setPage(safePage - 1)}
            aria-label="Previous page"
          >
            Prev
          </button>
          <span>
            Page {safePage + 1} / {pageCount}
          </span>
          <button
            type="button"
            className="btn btn--ghost"
            disabled={safePage >= pageCount - 1}
            onClick={() => setPage(safePage + 1)}
            aria-label="Next page"
          >
            Next
          </button>
          <select
            aria-label="Rows per page"
            value={size}
            onChange={(e) => {
              setSize(Number(e.target.value));
              setPage(0);
            }}
            style={{ fontSize: 12, background: "var(--surface-1)", color: "var(--text-primary)" }}
          >
            {pageSizeOptions.map((n) => (
              <option key={n} value={n}>
                {n} / page
              </option>
            ))}
          </select>
        </nav>
      ) : null}
    </div>
  );
}

interface DataGridRowProps<T> {
  row: T;
  idx: number;
  columns: DataGridColumn<T>[];
  rowHeight: number;
  rowClassName?: string;
  onRowClick?: (row: T, idx: number) => void;
  onRowDoubleClick?: (row: T, idx: number) => void;
  onRowContextMenu?: (row: T, idx: number, anchor: { x: number; y: number }) => void;
  keyboardNavigable?: boolean;
  /** HNT-11: primitives instead of an activeCell object (memo stability). */
  isActiveRow?: boolean;
  activeCol?: number | null;
  navFocused?: boolean;
  onCellFocus?: (row: number, col: number) => void;
  onCellKeyDown?: (
    e: ReactKeyboardEvent<HTMLTableCellElement>,
    row: T,
    idx: number,
    colIdx: number,
  ) => void;
}

function DataGridRowImpl<T>({
  row,
  idx,
  columns,
  rowHeight,
  rowClassName,
  onRowClick,
  onRowDoubleClick,
  onRowContextMenu,
  keyboardNavigable = false,
  isActiveRow = false,
  activeCol = null,
  navFocused = false,
  onCellFocus,
  onCellKeyDown,
}: DataGridRowProps<T>) {
  // Rows are memoised, so a display-currency change would not reach cells whose
  // formatter reads the store. Subscribing here re-renders each row on that change.
  useDisplayCurrencyRevision();
  // Row click / Enter affordance. When roving cell navigation is enabled the
  // cells own the tab stops (and Enter is handled at cell level), but pointer
  // clicks still activate the row.
  const interactive = Boolean(onRowClick);
  const rovingRows = interactive && !keyboardNavigable;
  return (
    <tr
      className={[
        rowClassName,
        interactive ? "showme-data-row showme-data-row--interactive" : "showme-data-row",
      ]
        .filter(Boolean)
        .join(" ")}
      role={rovingRows ? "button" : undefined}
      tabIndex={rovingRows ? 0 : undefined}
      aria-rowindex={idx + 2}
      onClick={interactive ? () => onRowClick?.(row, idx) : undefined}
      onDoubleClick={onRowDoubleClick ? () => onRowDoubleClick(row, idx) : undefined}
      onContextMenu={
        onRowContextMenu
          ? (e) => {
              e.preventDefault();
              onRowContextMenu(row, idx, { x: e.clientX, y: e.clientY });
            }
          : undefined
      }
      onKeyDown={
        rovingRows || onRowContextMenu
          ? (e) => {
              // Keyboard route to the row menu: the ContextMenu key or Shift+F10,
              // anchored under the focused cell. Bubbles up from cells, so it
              // covers both roving-cell and row-level focus.
              if (onRowContextMenu && (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey))) {
                e.preventDefault();
                const target = e.target as HTMLElement;
                const cell = target.closest("td,th") ?? target;
                const rect = cell.getBoundingClientRect();
                onRowContextMenu(row, idx, { x: rect.left + 8, y: rect.bottom });
                return;
              }
              if (rovingRows && (e.key === "Enter" || e.key === " ")) {
                e.preventDefault();
                onRowClick?.(row, idx);
              }
            }
          : undefined
      }
      style={{
        borderBottom: "1px solid var(--border-row)",
        height: rowHeight,
        cursor: interactive ? "pointer" : undefined,
        transition: interactive ? "background var(--motion-fast)" : undefined,
      }}
    >
      {columns.map((c, colIdx) => {
        const value = c.render
          ? c.render(row, idx)
          : (row as unknown as Record<string, ReactNode>)[c.key];
        const isActive =
          keyboardNavigable && isActiveRow && activeCol === colIdx;
        return (
          <td
            key={c.key}
            title={textTitle(value)}
            data-cell={keyboardNavigable ? `${idx}-${colIdx}` : undefined}
            aria-colindex={keyboardNavigable ? colIdx + 1 : undefined}
            tabIndex={keyboardNavigable ? (isActive ? 0 : -1) : undefined}
            onFocus={
              keyboardNavigable
                ? () => {
                    onCellFocus?.(idx, colIdx);
                  }
                : undefined
            }
            onKeyDown={
              keyboardNavigable && onCellKeyDown
                ? (e) => onCellKeyDown(e, row, idx, colIdx)
                : undefined
            }
            style={{
              padding: "var(--space-2) var(--space-5)",
              color: idx % 2 === 0 ? "var(--text-primary)" : "var(--text-secondary)",
              textAlign: c.align ?? (c.numeric ? "right" : "left"),
              fontVariantNumeric: c.numeric ? "tabular-nums" : undefined,
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              outline: isActive && navFocused ? "1px solid var(--accent)" : undefined,
              outlineOffset: isActive && navFocused ? "-1px" : undefined,
              background: isActive && navFocused ? "var(--surface-2)" : undefined,
            }}
          >
            {value}
          </td>
        );
      })}
    </tr>
  );
}

const DataGridRow = memo(DataGridRowImpl) as typeof DataGridRowImpl;

export const DataGrid = memo(DataGridImpl) as typeof DataGridImpl;
