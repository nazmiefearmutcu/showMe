/**
 * Free-form 12-column grid of pane tiles.
 *
 * Each tile has a drag strip (pointer or arrow keys move it one cell; Shift+arrow
 * resizes it) and a bottom-right corner handle (pointer resize). A gesture
 * previews the move or resize live, with pushed-aside tiles already compacted,
 * and commits to the workspace store on release. Escape cancels a gesture.
 *
 * Geometry and collision math live in lib/workspace.ts (gridTilesAfter) and
 * panes/welcome-grid/layout-math.ts, shared with the home widget grid. Tile
 * content is supplied by the caller so the pane chrome and error boundary stay
 * in Workspace.tsx.
 */
import {
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import {
  gridTilesAfter,
  useWorkspace,
  type GridNode,
  type GridTile,
  type GridTileOp,
} from "@/lib/workspace";
import { GRID_COLS, pixelDeltaToCells } from "@/panes/welcome-grid/layout-math";
import "./WorkspaceGrid.css";

/** Row height and gap in CSS pixels. Keep in step with WorkspaceGrid.css. */
export const GRID_ROW_PX = 56;
export const GRID_GAP_PX = 8;
/** Padding on each side of the grid (WorkspaceGrid.css `.ws-grid { padding }`). */
export const GRID_PAD_PX = 8;

/** Width of the cell area for a grid whose box is `clientWidth` wide (padding removed). */
export function gridContentWidth(clientWidth: number): number {
  return Math.max(0, clientWidth - 2 * GRID_PAD_PX);
}

type Mode = "move" | "resize";

interface Gesture {
  mode: Mode;
  tileId: string;
  startX: number;
  startY: number;
  width: number;
  origin: Pick<GridTile, "x" | "y" | "w" | "h" | "minW" | "minH">;
}

interface Geometry {
  x: number;
  y: number;
  w: number;
  h: number;
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

/** Target geometry for a gesture at the current pointer position. */
export function gestureGeometry(
  mode: Mode,
  origin: Gesture["origin"],
  dx: number,
  dy: number,
): Geometry {
  if (mode === "move") {
    return {
      x: clamp(origin.x + dx, 0, GRID_COLS - origin.w),
      y: Math.max(0, origin.y + dy),
      w: origin.w,
      h: origin.h,
    };
  }
  return {
    x: origin.x,
    y: origin.y,
    w: clamp(origin.w + dx, origin.minW, GRID_COLS - origin.x),
    h: Math.max(origin.minH, origin.h + dy),
  };
}

function opFor(tileId: string, mode: Mode, g: Geometry): GridTileOp {
  return mode === "move"
    ? { kind: "move", tileId, x: g.x, y: g.y }
    : { kind: "resize", tileId, w: g.w, h: g.h };
}

export function WorkspaceGrid({
  node,
  renderTile,
}: {
  node: GridNode;
  renderTile: (tile: GridTile) => ReactNode;
}) {
  const moveGridTile = useWorkspace((s) => s.moveGridTile);
  const resizeGridTile = useWorkspace((s) => s.resizeGridTile);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const [preview, setPreview] = useState<GridTileOp | null>(null);

  // While a gesture runs, show the layout it would commit (pushed tiles included).
  const shown = preview ? gridTilesAfter(node.tiles, preview) : node.tiles;

  // Escape drops the gesture itself, so the pointer release that follows
  // commits nothing (clearing only the preview would still commit on release).
  const cancelGesture = (): void => {
    gestureRef.current = null;
    setPreview(null);
  };

  const begin = (event: PointerEvent<HTMLElement>, tile: GridTile, mode: Mode): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    // Keep keyboard focus on the grabbed control so Escape reaches it mid-drag.
    event.currentTarget.focus?.();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    gestureRef.current = {
      mode,
      tileId: tile.id,
      startX: event.clientX,
      startY: event.clientY,
      width: gridContentWidth(rootRef.current?.clientWidth ?? 0),
      origin: {
        x: tile.x,
        y: tile.y,
        w: tile.w,
        h: tile.h,
        minW: tile.minW,
        minH: tile.minH,
      },
    };
  };

  const track = (event: PointerEvent<HTMLElement>): void => {
    const g = gestureRef.current;
    if (!g) return;
    const { dx, dy } = pixelDeltaToCells(
      event.clientX - g.startX,
      event.clientY - g.startY,
      {
        containerWidth: g.width,
        rowHeight: GRID_ROW_PX,
        gap: GRID_GAP_PX,
      },
    );
    setPreview(opFor(g.tileId, g.mode, gestureGeometry(g.mode, g.origin, dx, dy)));
  };

  const finish = (event: PointerEvent<HTMLElement>, commit: boolean): void => {
    const g = gestureRef.current;
    gestureRef.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    if (!g || !commit) {
      setPreview(null);
      return;
    }
    const { dx, dy } = pixelDeltaToCells(
      event.clientX - g.startX,
      event.clientY - g.startY,
      {
        containerWidth: g.width,
        rowHeight: GRID_ROW_PX,
        gap: GRID_GAP_PX,
      },
    );
    const target = gestureGeometry(g.mode, g.origin, dx, dy);
    const changed =
      g.mode === "move"
        ? target.x !== g.origin.x || target.y !== g.origin.y
        : target.w !== g.origin.w || target.h !== g.origin.h;
    setPreview(null);
    if (!changed) return;
    if (g.mode === "move") moveGridTile(node.id, g.tileId, target.x, target.y);
    else resizeGridTile(node.id, g.tileId, target.w, target.h);
  };

  const keyboard = (
    event: KeyboardEvent<HTMLButtonElement>,
    tile: GridTile,
    mode: Mode,
  ): void => {
    const dx = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    const dy = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (dx === 0 && dy === 0) return;
    event.preventDefault();
    const origin = {
      x: tile.x,
      y: tile.y,
      w: tile.w,
      h: tile.h,
      minW: tile.minW,
      minH: tile.minH,
    };
    // Shift+arrow resizes; a resize handle always resizes.
    if (mode === "resize" || event.shiftKey) {
      const g = gestureGeometry("resize", origin, dx, dy);
      resizeGridTile(node.id, tile.id, g.w, g.h);
    } else {
      const g = gestureGeometry("move", origin, dx, dy);
      moveGridTile(node.id, tile.id, g.x, g.y);
    }
  };

  return (
    <div
      ref={rootRef}
      className="ws-grid"
      role="group"
      aria-label="Free-form tile grid"
      data-testid="workspace-grid"
    >
      {shown.map((tile) => {
        const moving = preview !== null && preview.tileId === tile.id;
        return (
          <div
            key={tile.id}
            className={`ws-grid__tile${moving ? " ws-grid__tile--moving" : ""}`}
            data-testid="ws-grid-tile"
            data-tile-id={tile.id}
            data-x={tile.x}
            data-y={tile.y}
            data-w={tile.w}
            data-h={tile.h}
            style={{
              gridColumn: `${tile.x + 1} / span ${tile.w}`,
              gridRow: `${tile.y + 1} / span ${tile.h}`,
            }}
          >
            <button
              type="button"
              className="ws-grid__bar"
              aria-label={`Move ${tile.code} tile. Arrow keys move one cell, Shift plus arrow resizes.`}
              title="Drag to move. Arrow keys move one cell."
              onPointerDown={(e) => begin(e, tile, "move")}
              onPointerMove={track}
              onPointerUp={(e) => finish(e, true)}
              onPointerCancel={(e) => finish(e, false)}
              onKeyDown={(e) => {
                if (e.key === "Escape") cancelGesture();
                else keyboard(e, tile, "move");
              }}
            >
              <span aria-hidden="true">{tile.code}</span>
            </button>
            <div className="ws-grid__body">{renderTile(tile)}</div>
            <button
              type="button"
              className="ws-grid__resize"
              aria-label={`Resize ${tile.code} tile`}
              title="Drag to resize"
              onPointerDown={(e) => begin(e, tile, "resize")}
              onPointerMove={track}
              onPointerUp={(e) => finish(e, true)}
              onPointerCancel={(e) => finish(e, false)}
              onKeyDown={(e) => {
                if (e.key === "Escape") cancelGesture();
                else keyboard(e, tile, "resize");
              }}
            />
          </div>
        );
      })}
    </div>
  );
}
