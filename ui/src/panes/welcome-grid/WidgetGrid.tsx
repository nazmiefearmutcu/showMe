/**
 * Free-form 12-column widget grid for the home dashboard.
 *
 * View mode renders widgets in place. Customize mode adds drag (header),
 * corner resize, remove, the widget picker and the template gallery. Arrow
 * keys move the focused widget one cell; Shift+arrow resizes it. Layouts are
 * saved per viewer scope in localStorage (see layout-store.ts).
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import {
  GRID_COLS,
  addWidget,
  itemRect,
  layoutRows,
  moveByKeys,
  moveItem,
  pixelDeltaToCells,
  removeWidget,
  resizeItem,
  type ArrowKey,
  type GridItem,
  type GridLayout,
} from "./layout-math";
import { loadLayout, resetLayout, saveLayout } from "./layout-store";
import { GRID_TEMPLATES, layoutFromTemplate, type GridTemplate } from "./templates";
import { WIDGET_KINDS, nextInstanceId, widgetDef } from "./widget-registry";
import { useHomeRefreshEpoch } from "./home-refresh";
import { PaneErrorBoundary } from "@/shell/PaneErrorBoundary";
import "./WidgetGrid.css";

const ROW_HEIGHT = 44;
const GAP = 8;
const ARROW_KEYS: readonly string[] = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];
/** Phones: twelve columns are too narrow to read, so widgets stack in layout order. */
export const NARROW_QUERY = "(max-width: 640px)";

function matchesNarrow(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(NARROW_QUERY).matches;
}

/** True while the viewport is phone width. Tracks changes; false when matchMedia is missing. */
export function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(matchesNarrow);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return undefined;
    }
    const mql = window.matchMedia(NARROW_QUERY);
    const onChange = (): void => setNarrow(mql.matches);
    onChange();
    mql.addEventListener?.("change", onChange);
    return () => mql.removeEventListener?.("change", onChange);
  }, []);
  return narrow;
}

export interface WidgetGridProps {
  /** Viewer scope for layout persistence (user id, or "local"). */
  scope: string;
  /** Renders the body for a widget kind. Missing bodies render an honest placeholder. */
  renderWidget?: (kind: string, ctx: { refreshEpoch: number }) => ReactNode;
}

type Drag =
  | {
      mode: "move";
      id: string;
      startX: number;
      startY: number;
      originX: number;
      originY: number;
      dx: number;
      dy: number;
    }
  | {
      mode: "resize";
      id: string;
      startX: number;
      startY: number;
      originW: number;
      originH: number;
      dw: number;
      dh: number;
    };

export function WidgetGrid({ scope, renderWidget }: WidgetGridProps) {
  const [layout, setLayout] = useState<GridLayout>(() => loadLayout(scope));
  const [editing, setEditing] = useState(false);
  const narrow = useNarrowViewport();
  // Drag and resize need the twelve-column canvas; on phones the grid is read-only stacked.
  const editable = editing && !narrow;
  // Phone width has no edit surface, so the grid leaves edit mode too (the Done button is hidden there).
  useEffect(() => {
    if (narrow) setEditing(false);
  }, [narrow]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [width, setWidth] = useState(0);
  const [status, setStatus] = useState("");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const refreshEpoch = useHomeRefreshEpoch();

  // Reload when the viewer scope changes.
  useEffect(() => {
    setLayout(loadLayout(scope));
  }, [scope]);

  // Track container width for pixel math.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    const measure = (): void => setWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  const metrics = useMemo(
    () => ({ containerWidth: width, rowHeight: ROW_HEIGHT, gap: GAP }),
    [width],
  );

  const commit = useCallback(
    (next: GridLayout, message?: string) => {
      setLayout(next);
      saveLayout(scope, next);
      if (message) setStatus(message);
    },
    [scope],
  );

  const placedKinds = useMemo(
    () => new Set(layout.items.map((it) => it.kind)),
    [layout.items],
  );
  const placedIds = useMemo(() => new Set(layout.items.map((it) => it.id)), [layout.items]);

  const addKind = (kind: string): void => {
    const def = widgetDef(kind);
    if (!def) return;
    const id = nextInstanceId(kind, placedIds);
    commit(addWidget(layout, kind, id, def), `Added ${def.title}.`);
  };

  const removeItem = (item: GridItem): void => {
    commit(
      removeWidget(layout, item.id),
      `Removed ${widgetDef(item.kind)?.title ?? item.kind}.`,
    );
  };

  const applyTemplate = (template: GridTemplate): void => {
    commit(layoutFromTemplate(template), `Applied template ${template.name}.`);
  };

  const resetAll = (): void => {
    resetLayout(scope);
    setLayout(loadLayout(scope));
    setStatus("Layout reset to the Overview template.");
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>, item: GridItem): void => {
    if (!editable || !ARROW_KEYS.includes(event.key)) return;
    event.preventDefault();
    commit(moveByKeys(layout, item.id, event.key as ArrowKey, event.shiftKey));
  };

  const startDrag = (
    event: PointerEvent<HTMLElement>,
    item: GridItem,
    mode: "move" | "resize",
  ): void => {
    if (!editable || event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.preventDefault();
    setDrag(
      mode === "move"
        ? {
            mode,
            id: item.id,
            startX: event.clientX,
            startY: event.clientY,
            originX: item.x,
            originY: item.y,
            dx: 0,
            dy: 0,
          }
        : {
            mode,
            id: item.id,
            startX: event.clientX,
            startY: event.clientY,
            originW: item.w,
            originH: item.h,
            dw: 0,
            dh: 0,
          },
    );
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (!drag) return;
    const cells = pixelDeltaToCells(
      event.clientX - drag.startX,
      event.clientY - drag.startY,
      metrics,
    );
    if (drag.mode === "move") {
      if (cells.dx !== drag.dx || cells.dy !== drag.dy)
        setDrag({ ...drag, dx: cells.dx, dy: cells.dy });
    } else if (cells.dx !== drag.dw || cells.dy !== drag.dh) {
      setDrag({ ...drag, dw: cells.dx, dh: cells.dy });
    }
  };

  const endDrag = (): void => {
    if (!drag) return;
    if (drag.mode === "move") {
      if (drag.dx !== 0 || drag.dy !== 0) {
        commit(
          moveItem(layout, drag.id, drag.originX + drag.dx, drag.originY + drag.dy),
          "Widget moved.",
        );
      }
    } else if (drag.dw !== 0 || drag.dh !== 0) {
      commit(
        resizeItem(layout, drag.id, drag.originW + drag.dw, drag.originH + drag.dh),
        "Widget resized.",
      );
    }
    setDrag(null);
  };

  const rows = Math.max(1, layoutRows(layout));
  const height = rows * ROW_HEIGHT + (rows - 1) * GAP;
  const pickable = WIDGET_KINDS.filter((d) => !placedKinds.has(d.kind));

  return (
    <section
      className="wx-grid"
      aria-label="Home widgets"
      data-testid="home-grid"
      data-editing={editing ? "true" : "false"}
    >
      <div className="wx-grid__toolbar" role="toolbar" aria-label="Grid controls">
        {narrow ? null : (
          <button
            type="button"
            className="wx-grid__btn"
            aria-pressed={editing}
            onClick={() => setEditing((v) => !v)}
            data-testid="grid-customize"
          >
            {editing ? "Done" : "Customize"}
          </button>
        )}
        {editable ? (
          <>
            <button
              type="button"
              className="wx-grid__btn"
              aria-expanded={pickerOpen}
              onClick={() => setPickerOpen((v) => !v)}
              data-testid="grid-add-toggle"
            >
              Add widget
            </button>
            <button
              type="button"
              className="wx-grid__btn"
              onClick={resetAll}
              data-testid="grid-reset"
            >
              Reset layout
            </button>
          </>
        ) : null}
        <span
          className="wx-grid__status"
          role="status"
          aria-live="polite"
          data-testid="grid-status"
        >
          {status}
        </span>
      </div>

      {editing && pickerOpen ? (
        <div className="wx-grid__picker" data-testid="grid-picker">
          <h3 className="wx-grid__heading">Widgets</h3>
          {pickable.length === 0 ? (
            <p className="wx-grid__muted">Every widget is on the grid.</p>
          ) : (
            <ul className="wx-grid__list">
              {pickable.map((def) => (
                <li key={def.kind} className="wx-grid__list-item">
                  <div>
                    <strong>{def.title}</strong>
                    <span className="wx-grid__muted"> {def.description}</span>
                  </div>
                  <button
                    type="button"
                    className="wx-grid__btn"
                    onClick={() => addKind(def.kind)}
                    aria-label={`Add ${def.title}`}
                    data-testid={`grid-add-${def.kind}`}
                  >
                    Add
                  </button>
                </li>
              ))}
            </ul>
          )}
          <h3 className="wx-grid__heading">Templates</h3>
          <div className="wx-grid__templates">
            {GRID_TEMPLATES.map((t) => (
              <TemplateCard key={t.id} template={t} onApply={() => applyTemplate(t)} />
            ))}
          </div>
        </div>
      ) : null}

      {narrow ? (
        <p className="wx-grid__muted" data-testid="grid-narrow-note">
          Phone width: widgets stack in layout order. Open a wider window to rearrange them.
        </p>
      ) : null}
      <div
        ref={containerRef}
        className={`wx-grid__canvas${narrow ? " wx-grid__canvas--stacked" : ""}`}
        style={narrow ? undefined : { height }}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        data-testid="grid-canvas"
        data-cols={GRID_COLS}
        data-narrow={narrow ? "true" : "false"}
      >
        {(narrow
          ? [...layout.items].sort((a, b) => a.y - b.y || a.x - b.x)
          : layout.items
        ).map((item) => {
          const previewItem =
            drag && drag.id === item.id
              ? drag.mode === "move"
                ? {
                    ...item,
                    x: clampCol(item.x + drag.dx, item.w),
                    y: Math.max(0, item.y + drag.dy),
                  }
                : {
                    ...item,
                    w: clampW(item.w + drag.dw, item),
                    h: Math.max(item.minH, item.h + drag.dh),
                  }
              : item;
          const rect = itemRect(previewItem, metrics);
          const def = widgetDef(item.kind);
          const title = def?.title ?? item.kind;
          const stackedHeight = item.h * ROW_HEIGHT + Math.max(0, item.h - 1) * GAP;
          return (
            <div
              key={item.id}
              className={`wx-grid__widget${narrow ? " wx-grid__widget--stacked" : ""}${editable ? " wx-grid__widget--editing" : ""}${drag?.id === item.id ? " wx-grid__widget--dragging" : ""}`}
              style={
                narrow
                  ? { height: stackedHeight }
                  : {
                      left: rect.left,
                      top: rect.top,
                      width: rect.width,
                      height: rect.height,
                    }
              }
              data-testid={`grid-widget-${item.id}`}
              data-kind={item.kind}
              data-x={previewItem.x}
              data-y={previewItem.y}
              data-w={previewItem.w}
              data-h={previewItem.h}
              tabIndex={editable ? 0 : -1}
              role="group"
              aria-roledescription="widget"
              aria-label={`${title}, column ${previewItem.x + 1}, row ${previewItem.y + 1}, ${previewItem.w} by ${previewItem.h} cells. ${editable ? "Arrow keys move, Shift plus arrow keys resize." : ""}`}
              onKeyDown={(e) => onKeyDown(e, item)}
            >
              <header
                className="wx-grid__widget-head"
                onPointerDown={(e) => startDrag(e, item, "move")}
                data-testid={`grid-drag-${item.id}`}
              >
                <span className="wx-grid__widget-title">{title}</span>
                {editable ? (
                  <button
                    type="button"
                    className="wx-grid__remove"
                    onClick={() => removeItem(item)}
                    aria-label={`Remove ${title}`}
                    data-testid={`grid-remove-${item.id}`}
                  >
                    ×
                  </button>
                ) : null}
              </header>
              <div className="wx-grid__widget-body">
                {renderBody(item.kind, renderWidget, refreshEpoch)}
              </div>
              {editable ? (
                <div
                  className="wx-grid__resize"
                  onPointerDown={(e) => startDrag(e, item, "resize")}
                  aria-hidden
                  data-testid={`grid-resize-${item.id}`}
                />
              ) : null}
            </div>
          );
        })}
      </div>
      {layout.items.length === 0 ? (
        <p className="wx-grid__muted" data-testid="grid-empty">
          No widgets on the grid. Choose Customize, then Add widget or apply a template.
        </p>
      ) : null}
    </section>
  );
}

function clampCol(x: number, w: number): number {
  return Math.min(GRID_COLS - w, Math.max(0, x));
}

function clampW(w: number, item: GridItem): number {
  return Math.min(GRID_COLS - item.x, Math.max(item.minW, w));
}

/**
 * Each tile body is its own error boundary: a crash in one tile shows that
 * tile's fallback and leaves the rest of the grid rendering.
 */
function renderBody(
  kind: string,
  renderWidget: WidgetGridProps["renderWidget"],
  refreshEpoch: number,
): ReactNode {
  const body = renderWidget?.(kind, { refreshEpoch });
  if (body !== undefined && body !== null) {
    return (
      <PaneErrorBoundary code={`WIDGET ${kind}`}>
        {body}
      </PaneErrorBoundary>
    );
  }
  return (
    <p className="wx-grid__muted" data-testid={`grid-placeholder-${kind}`}>
      {widgetDef(kind)?.title ?? kind}: not connected yet.
    </p>
  );
}

function TemplateCard({
  template,
  onApply,
}: {
  template: GridTemplate;
  onApply: () => void;
}) {
  const layout = layoutFromTemplate(template);
  const rows = Math.max(1, layoutRows(layout));
  return (
    <article className="wx-grid__template" data-testid={`grid-template-${template.id}`}>
      <div
        className="wx-grid__thumb"
        aria-hidden
        style={{ aspectRatio: `${GRID_COLS} / ${rows}` }}
      >
        {layout.items.map((it) => (
          <span
            key={it.id}
            className="wx-grid__thumb-cell"
            style={{
              left: `${(it.x / GRID_COLS) * 100}%`,
              top: `${(it.y / rows) * 100}%`,
              width: `${(it.w / GRID_COLS) * 100}%`,
              height: `${(it.h / rows) * 100}%`,
            }}
          />
        ))}
      </div>
      <div className="wx-grid__template-text">
        <strong>{template.name}</strong>
        <span className="wx-grid__muted">{template.description}</span>
      </div>
      <button
        type="button"
        className="wx-grid__btn"
        onClick={onApply}
        aria-label={`Apply ${template.name} template`}
        data-testid={`grid-apply-${template.id}`}
      >
        Apply
      </button>
    </article>
  );
}
