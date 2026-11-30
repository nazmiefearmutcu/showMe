/**
 * MKT — user-built market board.
 *
 * Named symbol panels in three resizable columns. Column splitters divide the
 * columns and row splitters divide the panels inside each column; both drag with
 * the pointer and move with the arrow keys when focused. Sizes and placement
 * persist in the browser. Quotes stream per symbol through the live quote hook,
 * so each panel shows its own transport state, last-good snapshot age and the
 * source of every price. A missing price is a gap ("—"), never a zero.
 */
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { Empty, Pane, PaneBody, PaneFooter, PaneHeader, Skeleton } from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { useLiveQuotes, type QuoteView } from "@/lib/market-data";
import { symbolSuggestions } from "@/lib/symbol-suggest";
import {
  describeMktSort,
  moveMktColumn,
  MKT_COLUMN_LABELS,
  MKT_COLUMN_WIDTH_STEP,
  MKT_HIDEABLE_COLUMNS,
  MKT_MAX_COLUMN_WIDTH,
  MKT_MIN_COLUMN_WIDTH,
  mktTableWriter,
  nextSortFor,
  queueMktTableSettings,
  readMktTableSettings,
  resetMktTableSettings,
  resizeMktColumn,
  sortMktRows,
  toggleMktHidden,
  visibleMktColumns,
  type MktHideableColumn,
  type MktSort,
  type MktSortKey,
  type MktTableSettings,
} from "@/lib/mkt-table-settings";
import { applySplitDragDelta } from "@/shell/Workspace";
import {
  addPanel,
  addSymbolToPanel,
  BOARD_COLUMN_COUNT,
  boardSymbols,
  MAX_BOARD_SYMBOLS,
  defaultBoard,
  editPanel,
  MAX_BOARD_PANELS,
  MAX_PANEL_SYMBOLS,
  MAX_PANEL_TITLE,
  normalizeBoardSymbol,
  panelsInColumn,
  readStoredBoard,
  removePanel,
  removeSymbolFromPanel,
  setColumnWeights,
  writeStoredBoard,
  type DefaultPanelSpec,
  type MarketBoard,
  type MarketPanel,
} from "@/lib/market-panels";
import {
  formatSnapshotAge,
  panelView,
  parseSymbolList,
  TRANSPORT_LABEL,
  type PanelView,
} from "@/lib/market-panels-view";
import type { FunctionPaneProps } from "./registry-types";
import "./MKT.css";

interface MktPanelSpec extends DefaultPanelSpec {
  names?: Record<string, string>;
}
interface MktPayload {
  status?: string;
  as_of?: string;
  source?: string;
  panels?: MktPanelSpec[];
}

const COLUMN_LABELS = ["Column 1", "Column 2", "Column 3"];
const KEY_STEP = 0.02;
const AGE_TICK_MS = 5000;

const EDIT_ERRORS: Record<string, string> = {
  limit: `A panel holds at most ${MAX_PANEL_SYMBOLS} symbols, and the board at most ${MAX_BOARD_PANELS} panels.`,
  board_limit: `The board watches at most ${MAX_BOARD_SYMBOLS} distinct symbols. Remove one before adding another.`,
  invalid: "That is not a valid ticker. Use letters, digits and . - = ^ : / (max 20).",
  duplicate: "That symbol is already on this panel.",
  missing: "That panel no longer exists.",
  empty_title: `Give the panel a title (up to ${MAX_PANEL_TITLE} characters).`,
};

/**
 * Pointer drag on a splitter. Reports the fraction of the measured element's size
 * moved since the press; `onEnd` runs once on release.
 */
function beginSplitDrag(
  event: ReactPointerEvent<HTMLElement>,
  axis: "x" | "y",
  measured: HTMLElement | null,
  onMove: (fraction: number) => void,
  onEnd: () => void,
): void {
  if (!measured || event.button !== 0) return;
  const rect = measured.getBoundingClientRect();
  const size = axis === "x" ? rect.width : rect.height;
  if (!(size > 0)) return;
  event.preventDefault();
  const origin = axis === "x" ? event.clientX : event.clientY;
  const move = (ev: PointerEvent) =>
    onMove(((axis === "x" ? ev.clientX : ev.clientY) - origin) / size);
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    onEnd();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
}

function formatPrice(value: number | null): string {
  if (value == null) return "—";
  return value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** A change that rounds to 0.00 is shown flat: never "+0.00%" or "−0.00%". */
function roundedChange(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

export function formatChange(value: number | null): string {
  if (value == null) return "—";
  const shown = roundedChange(value);
  const sign = shown > 0 ? "+" : shown < 0 ? "−" : "";
  return `${sign}${Math.abs(shown).toFixed(2)}%`;
}

export function changeTone(value: number | null): string {
  if (value == null) return "mkt-flat";
  const shown = roundedChange(value);
  if (shown === 0) return "mkt-flat";
  return shown > 0 ? "mkt-up" : "mkt-down";
}

function moveToColumn(board: MarketBoard, id: string, column: number): MarketBoard {
  return {
    ...board,
    panels: board.panels.map((p) => (p.id === id ? { ...p, column } : p)),
  };
}

export function MKTPane(_props: FunctionPaneProps) {
  const defaultsFn = useFunction<MktPayload>({ code: "MKT", params: { view: "defaults" } });
  const payload = defaultsFn.data?.data;
  const defaults = useMemo<DefaultPanelSpec[]>(
    () =>
      (payload?.panels ?? []).map((p) => ({
        id: p.id,
        title: p.title,
        symbols: p.symbols,
        column: p.column,
      })),
    [payload],
  );
  const names = useMemo(() => {
    const out: Record<string, string> = {};
    for (const p of payload?.panels ?? []) Object.assign(out, p.names ?? {});
    return out;
  }, [payload]);

  // The stored board wins; before any edit the board is the server's default catalogue.
  const [stored, setStored] = useState<MarketBoard | null>(() => readStoredBoard());
  const board: MarketBoard | null =
    stored ?? (defaults.length ? defaultBoard(defaults) : null);

  /** Preview a change (splitter drags) without saving it. */
  const preview = useCallback((next: MarketBoard) => setStored(next), []);
  /** Commit a change: update the view and persist it. */
  const commit = useCallback((next: MarketBoard) => {
    setStored(next);
    writeStoredBoard(next);
  }, []);

  const symbols = useMemo(() => (board ? boardSymbols(board) : []), [board]);
  const quotes = useLiveQuotes(symbols) as Record<string, QuoteView | undefined>;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), AGE_TICK_MS);
    return () => window.clearInterval(id);
  }, []);

  const boardEl = useRef<HTMLDivElement | null>(null);
  const [editor, setEditor] = useState<
    { mode: "add" } | { mode: "edit"; id: string } | null
  >(null);
  const [resetArmed, setResetArmed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Table sort and hidden columns: shared by every panel table, persisted through the debounced writer.
  const [table, setTable] = useState<MktTableSettings>(() => readMktTableSettings());
  // The latest settings, so a drag that fires many updates always builds on the newest value.
  const tableRef = useRef<MktTableSettings>(table);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const applyTable = useCallback((next: MktTableSettings) => {
    tableRef.current = next;
    setTable(next);
  }, []);
  const updateTable = useCallback(
    (next: MktTableSettings) => {
      applyTable(next);
      queueMktTableSettings(next);
    },
    [applyTable],
  );
  const resizeColumn = useCallback(
    (column: MktSortKey, width: number) =>
      updateTable(resizeMktColumn(tableRef.current, column, width)),
    [updateTable],
  );
  const moveColumn = useCallback(
    (column: MktSortKey, step: -1 | 1) =>
      updateTable(moveMktColumn(tableRef.current, column, step)),
    [updateTable],
  );
  useEffect(() => () => mktTableWriter.flush(), []);

  const closeEditor = () => {
    setEditor(null);
    setNotice(null);
  };
  const fail = (error: string) =>
    setNotice(EDIT_ERRORS[error] ?? "That change was not saved.");

  if (!board) {
    return (
      <Pane>
        <PaneHeader code="MKT" title="Market Board" subtitle="Your panels, three columns" />
        <PaneBody>
          {defaultsFn.state === "error" ? (
            <Empty
              title="Default panels unavailable"
              body={
                defaultsFn.error?.message ||
                "The board catalogue could not be loaded. Reopen the pane to retry."
              }
            />
          ) : (
            <Skeleton height={320} />
          )}
        </PaneBody>
      </Pane>
    );
  }

  const totalPanels = board.panels.length;
  const visibleColumns = visibleMktColumns(table);
  const sortLabel = describeMktSort(table.sort);
  const sourceLabel = payload?.source ?? "keyless quote service";
  const asOf = payload?.as_of ? new Date(payload.as_of).toLocaleTimeString() : null;
  const current = (): MarketBoard => stored ?? board;

  return (
    <Pane>
      <PaneHeader
        code="MKT"
        title="Market Board"
        subtitle={`${totalPanels} panel${totalPanels === 1 ? "" : "s"} · ${symbols.length} symbols`}
        trailing={
          <div className="mkt-toolbar">
            <button
              type="button"
              className="mkt-btn mkt-btn--ghost"
              aria-expanded={columnsOpen}
              aria-controls={columnsOpen ? "mkt-columns-menu" : undefined}
              onClick={() => setColumnsOpen((open) => !open)}
            >
              Columns
            </button>
            <button
              type="button"
              className="mkt-btn"
              disabled={totalPanels >= MAX_BOARD_PANELS}
              aria-expanded={editor?.mode === "add"}
              onClick={() => {
                setEditor(editor?.mode === "add" ? null : { mode: "add" });
                setNotice(null);
              }}
            >
              + Panel
            </button>
            <button
              type="button"
              className="mkt-btn mkt-btn--ghost"
              disabled={defaults.length === 0}
              onClick={() => {
                if (!resetArmed) {
                  setResetArmed(true);
                  return;
                }
                setResetArmed(false);
                commit(defaultBoard(defaults));
                closeEditor();
              }}
              onBlur={() => setResetArmed(false)}
            >
              {resetArmed ? "Confirm reset" : "Reset layout"}
            </button>
          </div>
        }
      />
      <PaneBody>
        <div className="mkt-source" role="note">
          <span>
            Source: {sourceLabel}
            {asOf ? ` · catalogue as of ${asOf}` : ""}
          </span>
          <span className="mkt-muted">
            Quotes stream per panel. A missing price shows as —.
          </span>
        </div>

        {editor?.mode === "add" && (
          <PanelEditor
            heading="New panel"
            initialTitle=""
            initialColumn={0}
            initialSymbols=""
            submitLabel="Add panel"
            onCancel={closeEditor}
            onSubmit={(title, column, raw) => {
              const parsed = parseSymbolList(raw, normalizeBoardSymbol);
              const edit = addPanel(board, { title, column, symbols: parsed.symbols });
              if (edit.error) {
                fail(edit.error);
                return;
              }
              commit(edit.board);
              closeEditor();
              if (parsed.rejected.length)
                setNotice(`Added. Skipped invalid: ${parsed.rejected.join(", ")}.`);
            }}
          />
        )}
        {columnsOpen && (
          <ColumnsMenu
            table={table}
            onToggle={(column) => updateTable(toggleMktHidden(table, column))}
            onMove={moveColumn}
            onBoardOrder={() => updateTable({ ...table, sort: null })}
            onReset={() => applyTable(resetMktTableSettings())}
          />
        )}
        {notice && (
          <div className="mkt-notice" role="status">
            {notice}
          </div>
        )}

        {totalPanels === 0 ? (
          <Empty
            title="The board is empty"
            body="Add a panel to start, or reset the layout to the default baskets and world-index regions."
          />
        ) : (
          <div className="mkt-board" ref={boardEl} data-testid="mkt-board">
            {Array.from({ length: BOARD_COLUMN_COUNT }, (_, column) => {
              const columnPanels = panelsInColumn(board, column);
              return (
                <Fragment key={column}>
                  {column > 0 && (
                    <Splitter<MarketBoard>
                      axis="x"
                      label={`Resize ${COLUMN_LABELS[column - 1]} and ${COLUMN_LABELS[column]}`}
                      value={board.columnSizes[column - 1]}
                      className="mkt-splitter mkt-splitter--x"
                      measure={() => boardEl.current}
                      snapshot={current}
                      next={(origin, fraction) => ({
                        ...origin,
                        columnSizes: applySplitDragDelta(
                          origin.columnSizes,
                          column - 1,
                          fraction,
                        ),
                      })}
                      preview={preview}
                      commit={commit}
                    />
                  )}
                  <section
                    className="mkt-column"
                    aria-label={COLUMN_LABELS[column]}
                    data-column={column}
                    style={{ flex: `${board.columnSizes[column]} 1 0` }}
                  >
                    {columnPanels.length === 0 && (
                      <div className="mkt-muted mkt-column-empty">
                        No panels in this column.
                      </div>
                    )}
                    {columnPanels.map((panel, index) => (
                      <Fragment key={panel.id}>
                        <PanelBlock
                          panel={panel}
                          view={panelView(panel, quotes, names, now)}
                          names={names}
                          editing={editor?.mode === "edit" && editor.id === panel.id}
                          onToggleEdit={() => {
                            setEditor(
                              editor?.mode === "edit" && editor.id === panel.id
                                ? null
                                : { mode: "edit", id: panel.id },
                            );
                            setNotice(null);
                          }}
                          onCloseEdit={closeEditor}
                          onSave={(title, nextColumn, raw) => {
                            const parsed = parseSymbolList(raw, normalizeBoardSymbol);
                            const edit = editPanel(board, panel.id, {
                              title,
                              symbols: parsed.symbols,
                            });
                            if (edit.error) {
                              fail(edit.error);
                              return;
                            }
                            commit(
                              nextColumn === panel.column
                                ? edit.board
                                : moveToColumn(edit.board, panel.id, nextColumn),
                            );
                            closeEditor();
                            if (parsed.rejected.length)
                              setNotice(
                                `Saved. Skipped invalid: ${parsed.rejected.join(", ")}.`,
                              );
                          }}
                          onRemove={() => {
                            commit(removePanel(board, panel.id).board);
                            closeEditor();
                          }}
                          onAddSymbol={(raw) => {
                            const edit = addSymbolToPanel(board, panel.id, raw);
                            if (edit.error) {
                              fail(edit.error);
                              return;
                            }
                            commit(edit.board);
                            setNotice(null);
                          }}
                          onRemoveSymbol={(symbol) =>
                            commit(removeSymbolFromPanel(board, panel.id, symbol).board)
                          }
                          columns={visibleColumns}
                          sort={table.sort}
                          widths={table.widths}
                          onHeaderSort={(key) =>
                            updateTable({ ...table, sort: nextSortFor(table.sort, key) })
                          }
                          onColumnResize={resizeColumn}
                          onOpenColumns={() => setColumnsOpen(true)}
                        />
                        {index < columnPanels.length - 1 && (
                          <Splitter<{ board: MarketBoard; weights: number[] }>
                            axis="y"
                            label={`Resize ${panel.title} and ${columnPanels[index + 1].title}`}
                            value={panel.weight}
                            className="mkt-splitter mkt-splitter--y"
                            measure={(handle) => handle.parentElement}
                            snapshot={() => ({
                              board: current(),
                              weights: panelsInColumn(current(), column).map(
                                (p) => p.weight,
                              ),
                            })}
                            next={(origin, fraction) =>
                              setColumnWeights(
                                origin.board,
                                column,
                                applySplitDragDelta(origin.weights, index, fraction),
                              )
                            }
                            preview={preview}
                            commit={commit}
                          />
                        )}
                      </Fragment>
                    ))}
                  </section>
                </Fragment>
              );
            })}
          </div>
        )}
      </PaneBody>
      <PaneFooter>
        <span>Quotes: {sourceLabel}</span>
        <span>
          {table.sort ? `Sorted by ${sortLabel}, gaps last` : "Board order"} ·{" "}
          {board.panels.reduce((n, p) => n + p.symbols.length, 0)} symbol slots · layout saved
          in this browser
        </span>
      </PaneFooter>
    </Pane>
  );
}

/**
 * A splitter between two neighbours. `snapshot` captures the origin at press time
 * and `next` is pure, so a drag never compounds. Dragging previews the layout;
 * release (or one arrow-key press) commits it to storage.
 */
function Splitter<T>(props: {
  axis: "x" | "y";
  label: string;
  value: number;
  measure: (handle: HTMLElement) => HTMLElement | null;
  snapshot: () => T;
  next: (start: T, fraction: number) => MarketBoard;
  preview: (next: MarketBoard) => void;
  commit: (next: MarketBoard) => void;
  className: string;
}) {
  const { axis, label, value, measure, snapshot, next, preview, commit, className } = props;
  const startRef = useRef<T | null>(null);
  const lastRef = useRef<MarketBoard | null>(null);
  const begin = () => {
    startRef.current = snapshot();
    lastRef.current = null;
  };
  const move = (fraction: number) => {
    if (startRef.current === null) return;
    const board = next(startRef.current, fraction);
    lastRef.current = board;
    preview(board);
  };
  const finish = () => {
    if (lastRef.current) commit(lastRef.current);
    startRef.current = null;
    lastRef.current = null;
  };
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const forward = axis === "x" ? "ArrowRight" : "ArrowDown";
    const backward = axis === "x" ? "ArrowLeft" : "ArrowUp";
    const dir = event.key === forward ? 1 : event.key === backward ? -1 : 0;
    if (!dir) return;
    event.preventDefault();
    begin();
    move(dir * KEY_STEP);
    finish();
  };
  return (
    <div
      role="separator"
      aria-orientation={axis === "x" ? "vertical" : "horizontal"}
      aria-label={label}
      aria-valuenow={Math.round(value * 100)}
      aria-valuemin={0}
      aria-valuemax={100}
      tabIndex={0}
      className={className}
      data-splitter={axis === "x" ? "column" : "row"}
      onKeyDown={onKey}
      onPointerDown={(e) => {
        begin();
        beginSplitDrag(e, axis, measure(e.currentTarget), move, finish);
      }}
    />
  );
}

interface PanelBlockProps {
  panel: MarketPanel;
  view: PanelView;
  names: Record<string, string>;
  editing: boolean;
  onToggleEdit: () => void;
  onCloseEdit: () => void;
  onSave: (title: string, column: number, rawSymbols: string) => void;
  onRemove: () => void;
  onAddSymbol: (raw: string) => void;
  onRemoveSymbol: (symbol: string) => void;
  /** Columns that show, in table order (from the board-wide table settings). */
  columns: MktSortKey[];
  /** The board-wide sort, or null for board order. */
  sort: MktSort | null;
  onHeaderSort: (key: MktSortKey) => void;
  /** Saved column widths in pixels; a column without one sizes to its content. */
  widths: Partial<Record<MktSortKey, number>>;
  onColumnResize: (key: MktSortKey, width: number) => void;
  /** Right-click on a header opens the Columns menu. */
  onOpenColumns: () => void;
}

/** Plain-language state of one header for assistive tech. */
function ariaSortFor(sort: MktSort | null, key: MktSortKey): "ascending" | "descending" | "none" {
  if (!sort || sort.key !== key) return "none";
  return sort.dir;
}

/**
 * Drag edge between two headers. Pointer drag sets the column width in pixels;
 * the arrow keys step it when the handle has focus. Both are clamped to the allowed range.
 */
function ColumnResizeHandle(props: {
  label: string;
  widthPx: number | undefined;
  onResize: (width: number) => void;
}) {
  const { label, widthPx, onResize } = props;
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);
  const measure = (el: HTMLElement): number =>
    el.closest("th")?.getBoundingClientRect().width ?? MKT_MIN_COLUMN_WIDTH;
  return (
    <span
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={`Resize ${label} column`}
      aria-valuemin={MKT_MIN_COLUMN_WIDTH}
      aria-valuemax={MKT_MAX_COLUMN_WIDTH}
      aria-valuenow={widthPx === undefined ? undefined : Math.round(widthPx)}
      className="mkt-colresize"
      title="Drag, or use the left and right arrow keys, to resize"
      onPointerDown={(e) => {
        // Only the primary button drags; a right-click opens the header menu instead.
        if (e.button !== 0) return;
        drag.current = { startX: e.clientX, startWidth: measure(e.currentTarget) };
        if (typeof e.currentTarget.setPointerCapture === "function") {
          e.currentTarget.setPointerCapture(e.pointerId);
        }
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (d) onResize(d.startWidth + (e.clientX - d.startX));
      }}
      onPointerUp={() => {
        drag.current = null;
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onKeyDown={(e: KeyboardEvent<HTMLSpanElement>) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const base = widthPx ?? measure(e.currentTarget);
        onResize(base + (e.key === "ArrowRight" ? MKT_COLUMN_WIDTH_STEP : -MKT_COLUMN_WIDTH_STEP));
      }}
    />
  );
}

function PanelBlock(props: PanelBlockProps) {
  const { panel, view, editing, columns, sort } = props;
  const sortedRows = useMemo(() => sortMktRows(view.rows, sort), [view.rows, sort]);
  const [draft, setDraft] = useState("");
  const [armed, setArmed] = useState(false);
  const suggestions = useMemo(
    () => symbolSuggestions(draft, undefined, []).slice(0, 8),
    [draft],
  );
  const tone =
    view.transport === "live"
      ? "mkt-live"
      : view.transport === "offline"
        ? "mkt-offline"
        : view.transport === "stale" || view.transport === "partial"
          ? "mkt-stale"
          : "mkt-idle";

  return (
    <article
      className="mkt-panel"
      style={{ flex: `${panel.weight} 1 0` }}
      aria-labelledby={`${panel.id}-title`}
      data-panel={panel.id}
    >
      <header className="mkt-panel__head">
        <h3 id={`${panel.id}-title`}>{panel.title}</h3>
        <span className={`mkt-state ${tone}`} data-transport={view.transport}>
          {TRANSPORT_LABEL[view.transport]}
        </span>
        <span className="mkt-age" title="Age of the oldest priced quote on this panel">
          {formatSnapshotAge(view.snapshotAgeMs)}
        </span>
        <button
          type="button"
          className="mkt-btn mkt-btn--ghost"
          aria-expanded={editing}
          onClick={props.onToggleEdit}
        >
          {editing ? "Close" : "Edit"}
        </button>
      </header>

      {editing && (
        <PanelEditor
          heading="Edit panel"
          initialTitle={panel.title}
          initialColumn={panel.column}
          initialSymbols={panel.symbols.join(", ")}
          submitLabel="Save panel"
          onCancel={props.onCloseEdit}
          onSubmit={props.onSave}
          extra={
            <button
              type="button"
              className="mkt-btn mkt-btn--danger"
              onClick={() => {
                if (!armed) {
                  setArmed(true);
                  return;
                }
                props.onRemove();
              }}
              onBlur={() => setArmed(false)}
            >
              {armed ? "Confirm remove" : "Remove panel"}
            </button>
          }
        />
      )}

      {view.rows.length === 0 ? (
        <div className="mkt-muted">No symbols on this panel yet.</div>
      ) : (
        <table className="mkt-table" data-sort={sort ? `${sort.key}:${sort.dir}` : "board"}>
          <thead
            onContextMenu={(e) => {
              e.preventDefault();
              props.onOpenColumns();
            }}
          >
            <tr>
              {columns.map((key) => {
                const numeric = key === "last" || key === "chg";
                const mark =
                  sort && sort.key === key ? (sort.dir === "ascending" ? "▲" : "▼") : "";
                const widthPx = props.widths[key];
                return (
                  <th
                    key={key}
                    scope="col"
                    className={numeric ? "mkt-num" : undefined}
                    aria-sort={ariaSortFor(sort, key)}
                    style={widthPx === undefined ? undefined : { width: `${widthPx}px` }}
                    data-column={key}
                  >
                    <button
                      type="button"
                      className="mkt-sort"
                      onClick={() => props.onHeaderSort(key)}
                      title={`Sort by ${MKT_COLUMN_LABELS[key]}`}
                    >
                      {MKT_COLUMN_LABELS[key]}
                      <span aria-hidden="true" className="mkt-sort__mark">
                        {mark}
                      </span>
                    </button>
                    <ColumnResizeHandle
                      label={MKT_COLUMN_LABELS[key]}
                      widthPx={widthPx}
                      onResize={(width) => props.onColumnResize(key, width)}
                    />
                  </th>
                );
              })}
              <th scope="col">
                <span className="mkt-sr">Remove</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {sortedRows.map((row) => (
              <tr key={row.symbol} data-symbol={row.symbol}>
                {columns.map((key) => {
                  if (key === "symbol") {
                    return (
                      <td key={key} className="mkt-sym">
                        {row.symbol}
                      </td>
                    );
                  }
                  if (key === "name") {
                    return (
                      <td key={key} className="mkt-name">
                        {props.names[row.symbol] ?? row.name}
                      </td>
                    );
                  }
                  if (key === "last") {
                    return (
                      <td
                        key={key}
                        className="mkt-num"
                        data-gap={row.price == null ? "true" : undefined}
                      >
                        {formatPrice(row.price)}
                      </td>
                    );
                  }
                  return (
                    <td key={key} className={`mkt-num ${changeTone(row.changePct)}`}>
                      {formatChange(row.changePct)}
                    </td>
                  );
                })}
                <td>
                  <button
                    type="button"
                    className="mkt-btn mkt-btn--ghost mkt-btn--tiny"
                    aria-label={`Remove ${row.symbol} from ${panel.title}`}
                    onClick={() => props.onRemoveSymbol(row.symbol)}
                  >
                    ×
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <form
        className="mkt-add-symbol"
        onSubmit={(e) => {
          e.preventDefault();
          if (!draft.trim()) return;
          props.onAddSymbol(draft);
          setDraft("");
        }}
      >
        <label className="mkt-sr" htmlFor={`${panel.id}-add`}>
          Add a symbol to {panel.title}
        </label>
        <input
          id={`${panel.id}-add`}
          list={`${panel.id}-suggest`}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Add symbol"
          maxLength={20}
          autoComplete="off"
        />
        <datalist id={`${panel.id}-suggest`}>
          {suggestions.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
        <button type="submit" className="mkt-btn mkt-btn--ghost">
          Add
        </button>
      </form>

      <footer className="mkt-panel__foot">
        <span>
          {view.sources.length
            ? `Source: ${view.sources.join(", ")}`
            : "Source: awaiting first quote"}
        </span>
        <span>
          {view.pricedCount}/{panel.symbols.length} priced
        </span>
      </footer>
    </article>
  );
}

/** Inline editor shared by new and existing panels. It opens in place: nothing pops up. */
function PanelEditor({
  heading,
  initialTitle,
  initialColumn,
  initialSymbols,
  submitLabel,
  onCancel,
  onSubmit,
  extra,
}: {
  heading: string;
  initialTitle: string;
  initialColumn: number;
  initialSymbols: string;
  submitLabel: string;
  onCancel: () => void;
  onSubmit: (title: string, column: number, rawSymbols: string) => void;
  extra?: ReactNode;
}) {
  const [title, setTitle] = useState(initialTitle);
  const [column, setColumn] = useState(initialColumn);
  const [symbols, setSymbols] = useState(initialSymbols);
  return (
    <form
      className="mkt-editor"
      aria-label={heading}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(title, column, symbols);
      }}
    >
      <strong className="mkt-editor__heading">{heading}</strong>
      <label className="mkt-field">
        <span>Title</span>
        <input
          value={title}
          maxLength={MAX_PANEL_TITLE}
          onChange={(e) => setTitle(e.target.value)}
          required
        />
      </label>
      <label className="mkt-field">
        <span>Column</span>
        <select value={column} onChange={(e) => setColumn(Number(e.target.value))}>
          {COLUMN_LABELS.map((label, i) => (
            <option key={label} value={i}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label className="mkt-field">
        <span>Symbols (comma separated)</span>
        <input value={symbols} onChange={(e) => setSymbols(e.target.value)} />
      </label>
      <div className="mkt-editor__actions">
        <button type="submit" className="mkt-btn">
          {submitLabel}
        </button>
        <button type="button" className="mkt-btn mkt-btn--ghost" onClick={onCancel}>
          Cancel
        </button>
        {extra}
      </div>
    </form>
  );
}

/**
 * Table settings menu. Opens in place, like the panel editor: one checkbox per
 * hideable column, a board-order action and a reset that restores the default sort
 * and columns. Changes persist through the debounced writer.
 */
function ColumnsMenu({
  table,
  onToggle,
  onMove,
  onBoardOrder,
  onReset,
}: {
  table: MktTableSettings;
  onToggle: (column: MktHideableColumn) => void;
  onMove: (column: MktSortKey, step: -1 | 1) => void;
  onBoardOrder: () => void;
  onReset: () => void;
}) {
  const order = table.order;
  return (
    <section
      id="mkt-columns-menu"
      className="mkt-colmenu"
      aria-label="Table columns and sort"
    >
      <strong className="mkt-editor__heading">Table columns</strong>
      <ol className="mkt-colmenu__items" aria-label="Column order and visibility">
        {order.map((column) => {
          const label = MKT_COLUMN_LABELS[column];
          const hideable = (MKT_HIDEABLE_COLUMNS as readonly string[]).includes(column);
          return (
            <li key={column} className="mkt-colmenu__item" data-column={column}>
              {hideable ? (
                <label className="mkt-colmenu__toggle">
                  <input
                    type="checkbox"
                    checked={!table.hidden.includes(column as MktHideableColumn)}
                    onChange={() => onToggle(column as MktHideableColumn)}
                  />
                  <span>{label}</span>
                </label>
              ) : (
                <span className="mkt-colmenu__toggle">
                  <span>{label}</span>
                  <span className="mkt-muted"> always shown</span>
                </span>
              )}
              <span className="mkt-colmenu__move">
                <button
                  type="button"
                  className="mkt-btn mkt-btn--ghost mkt-btn--tiny"
                  aria-label={`Move ${label} left`}
                  disabled={moveMktColumn(table, column, -1) === table}
                  onClick={() => onMove(column, -1)}
                >
                  ◀
                </button>
                <button
                  type="button"
                  className="mkt-btn mkt-btn--ghost mkt-btn--tiny"
                  aria-label={`Move ${label} right`}
                  disabled={moveMktColumn(table, column, 1) === table}
                  onClick={() => onMove(column, 1)}
                >
                  ▶
                </button>
              </span>
            </li>
          );
        })}
      </ol>
      <div className="mkt-editor__actions">
        <span className="mkt-muted">Sort: {describeMktSort(table.sort)}</span>
        <button
          type="button"
          className="mkt-btn mkt-btn--ghost"
          disabled={table.sort === null}
          onClick={onBoardOrder}
        >
          Board order
        </button>
        <button
          type="button"
          className="mkt-btn mkt-btn--ghost"
          title="Restores the default sort, column order, widths and visible columns"
          onClick={onReset}
        >
          Reset columns
        </button>
      </div>
      <p className="mkt-muted mkt-colmenu__hint">
        Drag a header edge to resize a column. Right-click a header to open this menu.
      </p>
    </section>
  );
}

export default MKTPane;
