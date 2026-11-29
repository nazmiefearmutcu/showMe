/**
 * Virtualised grid for the SHEET pane. Draws only the cells in view (row and column
 * ranges from the scroll position), so a sheet of 100k rows stays responsive.
 *
 * It owns no workbook state. The pane supplies display text, selection and the
 * editing draft, and handles every change through callbacks. Editing happens in the
 * formula bar; the grid only shows the draft in the edited cell.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { colToLetters, toA1 } from "../address";
import {
  clampColWidth,
  columnOffsets,
  HEADER_HEIGHT,
  ROW_HEADER_WIDTH,
  ROW_HEIGHT,
  selectionBox,
  visibleRange,
  visibleRowRange,
  type Pos,
  type Selection,
} from "../grid-model";
import "./SheetGrid.css";

export interface SheetGridCell {
  readonly text: string;
  readonly isError: boolean;
  readonly isNumber: boolean;
}

export interface SheetGridProps {
  readonly rowCount: number;
  readonly colCount: number;
  /** Width of each column in px. Length must be at least colCount. */
  readonly colWidths: readonly number[];
  readonly frozenTopRow: boolean;
  readonly cellAt: (row: number, col: number) => SheetGridCell;
  readonly selection: Selection;
  /** The cell being edited and its draft text; the grid shows the draft in that cell. */
  readonly editing: {
    readonly row: number;
    readonly col: number;
    readonly text: string;
  } | null;
  /** Scrolls this cell into view when the nonce changes (find, navigation, edits). */
  readonly reveal: { readonly pos: Pos; readonly nonce: number } | null;
  readonly ariaLabel: string;
  readonly onSelect: (pos: Pos, extend: boolean) => void;
  readonly onDragTo: (pos: Pos) => void;
  readonly onDragEnd: () => void;
  readonly onStartEdit: (pos: Pos) => void;
  readonly onResizeColumn: (col: number, width: number) => void;
  readonly onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
  readonly onPaste: (e: ClipboardEvent<HTMLDivElement>) => void;
  readonly onCopy: (e: ClipboardEvent<HTMLDivElement>) => void;
  readonly onCut: (e: ClipboardEvent<HTMLDivElement>) => void;
  /** Right-click on a cell (viewport coordinates of the pointer). */
  readonly onContextMenu?: (pos: Pos, clientX: number, clientY: number) => void;
}

interface Viewport {
  readonly top: number;
  readonly left: number;
  readonly height: number;
  readonly width: number;
}

const DEFAULT_VIEWPORT: Viewport = { top: 0, left: 0, height: 480, width: 900 };

export function SheetGrid(props: SheetGridProps) {
  const {
    rowCount,
    colCount,
    colWidths,
    frozenTopRow,
    cellAt,
    selection,
    editing,
    reveal,
    ariaLabel,
  } = props;

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState<Viewport>(DEFAULT_VIEWPORT);
  const dragging = useRef(false);

  const offsets = useMemo(
    () => columnOffsets(colWidths.slice(0, colCount)),
    [colWidths, colCount],
  );
  const totalWidth = offsets[offsets.length - 1] ?? 0;
  const canvasHeight = HEADER_HEIGHT + rowCount * ROW_HEIGHT;

  const readViewport = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setViewport({
      top: el.scrollTop,
      left: el.scrollLeft,
      height: el.clientHeight || DEFAULT_VIEWPORT.height,
      width: el.clientWidth || DEFAULT_VIEWPORT.width,
    });
  }, []);

  useLayoutEffect(() => {
    readViewport();
  }, [readViewport]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(() => readViewport());
    ro.observe(el);
    return () => ro.disconnect();
  }, [readViewport]);

  // Reveal: scroll only as far as needed to show the target cell.
  useEffect(() => {
    const el = scrollRef.current;
    if (!reveal || !el) return;
    const { row, col } = reveal.pos;
    const top = HEADER_HEIGHT + row * ROW_HEIGHT;
    const left = ROW_HEADER_WIDTH + (offsets[col] ?? 0);
    const width = colWidths[col] ?? 96;
    // A detached or hidden grid reports 0 for its size; fall back to the default viewport.
    const viewH = el.clientHeight || DEFAULT_VIEWPORT.height;
    const viewW = el.clientWidth || DEFAULT_VIEWPORT.width;
    if (top - HEADER_HEIGHT < el.scrollTop) el.scrollTop = Math.max(0, top - HEADER_HEIGHT);
    else if (top + ROW_HEIGHT > el.scrollTop + viewH)
      el.scrollTop = top + ROW_HEIGHT - viewH;
    if (left - ROW_HEADER_WIDTH < el.scrollLeft)
      el.scrollLeft = Math.max(0, left - ROW_HEADER_WIDTH);
    else if (left + width > el.scrollLeft + viewW) el.scrollLeft = left + width - viewW;
    readViewport();
    // Only a new reveal request moves the viewport; the user's own scrolling is left alone.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal?.nonce]);

  const onDragEndRef = useRef(props.onDragEnd);
  onDragEndRef.current = props.onDragEnd;
  useEffect(() => {
    const stop = () => {
      if (dragging.current) {
        dragging.current = false;
        onDragEndRef.current();
      }
    };
    window.addEventListener("mouseup", stop);
    return () => window.removeEventListener("mouseup", stop);
  }, []);

  const rowRange = visibleRowRange(rowCount, viewport.top, viewport.height - HEADER_HEIGHT);
  const colRange = visibleRange(offsets, viewport.left, viewport.width - ROW_HEADER_WIDTH);
  const box = selectionBox(selection);

  const rows: number[] = [];
  for (let r = rowRange.first; r <= rowRange.last; r++) {
    if (frozenTopRow && r === 0) continue;
    rows.push(r);
  }
  const cols: number[] = [];
  for (let c = colRange.first; c <= colRange.last; c++) cols.push(c);

  const startDrag = (e: ReactMouseEvent<HTMLDivElement>, pos: Pos) => {
    if (e.button !== 0) return;
    dragging.current = true;
    props.onSelect(pos, e.shiftKey);
  };

  const onResizeStart = (e: ReactPointerEvent<HTMLDivElement>, col: number) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = colWidths[col] ?? 96;
    const move = (ev: PointerEvent) =>
      props.onResizeColumn(col, clampColWidth(startW + (ev.clientX - startX)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const cellClasses = (cell: SheetGridCell, r: number, c: number, extra = "") => {
    const focused = selection.focus.row === r && selection.focus.col === c;
    const inRange = r >= box.r1 && r <= box.r2 && c >= box.c1 && c <= box.c2;
    const isEditing = editing !== null && editing.row === r && editing.col === c;
    return [
      "sheet-cell",
      extra,
      inRange ? "sheet-cell--range" : "",
      focused ? "sheet-cell--focus" : "",
      isEditing ? "sheet-cell--editing" : "",
      cell.isNumber ? "sheet-cell--num" : "",
      cell.isError ? "sheet-cell--error" : "",
    ]
      .filter(Boolean)
      .join(" ");
  };

  const frozenTop = viewport.top + HEADER_HEIGHT;

  return (
    <div
      ref={scrollRef}
      className="sheet-grid"
      role="grid"
      aria-label={ariaLabel}
      aria-rowcount={rowCount + 1}
      aria-colcount={colCount + 1}
      tabIndex={0}
      onScroll={readViewport}
      onKeyDown={props.onKeyDown}
      onPaste={props.onPaste}
      onCopy={props.onCopy}
      onCut={props.onCut}
    >
      <div
        className="sheet-grid__canvas"
        style={{ width: ROW_HEADER_WIDTH + totalWidth, height: canvasHeight }}
      >
        <div
          className="sheet-grid__corner"
          style={{
            top: viewport.top,
            left: viewport.left,
            width: ROW_HEADER_WIDTH,
            height: HEADER_HEIGHT,
          }}
          aria-hidden="true"
        />
        {cols.map((c) => {
          const inRange = c >= box.c1 && c <= box.c2;
          return (
            <div
              key={`h${c}`}
              role="columnheader"
              aria-colindex={c + 2}
              className={`sheet-grid__colhdr${inRange ? " sheet-grid__colhdr--active" : ""}`}
              style={{
                top: viewport.top,
                left: ROW_HEADER_WIDTH + (offsets[c] ?? 0),
                width: colWidths[c] ?? 96,
                height: HEADER_HEIGHT,
              }}
            >
              {colToLetters(c)}
              <div
                className="sheet-grid__resize"
                aria-hidden="true"
                onPointerDown={(e) => onResizeStart(e, c)}
              />
            </div>
          );
        })}

        {rows.map((r) => {
          const inRange = r >= box.r1 && r <= box.r2;
          return (
            <div
              key={`r${r}`}
              role="rowheader"
              aria-rowindex={r + 2}
              className={`sheet-grid__rowhdr${inRange ? " sheet-grid__rowhdr--active" : ""}`}
              style={{
                left: viewport.left,
                top: HEADER_HEIGHT + r * ROW_HEIGHT,
                width: ROW_HEADER_WIDTH,
                height: ROW_HEIGHT,
              }}
            >
              {r + 1}
            </div>
          );
        })}

        {rows.flatMap((r) =>
          cols.map((c) => {
            const cell = cellAt(r, c);
            const isEditing = editing !== null && editing.row === r && editing.col === c;
            return (
              <div
                key={`${r}:${c}`}
                role="gridcell"
                aria-rowindex={r + 2}
                aria-colindex={c + 2}
                aria-selected={r >= box.r1 && r <= box.r2 && c >= box.c1 && c <= box.c2}
                data-a1={toA1(r, c)}
                className={cellClasses(cell, r, c)}
                style={{
                  left: ROW_HEADER_WIDTH + (offsets[c] ?? 0),
                  top: HEADER_HEIGHT + r * ROW_HEIGHT,
                  width: colWidths[c] ?? 96,
                  height: ROW_HEIGHT,
                }}
                onMouseDown={(e) => startDrag(e, { row: r, col: c })}
                onMouseEnter={(e) => {
                  if (dragging.current && e.buttons === 1)
                    props.onDragTo({ row: r, col: c });
                }}
                onDoubleClick={() => props.onStartEdit({ row: r, col: c })}
                onContextMenu={(e) => {
                  e.preventDefault();
                  props.onContextMenu?.({ row: r, col: c }, e.clientX, e.clientY);
                }}
              >
                {isEditing && editing ? editing.text : cell.text}
              </div>
            );
          }),
        )}

        {frozenTopRow && colRange.last >= 0 ? (
          <div
            className="sheet-grid__frozen"
            style={{
              top: frozenTop,
              width: ROW_HEADER_WIDTH + totalWidth,
              height: ROW_HEIGHT,
            }}
          >
            {cols.map((c) => {
              const cell = cellAt(0, c);
              return (
                <div
                  key={`f${c}`}
                  className={cellClasses(cell, 0, c, "sheet-cell--frozen")}
                  style={{
                    left: ROW_HEADER_WIDTH + (offsets[c] ?? 0),
                    top: 0,
                    width: colWidths[c] ?? 96,
                    height: ROW_HEIGHT,
                  }}
                  onMouseDown={(e) => startDrag(e, { row: 0, col: c })}
                  onDoubleClick={() => props.onStartEdit({ row: 0, col: c })}
                >
                  {editing && editing.row === 0 && editing.col === c
                    ? editing.text
                    : cell.text}
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
}
