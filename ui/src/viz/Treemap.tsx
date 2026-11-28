/**
 * showMe viz kit — treemap for holdings and sector maps.
 *
 * Tiles are sized by `value` (squarified layout) and coloured by `change`
 * on a symmetric diverging scale around zero. Optional group headers keep
 * sectors or accounts together. Hover shows a tooltip and an outline; click
 * selects. Every tile is also listed as text for keyboard and screen-reader
 * users, so the map is never the only way in.
 */
import {
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { useCanvas, localPoint, type PaintFn } from "./useCanvas";
import { useVizTheme, divergingColor, mixColor, withAlpha, type VizTheme } from "./theme";
import { setFont } from "./axes";
import { downloadCanvasPng, downloadCsv, fileSlug } from "./export";
import { VizEmpty, VizFrame, VizTooltip } from "./VizFrame";
import {
  DEFAULT_HEADER_HEIGHT,
  cleanNodes,
  formatChange,
  formatShare,
  formatSize,
  hitTile,
  layoutTreemap,
  planTileLabel,
  truncateText,
  usableColorDomain,
  type ColorFormat,
  type TreemapLayout,
  type TreemapNode,
  type TreemapTile,
} from "./treemap-layout";
import "./Treemap.css";

export interface TreemapProps {
  nodes: TreemapNode[];
  /** Symmetric colour domain as a ratio: 0.03 saturates at ±3%. Default 0.03. */
  colorDomain?: number;
  /** How colour values are printed. Default percent with two decimals. */
  colorFormat?: ColorFormat;
  /** Lay groups out first and draw a header strip per named group. */
  groupHeaders?: boolean;
  onSelect?: (id: string) => void;
  title?: ReactNode;
  subtitle?: ReactNode;
  controls?: ReactNode;
  height?: number;
  fill?: boolean;
  source?: string | null;
  asOf?: string | null;
  note?: ReactNode;
  /** Enables CSV and PNG export; the value names the downloaded file. */
  exportName?: string;
  emptyText?: string;
  testId?: string;
}

const EMPTY_LAYOUT: TreemapLayout = { tiles: [], groups: [], dropped: 0, total: 0 };

/** Neutral tone for tiles without a change value. */
function neutralFill(theme: VizTheme): string {
  return mixColor(theme.surface, theme.text, 0.08);
}

/** Tile colour for a change: diverging around zero, neutral when there is no change. */
function changeFill(change: number | null, domain: number, theme: VizTheme): string {
  if (change == null) return neutralFill(theme);
  return divergingColor(Math.max(-1, Math.min(1, change / domain)), theme, 0.85);
}

function paintTreemap(
  ctx: CanvasRenderingContext2D,
  layout: TreemapLayout,
  hoverId: string | null,
  theme: VizTheme,
  domain: number,
): void {
  for (const g of layout.groups) {
    if (!g.header) continue;
    ctx.fillStyle = withAlpha(theme.text, 0.06);
    ctx.fillRect(g.header.x, g.header.y, g.header.w, g.header.h);
    setFont(ctx, theme, 10, true);
    ctx.fillStyle = theme.textMute;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    const head = `${(g.name ?? "").toUpperCase()}  ${formatSize(g.total)} · ${formatShare(g.share)}`;
    const maxChars = Math.floor((g.header.w - 10) / 6.2);
    ctx.fillText(truncateText(head, maxChars), g.header.x + 5, g.header.y + g.header.h / 2);
  }

  setFont(ctx, theme, 11, false);
  for (const t of layout.tiles) {
    const r = t.rect;
    ctx.fillStyle = neutralFill(theme);
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.fillStyle = changeFill(t.change, domain, theme);
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.strokeStyle = theme.bg;
    ctx.lineWidth = 1;
    ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1);
    drawTileLabel(ctx, t, theme);
  }

  for (const g of layout.groups) {
    ctx.strokeStyle = theme.border;
    ctx.lineWidth = 1;
    ctx.strokeRect(g.rect.x + 0.5, g.rect.y + 0.5, g.rect.w - 1, g.rect.h - 1);
  }

  const h = hoverId == null ? undefined : layout.tiles.find((t) => t.id === hoverId);
  if (h) {
    ctx.strokeStyle = theme.text;
    ctx.lineWidth = 2;
    ctx.strokeRect(h.rect.x + 1, h.rect.y + 1, h.rect.w - 2, h.rect.h - 2);
  }
}

function drawTileLabel(ctx: CanvasRenderingContext2D, t: TreemapTile, theme: VizTheme): void {
  const detail = t.change != null ? formatChange(t.change) : formatSize(t.value);
  const plan = planTileLabel(t.rect, t.label, detail);
  if (plan.label == null) return;
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.fillStyle = theme.text;
  ctx.fillText(plan.label, t.rect.x + 5, t.rect.y + 4);
  if (plan.detail != null) {
    ctx.fillStyle = t.change == null ? theme.textMute : t.change >= 0 ? theme.positive : theme.negative;
    ctx.fillText(plan.detail, t.rect.x + 5, t.rect.y + 19);
  }
}

export function Treemap({
  nodes,
  colorDomain,
  colorFormat,
  groupHeaders = false,
  onSelect,
  title,
  subtitle,
  controls,
  height,
  fill,
  source,
  asOf,
  note,
  exportName,
  emptyText,
  testId,
}: TreemapProps) {
  const theme = useVizTheme();
  const domain = usableColorDomain(colorDomain);
  const prepared = useMemo(() => cleanNodes(nodes), [nodes]);
  // The pointer is remembered by tile id, not position in the layout, so the
  // hover and tooltip follow the right tile when the layout is recomputed.
  const [pointer, setPointer] = useState<{ id: string; x: number; y: number } | null>(null);
  const hoverId = pointer?.id ?? null;

  // The layout depends on the measured size, which only exists after useCanvas
  // runs; the paint callback reads it through this ref (paints run after render).
  const layoutRef = useRef<TreemapLayout>(EMPTY_LAYOUT);
  const { hostRef, canvasRef, size } = useCanvas(
    (ctx) => paintTreemap(ctx, layoutRef.current, hoverId, theme, domain),
    [nodes, groupHeaders, hoverId, theme, domain],
  );

  const layout = useMemo(
    () =>
      prepared.items.length === 0
        ? EMPTY_LAYOUT
        : layoutTreemap(nodes, { x: 0, y: 0, w: size.width, h: size.height }, {
            groupHeaders,
            headerHeight: DEFAULT_HEADER_HEIGHT,
          }),
    [nodes, prepared, groupHeaders, size.width, size.height],
  );
  layoutRef.current = layout;

  const totalDrawn = prepared.items.reduce((acc, it) => acc + it.value, 0);
  const pointerTile = pointer ? layout.tiles.find((t) => t.id === pointer.id) : undefined;
  const sortedNodes = useMemo(() => [...prepared.items].sort((a, b) => b.value - a.value), [prepared]);

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const p = localPoint(e, e.currentTarget);
    const tile = layout.tiles[hitTile(layout.tiles, p.x, p.y)];
    if (!tile) {
      if (pointer) setPointer(null);
      return;
    }
    setPointer({ id: tile.id, x: p.x, y: p.y });
  };

  // Hit-test on click too: touch input may never send a pointer move first.
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    if (!onSelect) return;
    const p = localPoint(e, e.currentTarget);
    const tile = layout.tiles[hitTile(layout.tiles, p.x, p.y)];
    if (tile) onSelect(tile.id);
  };

  const exportCsv = () => {
    if (!exportName) return;
    const rows = layout.tiles.map((t) => [
      t.id,
      t.label,
      t.group ?? "",
      t.value,
      t.share,
      t.change,
    ]);
    downloadCsv(fileSlug(exportName), ["id", "label", "group", "value", "share", "change"], rows, {
      source,
      asOf,
    });
  };

  const exportPng = () => {
    if (!exportName) return;
    downloadCanvasPng(canvasRef.current, fileSlug(exportName));
  };

  const lo = formatChange(-domain, colorFormat);
  const hi = formatChange(domain, colorFormat);
  const scaleBar: CSSProperties = {
    background: `linear-gradient(to right, ${[-1, -0.5, 0, 0.5, 1]
      .map((v) => (v === 0 ? neutralFill(theme) : divergingColor(v, theme, 0.85)))
      .join(", ")})`,
  };
  const scale = (
    <span className="treemap-scale" role="img" aria-label={`Colour scale from ${lo} to ${hi}`}>
      <span>{lo}</span>
      <span className="treemap-scale__bar" style={scaleBar} />
      <span>{hi}</span>
    </span>
  );

  const dropped = prepared.dropped;
  const droppedNote =
    dropped > 0 ? `${dropped} ${dropped === 1 ? "position" : "positions"} without a positive size left out.` : null;
  const frameNote =
    note != null || droppedNote ? (
      <>
        {note}
        {note != null && droppedNote ? " " : null}
        {droppedNote}
      </>
    ) : undefined;

  const largest = sortedNodes[0];
  const ariaLabel =
    prepared.items.length === 0
      ? "Treemap: no data"
      : `Treemap of ${prepared.items.length} ${prepared.items.length === 1 ? "item" : "items"}` +
        (largest ? `; largest ${largest.label}, ${formatShare(largest.value / totalDrawn)} of the total` : "");

  const reason =
    nodes.length === 0
      ? "No positions to map yet."
      : `No position has a positive size to draw (${dropped} left out).`;

  return (
    <VizFrame
      title={title}
      subtitle={subtitle}
      controls={
        <>
          {prepared.items.length > 0 && scale}
          {controls}
        </>
      }
      onExportCsv={exportName && prepared.items.length > 0 ? exportCsv : undefined}
      onExportPng={exportName && prepared.items.length > 0 ? exportPng : undefined}
      source={source}
      asOf={asOf}
      note={frameNote}
      height={height}
      fill={fill}
      testId={testId ?? "treemap"}
    >
      {prepared.items.length === 0 ? (
        <VizEmpty>{emptyText ?? reason}</VizEmpty>
      ) : (
        <div className="treemap">
          <div
            ref={hostRef}
            className="viz-host"
            role="img"
            aria-label={ariaLabel}
            onPointerMove={onMove}
            onPointerLeave={() => setPointer(null)}
            onClick={onClick}
          >
            <canvas ref={canvasRef} className="viz-canvas" />
            {pointer && pointerTile && (
              <VizTooltip
                x={pointer.x}
                y={pointer.y}
                hostWidth={size.width}
                hostHeight={size.height}
                title={pointerTile.sublabel ? `${pointerTile.label} · ${pointerTile.sublabel}` : pointerTile.label}
                rows={[
                  ...(pointerTile.group ? [{ label: "Group", value: pointerTile.group }] : []),
                  { label: "Share", value: formatShare(pointerTile.share) },
                  { label: "Value", value: formatSize(pointerTile.value) },
                  { label: "Change", value: formatChange(pointerTile.change, colorFormat) },
                ]}
              />
            )}
          </div>
          {/* Focusable so keyboard users can reach the list; it reveals itself on focus. */}
          <div className="treemap__sr" role="region" aria-label="Tile list" tabIndex={0}>
            <ul className="treemap__sr-list" aria-label="Tiles">
              {sortedNodes.map((n) => {
                const text = `${n.label} — ${formatShare(totalDrawn > 0 ? n.value / totalDrawn : 0)}, ${formatChange(
                  n.change,
                  colorFormat,
                )}`;
                return (
                  <li key={n.id}>
                    {onSelect ? (
                      <button type="button" onClick={() => onSelect(n.id)}>
                        {text}
                      </button>
                    ) : (
                      text
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      )}
    </VizFrame>
  );
}
